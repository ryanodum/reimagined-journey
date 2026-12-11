import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { GraphQLError } from 'graphql';
import type { TrustedPolicyContext } from '../../../packages/policy/src/index.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import * as W from '../../../packages/domains/src/websites.ts';
import * as D from '../../../packages/domains/src/site-domains.ts';
import * as C from '../../../packages/domains/src/website-chat.ts';
import {
  domainMode,
  validDomainSignature,
  domainWebhookSignature
} from '../../../packages/connectors/src/website-domains.ts';
import { localKey, phoneOrigin } from '../../../packages/connectors/src/telephony.ts';
import { IntakeError, type SubmissionInput } from '../../../packages/domains/src/intake.ts';
import { BookingError } from '../../../packages/domains/src/booking.ts';
import { randomUUID } from 'node:crypto';
import { VoiceError } from '../../../packages/domains/src/receptionist-core.ts';
import { admit } from './budget.ts';
import { requestSource } from './source.ts';
import { setUploadTenant, streamedUploadLimit } from './upload-limit.ts';
import { captchaFailed, verifyTurnstileToken } from './public-addresses.ts';
import { submission, allowPublic } from './public-forms.ts';
export const websiteSchema = `
 type WebsiteRevision {id:ID!,siteId:ID!,subdomain:String!,revision:Int!,version:Int!,state:String!,reviewReason:String,theme:Answers,chatEnabled:Boolean,pages:[WebsitePage!]}
 type WebsitePage {id:ID!,slug:String!,parentId:ID,nav:String!,title:String!,description:String!,position:Int!,sections:Answers!}
 type WebsiteDomain {isPrimary:Boolean,id:ID!,hostname:String!,state:String!,method:String,renewalDate:String,orderKey:String}
 input SiteGeneration {commandId:ID!,subdomain:String!,story:String!,serviceNames:[String!]}
 input SiteRevision {commandId:ID!,releaseId:ID!,expectedVersion:Int!}
 input SiteNavigationPage {id:ID,parentId:ID,nav:String!,slug:String!}
 input SiteNavigation {commandId:ID!,releaseId:ID!,expectedVersion:Int!,pages:[SiteNavigationPage!]!}
 input SiteSections {commandId:ID!,releaseId:ID!,expectedVersion:Int!,pageId:ID!,sections:Answers!}
 input SiteMetadata {commandId:ID!,releaseId:ID!,expectedVersion:Int!,pageId:ID!,title:String!,description:String!}
 input SiteBrand {businessName:String!,font:String!,accent:String!,logoId:ID}
 input SiteTheme {commandId:ID!,releaseId:ID!,expectedVersion:Int!,theme:SiteBrand!,chatEnabled:Boolean!}
 input SiteImage {commandId:ID!,releaseId:ID!,alt:String!,base64:String!}
 input SiteHostname {commandId:ID!,siteId:ID!,hostname:String!,method:String!,approvePartnerBilling:Boolean}
 extend type Query {websiteAccess:Boolean!,siteWorkspace:[WebsiteRevision!]!,previewSiteRelease(id:ID!):WebsiteRevision!,websiteEmbedOptions:Answers!,websiteDomains(siteId:ID!):[WebsiteDomain!]!}
 extend type Mutation {setPrimarySiteDomain(id:ID!,commandId:ID!):Boolean!,generateBusinessSite(input:SiteGeneration!):WebsiteRevision!,forkSiteRevision(commandId:ID!,releaseId:ID!):WebsiteRevision!,reorderSiteNavigation(input:SiteNavigation!):WebsiteRevision!,editSiteSections(input:SiteSections!):WebsiteRevision!,configureSiteEmbeds(input:SiteSections!):WebsiteRevision!,editPageMetadata(input:SiteMetadata!):WebsiteRevision!,editSiteTheme(input:SiteTheme!):WebsiteRevision!,uploadSiteImage(input:SiteImage!):ID!,submitSiteForPublication(input:SiteRevision!):WebsiteRevision!,connectSiteHostname(input:SiteHostname!):WebsiteDomain!,orderSiteDomain(input:SiteHostname!):WebsiteDomain!,openSiteDomainSetup(id:ID!):Answers!,verifySiteHostname(id:ID!):WebsiteDomain!,simulateSiteDns(id:ID!,dns:Boolean!,certificate:Boolean!):WebsiteDomain!,simulateSitePurchase(id:ID!):Boolean!}
`;
async function staff<T>(
  ctx: ApiContext,
  write: boolean,
  fn: (db: PoolClient, p: TrustedPolicyContext) => Promise<T>
) {
  try {
    return await withStaffContext(ctx, write, fn);
  } catch (e) {
    if (e instanceof W.SiteError) throw new GraphQLError(e.message, { extensions: { code: e.code } });
    throw e;
  }
}
function input<I, T>(fn: (db: PoolClient, p: TrustedPolicyContext, i: I) => Promise<T>) {
  return (_: unknown, a: { input: I }, ctx: ApiContext) => staff(ctx, true, (db, p) => fn(db, p, a.input));
}
export const websiteResolvers = {
  Query: {
    websiteAccess: (_: unknown, _a: unknown, ctx: ApiContext) =>
      staff(ctx, false, async (_db, p) => {
        try {
          W.siteDecision(p, p.account.id, 'AP-004', false);
          return true;
        } catch (e) {
          if (e instanceof W.SiteError) return false;
          throw e;
        }
      }),
    siteWorkspace: (_: unknown, _a: unknown, ctx: ApiContext) => staff(ctx, false, W.siteWorkspace),
    websiteEmbedOptions: (_: unknown, _a: unknown, ctx: ApiContext) => staff(ctx, false, W.siteEmbeds),
    previewSiteRelease: (_: unknown, a: { id: string }, ctx: ApiContext) =>
      staff(ctx, false, async (db, p) => {
        W.siteDecision(p, p.account.id, 'AP-004', false);
        return W.readSiteRelease(db, p.account.id, a.id);
      }),
    websiteDomains: (_: unknown, a: { siteId: string }, ctx: ApiContext) =>
      staff(ctx, false, async (db, p) => {
        W.siteDecision(p, p.account.id, 'AP-004', false);
        return (
          await db.query(
            `SELECT id,is_primary AS "isPrimary",coalesce(expired_hostname,hostname) hostname,state,setup_method method,registrar_order_key AS "orderKey",renewal_at::text AS "renewalDate" FROM site_domains WHERE tenant_id=$1 AND site_id=$2 ORDER BY hostname`,
            [p.account.id, a.siteId]
          )
        ).rows;
      })
  },
  Mutation: {
    generateBusinessSite: async (_: unknown, { input }: { input: W.SiteGeneration }, ctx: ApiContext) => {
      try {
        return await W.generateSite((fn) => staff(ctx, true, fn), input);
      } catch (e) {
        if (e instanceof W.SiteError) throw new GraphQLError(e.message, { extensions: { code: e.code } });
        throw e;
      }
    },
    forkSiteRevision: (_: unknown, a: { commandId: string; releaseId: string }, ctx: ApiContext) =>
      staff(ctx, true, (db, p) => W.forkSite(db, p, a)),
    reorderSiteNavigation: input(W.siteNavigation),
    editSiteSections: input(W.editSections),
    configureSiteEmbeds: input(W.editSections),
    editPageMetadata: input(W.editMetadata),
    editSiteTheme: input(W.editTheme),
    uploadSiteImage: async (
      _: unknown,
      a: { input: Parameters<typeof W.uploadSiteImage>[2] },
      ctx: ApiContext
    ) => {
      await staff(ctx, true, async (_db, p) => {
        W.siteDecision(p, p.account.id, 'AP-003', true);
      });
      let image;
      try {
        image = await W.prepareSiteImage(a.input.base64);
      } catch (e) {
        if (e instanceof W.SiteError) throw new GraphQLError(e.message, { extensions: { code: e.code } });
        throw e;
      }
      return staff(ctx, true, (db, p) => W.uploadSiteImage(db, p, a.input, image));
    },
    submitSiteForPublication: input(W.submitPublication),
    setPrimarySiteDomain: (_:unknown,{id,commandId}:{id:string;commandId:string},ctx:ApiContext)=>staff(ctx,true,async(db,p)=>{
      const tenant=p.account.id;
      const row=(await db.query(`SELECT b.id,EXISTS(SELECT FROM site_releases r WHERE (r.tenant_id,r.site_id)=(b.tenant_id,b.id)
        AND r.state='live') live,d.state FROM business_sites b JOIN site_domains d ON(d.tenant_id,d.site_id)=(b.tenant_id,b.id)
        WHERE d.tenant_id=$1 AND d.id=$2 FOR UPDATE OF b`,[tenant,id])).rows[0];
      if (!row) W.rejectSite('NOT_FOUND','Choose an active hostname.');
      W.siteDecision(p,tenant,'AP-009',true,{publishedSite:row.live});
      return W.siteCommand(db,p,commandId,'primary_domain',{id},async()=>{
        if (row.state !== 'active') W.rejectSite('NOT_FOUND','Choose an active hostname.');
        await db.query('UPDATE site_domains SET is_primary=false WHERE tenant_id=$1 AND site_id=$2 AND is_primary',[tenant,row.id]);
        const changed=await db.query("UPDATE site_domains SET is_primary=true WHERE tenant_id=$1 AND id=$2 AND state='active'",[tenant,id]);
        if (!changed.rowCount) W.rejectSite('CONFLICT','The hostname has changed.');
        return true;
      });
    }),
    connectSiteHostname: input(D.connectDomain),
    orderSiteDomain: input((db, p, i: Parameters<typeof D.connectDomain>[2]) =>
      D.connectDomain(db, p, { ...i, method: 'ionos' })
    ),
    openSiteDomainSetup: (_: unknown, a: { id: string }, ctx: ApiContext) =>
      staff(ctx, true, (db, p) => D.domainSession(db, p, a.id)),
    verifySiteHostname: (_: unknown, a: { id: string }, ctx: ApiContext) =>
      staff(ctx, true, (db, p) => D.checkDomain(db, p, a.id)),
    simulateSiteDns: (_: unknown, a: { id: string; dns: boolean; certificate: boolean }, ctx: ApiContext) =>
      staff(ctx, true, (db, p) => D.simulateDns(db, p, a.id, a.dns, a.certificate)),
    simulateSitePurchase: async (_: unknown, a: { id: string }, ctx: ApiContext) => {
      if (domainMode() !== 'simulator') return false;
      const { raw, key } = await staff(ctx, true, async (db, p) => {
        const config = await D.domainSession(db, p, a.id);
        if (config.action !== 'purchaseDomain')
          W.rejectSite('CONFLICT', 'This domain has no purchase order.');
        const year = new Date();
        year.setUTCFullYear(year.getUTCFullYear() + 1);
        const raw = JSON.stringify({
          id: 'sim-order:' + a.id,
          type: 'domain.purchased',
          provider: 'ionos.com',
          domain: config.domain,
          user_id: a.id,
          purchased_domains: [config.domain],
          renewal_date: year.toISOString().slice(0, 10)
        });
        return { raw, key: await localKey(db, p.account.id) };
      });
      for (const receipt of [
        raw,
        JSON.stringify({ ...JSON.parse(raw), type: 'domain.registered', id: 'sim-register:' + a.id })
      ]) {
        const stamp = String(Math.floor(Date.now() / 1000));
        const res = await fetch(
          new URL('/providers/entri/events', process.env.FSM_API_ORIGIN ?? phoneOrigin()),
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'entri-timestamp': stamp,
              'entri-signature-v3': domainWebhookSignature(key, receipt, stamp)
            },
            body: receipt,
            signal: AbortSignal.timeout(10000)
          }
        );
        if (!res.ok) throw new GraphQLError('The local registrar callback failed.');
      }
      return true;
    }
  }
};
function safe(rep: FastifyReply, e: unknown) {
  if (
    e instanceof W.SiteError ||
    e instanceof IntakeError ||
    e instanceof VoiceError ||
    e instanceof BookingError
  ) {
    const code = e.code;
    return rep
      .code(
        code === 'NOT_FOUND'
          ? 404
          : code === 'FORBIDDEN'
            ? 403
            : code === 'CONFLICT' || code === 'NO_AVAILABILITY'
              ? 409
              : 422
      )
      .send({ error: e.message, code });
  }
  throw e;
}
export async function registerWebsites(
  app: FastifyInstance,
  pool: Pool,
  staffSession: (req: FastifyRequest) => Promise<ApiContext>
) {
  const budget = async (req: FastifyRequest, rep: FastifyReply) => {
    const r = await admit(pool, 'login_source', 'sitechat|' + requestSource(req), 1);
    if (!r.allowed)
      return rep.code(429).header('Retry-After', r.wait_seconds).send({ error: 'Try again shortly.' });
  };
  app.get<{ Params: { host: string; slug: string } }>('/public/sites/:host/pages/:slug', async (req, rep) => {
    try {
      return await W.withPublishedSite(pool, req.params.host, async (db, t, r) => {
        const {hostname,phone}=(await db.query(`SELECT coalesce((SELECT d.hostname FROM site_domains d
          WHERE d.tenant_id=b.tenant_id AND d.site_id=b.id AND d.state='active' ORDER BY d.is_primary DESC,coalesce(d.verified_at,d.claimed_at),d.id LIMIT 1),
          b.subdomain||'.'||$3) hostname,coalesce((SELECT public_contact FROM portal_settings WHERE tenant_id=b.tenant_id AND public_contact ~ '^[+0-9(][0-9 ()+.-]{5,}$'),
          (SELECT office_phone FROM communication_settings WHERE tenant_id=b.tenant_id)) phone FROM business_sites b WHERE b.tenant_id=$1 AND b.id=$2`,
          [t,r.siteId,W.siteSuffix()])).rows[0];
        const linkedIds=r.pages.flatMap(page=>page.sections.flatMap(section=>section.formId ? [section.formId] : []));
        const published=await db.query<{id:string}>(`SELECT f.id FROM booking_forms f JOIN intake_links l
          ON (l.tenant_id,l.form_id)=(f.tenant_id,f.id) WHERE f.tenant_id=$1 AND f.id=ANY($2::uuid[]) AND f.status='published'`,[t,linkedIds]);
        const formIds=new Set(published.rows.map(f=>f.id));
        const bookingPage=r.pages.find(p=>p.sections.some(s=>s.formId && formIds.has(s.formId)))?.slug ?? null;
        return {...await W.renderSitePage(db,t,r,req.params.slug),canonicalHost:hostname,phone,bookingPage};
      });
    } catch (e) {
      return safe(rep, e);
    }
  });
  app.get<{ Params: { host: string; id: string } }>('/public/sites/:host/image/:id', async (req, rep) => {
    try {
      const bytes = await W.withPublishedSite(pool, req.params.host, (db, t, r) =>
        W.releaseImage(db, t, r, req.params.id)
      );
      return rep.type('image/webp').header('X-Content-Type-Options', 'nosniff').send(bytes);
    } catch (e) {
      return safe(rep, e);
    }
  });
  app.get<{ Params: { release: string; id: string } }>(
    '/v1/websites/:release/images/:id',
    async (req, rep) => {
      try {
        const ctx = await staffSession(req);
        const b = await staff(ctx, false, async (db, p) => {
          W.siteDecision(p, p.account.id, 'AP-004', false);
          return W.releaseImage(
            db,
            p.account.id,
            await W.readSiteRelease(db, p.account.id, req.params.release),
            req.params.id
          );
        });
        return rep.type('image/webp').header('Cache-Control', 'no-store').send(b);
      } catch (e) {
        return safe(rep, e);
      }
    }
  );
  app.post<{ Params: { host: string } }>(
    '/public/sites/:host/chat',
    {
      onRequest: [
        budget,
        async (req, rep) => {
          try {
            await W.withPublishedSite(pool, req.params.host, C.allowChat);
          } catch (e) {
            return safe(rep, e);
          }
        }
      ],
      bodyLimit: 6000
    },
    async (req, rep) => {
      try {
        return await W.withPublishedSite(pool, req.params.host, C.openSiteChat);
      } catch (e) {
        return safe(rep, e);
      }
    }
  );
  const secret = (req: FastifyRequest) => {
    const token = req.headers.authorization?.replace(/^Bearer /, '');
    if (!token) W.rejectSite('FORBIDDEN', 'Open a website chat session.');
    return token;
  };
  app.post<{ Params: { host: string }; Body: { commandId: string; text: string } }>(
    '/public/sites/:host/chat/messages',
    {
      onRequest: [
        budget,
        async (req, rep) => {
          try {
            await W.withPublishedSite(pool, req.params.host, (db, t, r) => C.verified(db, t, r, secret(req)));
          } catch (e) {
            return safe(rep, e);
          }
        }
      ],
      bodyLimit: 6000,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['commandId', 'text'],
          properties: {
            commandId: { type: 'string', format: 'uuid' },
            text: { type: 'string', maxLength: 800 }
          }
        }
      }
    },
    async (req, rep) => {
      try {
        return await C.askWebsite(pool, req.params.host, secret(req), req.body);
      } catch (e) {
        return safe(rep, e);
      }
    }
  );
  app.post<{ Params: { host: string; formToken: string }; Body: SubmissionInput }>(
    '/public/sites/:host/chat/forms/:formToken/requests',
    {
      onRequest: [
        budget,
        async (req, rep) => {
          try {
            const tenant = await W.withPublishedSite(pool, req.params.host, async (db, t, r) => {
              await C.chatForm(db, t, r, secret(req), req.params.formToken);
              return t;
            });
            setUploadTenant(req,tenant);
          } catch (e) {
            return safe(rep, e);
          }
        }
      ],
      preParsing: streamedUploadLimit(),
      bodyLimit: 16 * 1024 * 1024,
      schema: { body: submission }
    },
    async (req, rep) => {
      try {
        const {turnstileToken,...input} = req.body;
        if (!await verifyTurnstileToken(turnstileToken,requestSource(req))) return rep.code(403).send(captchaFailed);
        return await C.chatIntake(
          pool,
          req.params.host,
          secret(req),
          req.params.formToken,
          input,
          allowPublic
        );
      } catch (e) {
        return safe(rep, e);
      }
    }
  );
  await app.register(async (sub) => {
    sub.removeContentTypeParser('application/json');
    sub.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 64000 }, (_req, raw, done) =>
      done(null, raw)
    );
    sub.post<{ Body: string }>('/providers/entri/events', async (req, rep) => {
      let event;
      try {
        event = JSON.parse(req.body);
      } catch {
        return rep.code(400).send({ error: 'Invalid receipt.' });
      }
      if (
        typeof event.user_id !== 'string' ||
        !/^[a-f0-9-]{36}$/i.test(event.user_id) ||
        typeof event.domain !== 'string'
      )
        return rep.code(400).send({ error: 'Invalid event target.' });
      const db = await pool.connect();
      try {
        await db.query('BEGIN');
        const t = (
          await db.query('SELECT fsm.site_domain_event_target($1,$2) AS t', [event.user_id, event.domain])
        ).rows[0]?.t;
        if (!t) W.rejectSite('NOT_FOUND', 'Domain unavailable.');
        await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
        const key =
          domainMode() === 'simulator' ? await localKey(db, t) : process.env.FSM_ENTRI_CLIENT_SECRET;
        if (
          !key ||
          !validDomainSignature(
            key,
            req.body,
            String(req.headers['entri-timestamp'] ?? ''),
            String(req.headers['entri-signature-v3'] ?? '')
          )
        )
          W.rejectSite('FORBIDDEN', 'Invalid domain receipt.');
        const applied = await D.receiveDomainEvent(db, t, event.user_id, event);
        await db.query('COMMIT');
        return { applied };
      } catch (e) {
        await db.query('ROLLBACK');
        return safe(rep, e);
      } finally {
        db.release();
      }
    });
  });
}
