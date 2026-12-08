import {propertyBidSchema,propertyBidResolvers,registerResponsibid} from './property-bids.ts';
import {customerPartnerSchema,customerPartnerResolvers,registerCustomerPartners} from './customer-partners.ts';
import {registerZapier} from './zapier.ts';
import {continuedMarketplace} from './continued-marketplace.ts';
import {marketingPartnerResolvers,marketingPartnerSchema,registerMarketingForms} from './partner-marketing.ts';
import {jobAgreements,draftJobAgreement,agreementKind} from '../../../packages/domains/src/job-agreements.ts';
import {materialResolvers,materialSchema} from './supplier-materials.ts';
import { configuredBookingRoutes, type BookingPoint } from '../../../packages/domains/src/booking-routing.ts';
import {readPublicHubBrand} from '../../../packages/domains/src/client-hub.ts';
import {arrivalGraceMinutes,fleetMarkers,shareArrival} from '../../../packages/domains/src/partner-fleet.ts';
import {hash} from '../../../packages/connectors/src/partner-rails.ts';
import { GraphQLError } from 'graphql';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import {
  admin,
  beginInstall,
  capability,
  disconnect,
  finishInstall,
  installation,
  keyOf,
  viewProvider,
} from '../../../packages/domains/src/partner-installs.ts';
import { configureRule, enqueue, memberLink } from '../../../packages/domains/src/partner-work.ts';
import {
  receivePartner,
  resolveLead,
  simulatedEvent,
} from '../../../packages/domains/src/partner-callbacks.ts';
import {
  configureBookingMerchant,
  measurementToQuote,
} from '../../../packages/domains/src/partner-properties.ts';
import { ProviderError, row, type Mode, type Wire } from '../../../packages/connectors/src/partner-rails.ts';
import { bad, id, lost, type WorkContext } from '../../../packages/domains/src/workforce-access.ts';
function fault(e: unknown) {
  const x = e as { code?: string; message?: string; extensions?: { code: string } };
  if (e instanceof ProviderError)
    return {
      code:
        e.category === 'authorization'
          ? 'FORBIDDEN'
          : e.category === 'conflict'
            ? 'CONFLICT'
            : e.category === 'transient'
              ? 'UPSTREAM'
              : 'INVALID_INPUT',
      message: e.message,
    };
  const code = x.extensions?.code ?? x.code;
  if (
    code &&
    ['UNAUTHENTICATED', 'FORBIDDEN', 'CONFLICT', 'INVALID_INPUT', 'NOT_FOUND', 'UPSTREAM'].includes(code)
  )
    return { code, message: x.message ?? 'Provider operation failed.' };
  return null;
}
async function staff<T>(ctx: ApiContext, write: boolean, fn: (db: PoolClient, c: WorkContext) => Promise<T>) {
  try {
    return await withStaffContext(ctx, write, (db, p) =>
      fn(db, { actor: ctx.actor, policy: { ...p, transaction: db } }),
    );
  } catch (e) {
    const f = fault(e);
    if (f) throw new GraphQLError(f.message, { extensions: { code: f.code } });
    throw e;
  }
}
export const partnerSchema = propertyBidSchema+customerPartnerSchema+marketingPartnerSchema+materialSchema+`
 input ZapActionInput {commandId:ID!,action:String!,inputs:Answers!}
 extend type Mutation {runZapierAction(input:ZapActionInput!):Answers! rotateZapierKey:Answers!}
 input CameraSyncInput {commandId:ID!,propertyId:ID!}
 extend type Query {companyCamera(jobId:ID):Answers!}
 extend type Mutation {syncCompanyCamPhoto(input:CameraSyncInput!):Answers!}
 input MailAudienceInput {commandId:ID!,audience:String!}
 input QuoDialInput {clientId:ID!,methodId:ID!}
 extend type Query {mailchimpAudiences:Answers! quoRecentCalls:Answers!}
 extend type Mutation {syncMailchimpAudience(input:MailAudienceInput!):Answers! syncQuoCall(callId:String!):Answers! startQuoCall(input:QuoDialInput!):Answers! confirmSimulatedQuoCall(clientId:ID!,methodId:ID!,commandId:ID!):Answers!}
 input JobAgreementInput {commandId:ID!,jobId:ID!,revision:Int!,templateId:ID!,signerRole:String!,contactId:ID!,includeWorkDetails:Boolean!,scopeMessage:String}
 extend type Query { jobPartnerAgreements(jobId:ID!,kind:String!):Answers! }
 extend type Mutation { draftRecurringAgreement(input:JobAgreementInput!):Answers! requestChangeOrderSignature(input:JobAgreementInput!):Answers! }
 input ProviderConsentInput {provider:String!,mode:String!}
 input ProviderInstallInput {provider:String!,state:String!,code:String,account:String,secret:String,userName:String,password:String,businessPro:Boolean}
 input ProviderWorkInput {provider:String!,commandId:ID!,operation:String!,inputs:Answers!}
 input ProviderRuleInput {topic:String!,templateId:ID!,role:String!,kind:String!,details:Boolean!,active:Boolean!}
 input ProviderMemberInput {provider:String!,memberId:ID!,externalKey:String!,externalJob:String}
 input GoogleBookingMerchantInput {formId:ID!,displayName:String!,street:String!,city:String!,region:String!,postalCode:String!,latitude:Float!,longitude:Float!,phone:String}
 input QuoteMeasurementInput {commandId:ID!,measurementId:ID!,quoteId:ID!,revision:Int!}
 input FleetArrivalInput {commandId:ID!,visitId:ID!,contactId:ID!,memberId:ID!,revision:Int!,etaMinutes:Int!}
 input PartnerSimInput {provider:String!,inputs:Answers!}
 extend type Query {fleetMapMarkers:Answers!, providerWorkspace(provider:String!):Answers! }
 extend type Mutation {
  beginProviderConsent(input:ProviderConsentInput!):Answers!, completeProviderConsent(input:ProviderInstallInput!):Answers!, disconnectProvider(provider:String!):Answers!,
  queueProviderWork(input:ProviderWorkInput!):Answers!, configureAgreementRule(input:ProviderRuleInput!):Answers!, linkProviderMember(input:ProviderMemberInput!):Answers!,
  sendForceArrivalLink(input:FleetArrivalInput!):Answers!,applyQuoteMeasurement(input:QuoteMeasurementInput!):Answers!,configureGoogleBookingMerchant(input:GoogleBookingMerchantInput!):Answers!,simulatePartnerEvent(input:PartnerSimInput!):Answers!,matchPartnerLead(provider:String!,reviewId:ID!,clientId:ID!):Answers!
 }
`;
type A<T> = { input: T };
type I = Parameters<typeof finishInstall>[3] & { provider: string };
type Q = Parameters<typeof enqueue>[3] & { provider: string };
type L = Parameters<typeof memberLink>[3] & { provider: string };
export const partnerResolvers = {
  Query: {...propertyBidResolvers(staff).Query,...customerPartnerResolvers(staff).Query,...marketingPartnerResolvers(staff).Query,...materialResolvers(staff).Query,...continuedMarketplace(staff).Query,jobPartnerAgreements:(_:unknown,a:{jobId:string;kind:string},ctx:ApiContext)=>staff(ctx,false,(db,c)=>jobAgreements(db,c,a.jobId,agreementKind(a.kind))),fleetMapMarkers:(_:unknown,_a:unknown,ctx:ApiContext)=>staff(ctx,false,(db,c)=>fleetMarkers(db,c)),
    providerWorkspace: (_: unknown, a: { provider: string }, ctx: ApiContext) =>
      staff(ctx, false, (db, c) => viewProvider(db, c, keyOf(a.provider))),
  },
  Mutation: {...propertyBidResolvers(staff).Mutation,...customerPartnerResolvers(staff).Mutation,...marketingPartnerResolvers(staff).Mutation,...materialResolvers(staff).Mutation,...continuedMarketplace(staff).Mutation,draftRecurringAgreement:(_:unknown,a:A<Parameters<typeof draftJobAgreement>[3]>,ctx:ApiContext)=>staff(ctx,true,(db,c)=>draftJobAgreement(db,c,'service_contract',a.input)),requestChangeOrderSignature:(_:unknown,a:A<Parameters<typeof draftJobAgreement>[3]>,ctx:ApiContext)=>staff(ctx,true,(db,c)=>draftJobAgreement(db,c,'change_order',a.input)),sendForceArrivalLink:(_:unknown,{input:i}:A<Parameters<typeof shareArrival>[2]>,ctx:ApiContext)=>staff(ctx,true,(db,c)=>shareArrival(db,c,i)),
    beginProviderConsent: (_: unknown, { input: i }: A<{ provider: string; mode: Mode }>, ctx: ApiContext) =>
      staff(ctx, true, (db, c) => beginInstall(db, c, keyOf(i.provider), i.mode)),
    completeProviderConsent: (_: unknown, { input: i }: A<I>, ctx: ApiContext) =>
      staff(ctx, true, (db, c) => finishInstall(db, c, keyOf(i.provider), i)),
    disconnectProvider: (_: unknown, a: { provider: string }, ctx: ApiContext) =>
      staff(ctx, true, (db, c) => disconnect(db, c, keyOf(a.provider))),
    queueProviderWork: (_: unknown, { input: i }: A<Q>, ctx: ApiContext) =>
      staff(ctx, true, (db, c) => enqueue(db, c, keyOf(i.provider), i)),
    configureAgreementRule: (
      _: unknown,
      { input: i }: A<Parameters<typeof configureRule>[2]>,
      ctx: ApiContext,
    ) => staff(ctx, true, (db, c) => configureRule(db, c, i)),
    linkProviderMember: (_: unknown, { input: i }: A<L>, ctx: ApiContext) =>
      staff(ctx, true, (db, c) => memberLink(db, c, keyOf(i.provider), i)),
    configureGoogleBookingMerchant: (
      _: unknown,
      { input: i }: A<Parameters<typeof configureBookingMerchant>[2]>,
      ctx: ApiContext,
    ) => staff(ctx, true, (db, c) => configureBookingMerchant(db, c, i)),
    applyQuoteMeasurement: (
      _: unknown,
      { input: i }: A<Parameters<typeof measurementToQuote>[2]>,
      ctx: ApiContext,
    ) => staff(ctx, true, (db, c) => measurementToQuote(db, { actor: ctx.actor, policy: c.policy }, i)),
    matchPartnerLead: (
      _: unknown,
      a: { provider: string; reviewId: string; clientId: string },
      ctx: ApiContext,
    ) => staff(ctx, true, (db, c) => resolveLead(db, c, keyOf(a.provider), a.reviewId, a.clientId)),
    simulatePartnerEvent: async (
      _: unknown,
      { input: i }: A<{ provider: string; inputs: Wire }>,
      ctx: ApiContext,
    ) => {
      const packet = await staff(ctx, true, (db, c) =>
        simulatedEvent(db, c, keyOf(i.provider), row(i.inputs)),
      );
      if ('saved' in packet) return packet;
      const origin = new URL(
        process.env.FSM_PARTNER_SIM_ORIGIN ??
          process.env.FSM_API_ORIGIN ??
          'http://127.0.0.1:' + (process.env.FSM_PORT ?? 4000),
      );
      if (
        !['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) ||
        origin.username ||
        origin.password ||
        !['http:', 'https:'].includes(origin.protocol)
      )
        throw new GraphQLError('Configure a loopback API origin for simulator deliveries.');
      const result = await fetch(origin.origin + packet.path, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
        headers: { 'content-type': 'application/json', 'x-fieldwork-signature': packet.signature },
        body: packet.body,
      });
      if (!result.ok)
        throw new GraphQLError(
          'The local callback receiver returned HTTP ' +
            result.status +
            ' ' +
            (result.status === 500 ? 'during callback processing.' : ''),
        );
      return result.json();
    },
  },
};
export function registerPartnerMarketplace(
  app: FastifyInstance,
  pool: Pool,
  session: (r: FastifyRequest) => Promise<ApiContext>,
) {
  registerMarketingForms(app,pool);
  registerResponsibid(app,pool);registerCustomerPartners(app,pool);
  registerZapier(app,pool);
  // Viewers polling the same observation share route and duration lookups.
  const paths = new Map<string, Promise<{route:BookingPoint[];seconds:number|null}>>();
  function arrivalPath(from: BookingPoint, to: BookingPoint) {
    const key = [from.latitude, from.longitude, to.latitude, to.longitude].join('/');
    const cached = paths.get(key);
    if (cached) return cached;
    const routes=configuredBookingRoutes();
    const path=Promise.all([routes.path(from,to).catch(()=>[]),routes.seconds(from,to).catch(()=>null)])
      .then(([route,seconds])=>({route,seconds}));
    if (paths.size < 512) {
      paths.set(key, path);
      setTimeout(() => paths.delete(key), 60_000).unref();
    }
    return path;
  }
  app.get<{Params:{token:string}}>('/public/arrival/:token',async(req,rep)=>{
    if(!/^[a-zA-Z0-9_-]{43}$/.test(req.params.token))return rep.code(404).send();
    const view=(await pool.query('SELECT * FROM fsm.arrival_status($1)',[hash(req.params.token)])).rows[0];
    rep.header('Cache-Control','no-store').header('Referrer-Policy','no-referrer');
    const tenant=(await pool.query('SELECT fsm.arrival_brand_tenant($1) AS id',[hash(req.params.token)])).rows[0].id;
    if(!tenant) return rep.code(404).send({error:{code:'NOT_AVAILABLE',message:'Live arrival information has expired.'}});
    const {displayName,logoUrl,primaryColor,accentColor,phone}=await readPublicHubBrand(pool,tenant);
    const brand={displayName,logoUrl,primaryColor,accentColor,phone};
    if(!view) return {status:'awaiting_location',brand};
    const {route,seconds}=view.destination
      ? await arrivalPath({latitude:view.latitude,longitude:view.longitude},view.destination)
      : {route:[],seconds:null};
    const live=seconds!==null && Number.isFinite(seconds) && seconds>=0;
    const etaMinutes=live ? Math.max(1,Math.ceil(seconds!/60)) : view.etaMinutes;
    const estimatedArrivalAt=new Date(live ? Date.now()+etaMinutes*60000 : view.expiresAt.getTime()-arrivalGraceMinutes*60000).toISOString();
    return {...view,brand,route,etaMinutes,estimatedArrivalAt,liveEstimate:live};
  });
  app.register(async function partnerCallbacks(routes) {
    routes.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: 512000 },
      (_req, buf, done) => done(null, buf),
    );
    routes.post<{ Params: { tenant: string; provider: string; connection: string }; Body: Buffer }>(
      '/v1/partner-callbacks/:tenant/:provider/:connection',
      async (req, rep) => {
        try {
          return await receivePartner(
            pool,
            id(req.params.tenant),
            keyOf(req.params.provider),
            id(req.params.connection),
            req.body,
            req.headers,
          );
        } catch (e) {
          const f = fault(e);
          if (!f) throw e;
          const status =
            f.code === 'FORBIDDEN'
              ? 403
              : f.code === 'CONFLICT'
                ? 409
                : f.code === 'NOT_FOUND'
                  ? 404
                  : f.code === 'UPSTREAM'
                    ? 503
                    : 422;
          return rep.code(status).send({ error: f });
        }
      },
    );
  });
  app.get<{ Params: { id: string } }>('/v1/partners/docusign/agreements/:id/document', async (req, rep) => {
    try {
      const bytes = await staff(await session(req), false, async (db, c) => {
        const x = await installation(db, c.actor.tenantId, 'docusign');
        admin(db, c, false);
        capability(db, c, x, 'agreement:write', { resource: 'clients', action: 'read', id: x.id });
        const v = (
          await db.query(
            'SELECT f.document_bytes FROM provider_signed_files f JOIN partner_envelopes e ON(e.tenant_id,e.id)=(f.tenant_id,f.envelope_id) WHERE e.tenant_id=$1 AND e.connection_id=$2 AND e.id=$3',
            [c.actor.tenantId, x.id, id(req.params.id)],
          )
        ).rows[0];
        if (!v) return lost('Signed document unavailable.');
        return v.document_bytes as Buffer;
      });
      return rep
        .header('Cache-Control', 'private, no-store')
        .header('Content-Disposition', 'attachment; filename="signed-agreement.pdf"')
        .type('application/pdf')
        .send(bytes);
    } catch (e) {
      const f = fault(e);
      if (!f) throw e;
      return rep
        .code(f.code === 'UNAUTHENTICATED' ? 401 : f.code === 'FORBIDDEN' ? 403 : 404)
        .send({ error: f });
    }
  });
}
