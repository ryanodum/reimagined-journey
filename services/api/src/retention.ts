import { GraphQLError } from 'graphql';
import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import { CrmError } from '../../../packages/domains/src/crm.ts';
import { uuid, type FieldRecordContext } from '../../../packages/domains/src/field-records-access.ts';
import { retentionNow, retentionGuard } from '../../../packages/domains/src/retention-core.ts';
import {
  campaignAudience,
  saveCampaign,
  decideCampaign,
  addressPermission,
  marketingContact
} from '../../../packages/domains/src/retention-campaigns.ts';
import {
  connectReviewListing,
  saveDirectReviewUrl,
  saveReviewRule,
  recordRecipientAction
} from '../../../packages/domains/src/retention-reviews.ts';
import {
  configureRewards,
  linkReferrer,
  applyReferral,
  removeReferral
} from '../../../packages/domains/src/retention-rewards.ts';
import { retentionDashboard } from '../../../packages/domains/src/retention-attribution.ts';
import {
  receiveRetentionEvent,
  type RetentionEvent
} from '../../../packages/domains/src/retention-receipts.ts';
import {
  verifyResendDelivery,
  verifyTwilioDelivery
} from '../../../packages/connectors/src/quote-messenger.ts';
export const retentionSchema = `
 type RetentionChange{id:ID!,revision:Int,count:Int,name:String,journalId:ID,amountMinor:String}
 type CampaignMetrics{id:ID!,name:String!,state:String!,revision:Int!,recipients:Int!,delivered:Int!,opens:Int!,clicks:Int!,failures:Int!,unsubscribes:Int!}
 type RetentionCredit{id:ID!,referrerId:ID!,referrer:String!,referredId:ID!,jobId:ID!,currency:String!,rewardMinor:String,basisPoints:Int,redemptionId:ID,invoiceId:ID,appliedMinor:String}
 type RetentionAttribution{jobId:ID!,title:String!,campaignId:ID!,revenueMinor:String!,currency:String!,bookedAt:String!,freezeAt:String!}
 type RetentionListing{id:ID!,name:String!,state:String!}
 type RetentionDashboard{draftScope:ID!,campaigns:[CampaignMetrics!]!,credits:[RetentionCredit!]!,attributions:[RetentionAttribution!]!,listings:[RetentionListing!]!,referredClients:Int!,referredJobs:Int!,earnedCredits:Int!,referralRevenueMinor:String!,currency:String!}
 type MarketingRecipient{id:ID!,contactId:ID!,name:String!,email:String!}
 input MarketingContactInput{commandId:ID!,clientId:ID!,contactId:ID!,optedIn:Boolean!,consentSource:String!}
 input RetentionFilter{field:String!,op:String!,value:String!}
 input DripStepInput{channel:String!,delayDays:Int!,subject:String,body:String!,postcardTemplate:Answers}
 input RetentionCampaignInput{channel:String,smsBody:String,postcardTemplate:Answers,steps:[DripStepInput!],commandId:ID!,id:ID,expectedRevision:Int!,name:String!,subject:String!,body:String!,filters:[RetentionFilter!]!,includeIds:[ID!]!,excludeIds:[ID!]!}
 input RetentionDecisionInput{commandId:ID!,campaignId:ID!,expectedRevision:Int!,approve:Boolean!,scheduledAt:String}
 input GoogleListingInput{commandId:ID!,locationId:String!}
 input DirectReviewUrlInput{commandId:ID!,businessName:String!,reviewUrl:String!}
 type DirectReviewListing{id:ID!,name:String!,reviewUrl:String!,postJobEmailEnabled:Boolean!}
 input RetentionReviewInput{commandId:ID!,event:String!,profileId:ID!,channel:String!,delayMinutes:Int!,followupDays:[Int!]!,message:String!,followupMessage:String!,enabled:Boolean!}
 input RetentionRewardInput{commandId:ID!,rewardKind:String!,rewardMinor:String,basisPoints:Int,autoApply:Boolean!,enabled:Boolean!}
 input ReferrerInput{commandId:ID!,clientId:ID!,referrerId:ID!}
 input ApplyReferralInput{commandId:ID!,creditId:ID!,invoiceId:ID!}
 input RemoveReferralInput{commandId:ID!,redemptionId:ID!,invoiceId:ID!}
 type AudienceFilter{field:String!,op:String!,value:String!}
 type SavedRetentionCampaign{channel:String,steps:Answers,id:ID!,name:String!,subject:String!,body:String!,revision:Int!,state:String!,filters:[AudienceFilter!]!,includeIds:[ID!]!,excludeIds:[ID!]!}
 extend type Query{directReviewListing:DirectReviewListing,reviewAutomationAvailable:Boolean!,retentionAvailable:Boolean!,retentionDashboard:RetentionDashboard!,retentionCampaign(id:ID!):SavedRetentionCampaign!,retentionAudience(campaignId:ID!):[MarketingRecipient!]!}
 extend type Mutation{saveDirectReviewUrl(input:DirectReviewUrlInput!):RetentionChange!}
 extend type Mutation{saveMarketingContact(input:MarketingContactInput!):RetentionChange!,saveRetentionCampaign(input:RetentionCampaignInput!):RetentionChange!,decideRetentionCampaign(input:RetentionDecisionInput!):RetentionChange!,connectReviewListing(input:GoogleListingInput!):RetentionChange!,saveReviewRule(input:RetentionReviewInput!):RetentionChange!,configureReferralRewards(input:RetentionRewardInput!):RetentionChange!,linkReferrer(input:ReferrerInput!):RetentionChange!,applyReferralCredit(input:ApplyReferralInput!):RetentionChange!,removeReferralCredit(input:RemoveReferralInput!):RetentionChange!}
`;
async function tx<R>(
  ctx: ApiContext,
  write: boolean | 'field-snapshot',
  fn: (db: PoolClient, c: FieldRecordContext) => Promise<R>
) {
  try {
    return await withStaffContext(ctx, write, (db, p) =>
      fn(db, { actor: ctx.actor, policy: { ...p, transaction: db } })
    );
  } catch (e) {
    if (e instanceof CrmError) throw new GraphQLError(e.message, { extensions: { code: e.code } });
    throw e;
  }
}
function cmd<I, R>(f: (db: PoolClient, c: FieldRecordContext, i: I) => Promise<R>) {
  return (_: unknown, { input }: { input: I }, ctx: ApiContext) => tx(ctx, true, (db, c) => f(db, c, input));
}
export const retentionResolvers = {
  Query: {
    directReviewListing: (_: unknown, _a: unknown, ctx: ApiContext) => tx(ctx, false, async (db, c) => {
      retentionGuard(c, 'AP-050', 'read');
      return (await db.query(
        `SELECT p.id,p.display_name name,p.review_url "reviewUrl",
           EXISTS(SELECT FROM review_request_rules r WHERE (r.tenant_id,r.profile_id)=(p.tenant_id,p.id)
                  AND r.event_name='job.closed' AND r.initial_channel='email' AND r.enabled) "postJobEmailEnabled"
         FROM business_profiles p JOIN social_accounts a ON(a.tenant_id,a.id)=(p.tenant_id,p.social_account_id)
         WHERE p.tenant_id=$1 AND a.channel='google_business' AND a.provider_object_id='direct:' || p.tenant_id::text
           AND a.revoked_at IS NULL AND p.verification_state='verified' AND p.review_url IS NOT NULL`,
        [c.actor.tenantId]
      )).rows[0] ?? null;
    }),
    reviewAutomationAvailable: (_: unknown, _a: unknown, ctx: ApiContext) =>
      tx(ctx, 'field-snapshot', async (_db, c) => {
        try {
          retentionGuard(c, 'AP-021', 'write', undefined, addressPermission(true, true));
          return true;
        } catch (e) {
          if (e instanceof CrmError && e.code === 'FORBIDDEN') return false;
          throw e;
        }
      }),
    retentionAvailable: (_: unknown, _a: unknown, ctx: ApiContext) =>
      tx(ctx, false, async (_db, c) => {
        try {
          retentionGuard(c, 'AP-019', 'read');
          retentionGuard(c, 'AP-031', 'read');
          return true;
        } catch (e) {
          if (e instanceof CrmError && e.code === 'FORBIDDEN') return false;
          throw e;
        }
      }),
    retentionDashboard: (_: unknown, _args: unknown, ctx: ApiContext) => tx(ctx, false, retentionDashboard),
    retentionAudience: (_: unknown, i: { campaignId: string }, ctx: ApiContext) =>
      tx(ctx, false, (db, c) => campaignAudience(db, c, i.campaignId)),
    retentionCampaign: (_: unknown, i: { id: string }, ctx: ApiContext) =>
      tx(ctx, false, async (db, c) => {
        retentionGuard(c, 'AP-015', 'read');
        const t = c.actor.tenantId,
          id = uuid(i.id),
          r = (
            await db.query(
              'SELECT id,name,subject,body_blocks,revision,state,channel,(SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(\'channel\',channel,\'delayDays\',delay_days,\'subject\',subject,\'body\',body,\'postcardTemplate\',postcard_template)) ORDER BY step_position) FROM campaign_drip_steps WHERE tenant_id=$1 AND campaign_id=$2) steps FROM campaign_drafts WHERE tenant_id=$1 AND id=$2',
              [t, id]
            )
          ).rows[0];
        if (!r) throw new CrmError('NOT_FOUND', 'Campaign unavailable.');
        const filters = (
            await db.query(
              'SELECT field,predicate op,operand value FROM campaign_filters WHERE tenant_id=$1 AND campaign_id=$2 ORDER BY id',
              [t, id]
            )
          ).rows,
          exceptions = (
            await db.query(
              'SELECT client_id,include_client FROM campaign_exceptions WHERE tenant_id=$1 AND campaign_id=$2',
              [t, id]
            )
          ).rows;
        return {
          ...r,
          body: r.body_blocks.join('\n\n'),
          filters,
          includeIds: exceptions.filter((x) => x.include_client).map((x) => x.client_id),
          excludeIds: exceptions.filter((x) => !x.include_client).map((x) => x.client_id)
        };
      })
  },
  Mutation: {
    saveMarketingContact: cmd(marketingContact),
    saveRetentionCampaign: cmd(saveCampaign),
    decideRetentionCampaign: cmd(decideCampaign),
    connectReviewListing: cmd(connectReviewListing),
    saveDirectReviewUrl: cmd(saveDirectReviewUrl),
    saveReviewRule: cmd(saveReviewRule),
    configureReferralRewards: cmd(configureRewards),
    linkReferrer: cmd(linkReferrer),
    applyReferralCredit: cmd(applyReferral),
    removeReferralCredit: cmd(removeReferral)
  }
};
async function publicTx<R>(pool: Pool, t: string, fn: (db: PoolClient) => Promise<R>) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [uuid(t)]);
    const out = await fn(db);
    await db.query('COMMIT');
    return out;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
function esc(s: string) {
  return s.replace(
    /[&<>"']/g,
    (x) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[x]!
  );
}
export function registerRetentionRoutes(app: FastifyInstance, pool: Pool) {
  app.register(async (api) => {
    api.setErrorHandler((e, _, reply) => {
      if (e instanceof CrmError)
        return reply
          .code(e.code === 'NOT_FOUND' ? 404 : e.code === 'FORBIDDEN' ? 403 : 400)
          .send({ error: { message: e.message, code: e.code } });
      throw e;
    });
    api.removeContentTypeParser('application/json');
    api.addContentTypeParser(
      ['application/json', 'application/x-www-form-urlencoded'],
      { parseAs: 'string', bodyLimit: 65536 },
      (_r, v, cb) => cb(null, v)
    );
    api.post<{ Params: { tenant: string; id: string; event: RetentionEvent } }>(
      '/webhooks/retention/simulator/:tenant/:id/:event',
      async (req, reply) => {
        if (process.env.NODE_ENV === 'production' || process.env.FSM_QUOTE_MESSAGES_MODE === 'production')
          return reply.code(404).send();
        const { tenant, id, event } = req.params;
        if (!['delivered', 'failed', 'opened', 'clicked', 'unsubscribed'].includes(event))
          return reply.code(400).send();
        const status = await publicTx(pool, tenant, async (db) => {
          const valid = (
            await db.query('SELECT fsm.retention_verify_sim($1,$2,$3,$4) ok', [
              tenant,
              uuid(id),
              event,
              String(req.headers['x-fsm-simulator-signature'] ?? '')
            ])
          ).rows[0].ok;
          if (!valid) return 403;
          return (await receiveRetentionEvent(db, tenant, {
            deliveryId: id,
            event,
            eventId: 'sim/' + id + '/' + event,
            at: await retentionNow(db)
          }))
            ? 204
            : 404;
        });
        return reply.code(status).send();
      }
    );
    api.post<{ Params: { tenant: string; id: string }; Body: string }>(
      '/webhooks/retention/twilio/:tenant/:id',
      async (req, reply) => {
        const { tenant, id } = req.params,
          values = new URLSearchParams(req.body ?? '');
        if (
          !verifyTwilioDelivery(
            tenant,
            id,
            values,
            String(req.headers['x-twilio-signature'] ?? ''),
            'retention'
          )
        )
          return reply.code(403).send();
        const raw = values.get('MessageStatus'),
          event =
            raw === 'delivered'
              ? 'delivered'
              : ['failed', 'undelivered'].includes(raw ?? '')
                ? 'failed'
                : null;
        if (!event) return reply.code(204).send();
        const ref = values.get('MessageSid');
        if (!ref) return reply.code(400).send();
        const ok = await publicTx(pool, tenant, async (db) =>
          receiveRetentionEvent(db, tenant, {
            deliveryId: uuid(id),
            providerRef: ref,
            event,
            eventId: ref + '/' + event,
            at: await retentionNow(db)
          })
        );
        return reply.code(ok ? 204 : 404).send();
      }
    );
    api.post<{ Params: { tenant: string }; Body: string }>(
      '/webhooks/retention/resend/:tenant',
      async (req, reply) => {
        const t = req.params.tenant,
          eventId = String(req.headers['svix-id'] ?? '');
        if (
          !verifyResendDelivery(
            t,
            eventId,
            String(req.headers['svix-timestamp'] ?? ''),
            req.body,
            String(req.headers['svix-signature'] ?? '')
          )
        )
          return reply.code(403).send();
        let value;
        try {
          value = JSON.parse(req.body);
        } catch {
          return reply.code(400).send();
        }
        const events: Record<string, RetentionEvent> = {
            'email.delivered': 'delivered',
            'email.opened': 'opened',
            'email.clicked': 'clicked',
            'email.failed': 'failed',
            'email.bounced': 'failed',
            'email.complained': 'unsubscribed'
          },
          event = events[value.type];
        if (!event) return reply.code(204).send();
        if (!value.data?.email_id) return reply.code(400).send();
        const at = new Date(value.created_at);
        if (!Number.isFinite(at.getTime())) return reply.code(400).send();
        const ok = await publicTx(pool, t, (db) =>
          receiveRetentionEvent(db, t, {
            event,
            eventId,
            providerRef: value.data.email_id,
            at,
            deliveryId:
              /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value.data.tags?.message_id ?? '') ? value.data.tags.message_id : undefined
          })
        );
        return reply.code(ok ? 204 : 404).send();
      }
    );
    api.get<{ Params: { tenant: string; location: string } }>(
      '/r/google-listing/:tenant/:location',
      async (req, reply) => {
        if (process.env.NODE_ENV === 'production' || process.env.FSM_GOOGLE_BUSINESS_MODE === 'production')
          return reply.code(404).send();
        const r = await publicTx(
          pool,
          req.params.tenant,
          async (db) =>
            (
              await db.query(
                'SELECT title FROM retention_sim_locations WHERE tenant_id=$1 AND location_id=$2 AND verified',
                [req.params.tenant, req.params.location]
              )
            ).rows[0]
        );
        if (!r) return reply.code(404).send();
        return reply
          .type('text/html')
          .header('Cache-Control', 'private, no-store')
          .send(
            '<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>Local business listing</title><main><h1>' +
              esc(r.title) +
              '</h1><p>Verified local Google Business listing.</p></main>'
          );
      }
    );
    api.route<{ Params: { tenant: string; purpose: 'review' | 'unsubscribe'; token: string } }>({
      method: ['GET', 'POST'],
      url: '/r/retention/:tenant/:purpose/:token',
      handler: async (req, reply) => {
        const { tenant, token, purpose } = req.params;
        if (!['review', 'unsubscribe'].includes(purpose) || !/^[A-Za-z0-9_-]{43}$/.test(token))
          return reply.code(404).send();
        reply
          .type('text/html')
          .header('Cache-Control', 'private, no-store')
          .header('Referrer-Policy', 'no-referrer')
          .header(
            'Content-Security-Policy',
            "default-src 'none'; form-action 'self'; frame-ancestors 'none'"
          );
        const action = purpose === 'review' ? 'I left my review' : 'Unsubscribe from marketing emails';
        if (req.method === 'GET')
          return reply.send(
            '<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>' +
              action +
              '</title><main><h1>' +
              action +
              '</h1><form method="post"><button>Confirm</button></form></main>'
          );
        await publicTx(pool, tenant, (db) => recordRecipientAction(db, tenant, token, purpose));
        return reply.send(
          '<!doctype html><html lang="en"><title>Saved</title><p>Your preference has been saved.</p>'
        );
      }
    });
  });
}
