import { registerAlternativeGatewayRoutes } from './alternative-payments.ts';
import { GraphQLError } from 'graphql';
import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import { admit } from './budget.ts';
import { requestSource } from './source.ts';
import { WorkError, type WorkContext, deny } from '../../../packages/domains/src/workforce-access.ts';
import { verifyPassword } from '../../../packages/domains/src/identity.ts';
import { withHubConsumerLoan, HubError } from '../../../packages/domains/src/client-hub.ts';
import {
  moneyServicesWorkspace,
  requestConsumerFinancing,
  refreshCapitalOffers,
  acceptCapitalOffer,
  requestCapitalRepayment,
  requestTreasuryTransfer,
  issueSpendCard,
  setSpendCardControls,
  submitFundboxApplication,
  activatePaymentGateway,
} from '../../../packages/domains/src/money-services.ts';
import { activeAgreement } from '../../../packages/domains/src/money-services-access.ts';
import { receiveMoneyEvent, confirmConsumerWork } from '../../../packages/domains/src/money-services-events.ts';
import { financeTenant } from '../../../packages/domains/src/financial-ledger.ts';
import {
  checkSignature,
  enqueueMoneyEvent,
  moneyRail,
  providerConfig,
  RailUnavailable,
  type MoneyEvent,
  type Product,
} from '../../../packages/connectors/src/money-services.ts';
import { stripeMoneyEvent } from '../../../packages/connectors/src/stripe-money-callbacks.ts';
export const moneyServicesSchema = `
 input MoneyRequest{commandId:ID!,jobId:ID!,completionOn:String!,residential:Boolean!}
 input CapitalAccept{commandId:ID!,offerId:ID!,principalMinor:String!,feeMinor:String!,consent:Boolean!,password:String!}
 input CapitalRepay{commandId:ID!,offerId:ID!,amountMinor:String!,password:String!}
 input TreasuryTransfer{commandId:ID!,accountId:ID!,destinationId:ID!,amountMinor:String!,password:String!}
 input SpendIssue{commandId:ID!,cardholderId:ID!,password:String!}
 input SpendControls{commandId:ID!,cardId:ID!,dailyMinor:String!,monthlyMinor:String!,atmMinor:String!,allowedCategories:[String!]!,frozen:Boolean!,password:String!}
 input FundboxConsent{commandId:ID!,invoiceIds:[ID!]!,consent:Boolean!}
 input MoneyActivation{commandId:ID!,gatewayId:ID!,supportReference:String!}
 input MoneySimEvent{eventId:String!,type:String!,ref:String!,at:String!,currency:String,amountMinor:String,feeMinor:String,entityRef:String,category:String,atm:Boolean,kind:String}
 extend type Query{moneyServicesWorkspace:Answers!}
 extend type Mutation{requestConsumerFinancing(input:MoneyRequest!):Answers!,refreshCapitalOffers(commandId:ID!):Answers!,acceptCapitalOffer(input:CapitalAccept!):Answers!,requestCapitalRepayment(input:CapitalRepay!):Answers!,requestTreasuryTransfer(input:TreasuryTransfer!):Answers!,issueSpendCard(input:SpendIssue!):Answers!,setSpendCardControls(input:SpendControls!):Answers!,submitFundboxApplication(input:FundboxConsent!):Answers!,activatePaymentGateway(input:MoneyActivation!):Answers!,simulateMoneyEvent(product:String!,event:MoneySimEvent!,delaySeconds:Int!):Answers!}`;
const products = new Set<Product>(['wisetack', 'capital', 'treasury', 'fundbox', 'alternative']);
async function staff<T>(ctx: ApiContext, write: boolean, fn: (db: PoolClient, c: WorkContext) => Promise<T>) {
  try {
    return await withStaffContext(ctx, write, (db, p) => fn(db, { actor: ctx.actor, policy: p }));
  } catch (e) {
    if (e instanceof WorkError || e instanceof RailUnavailable)
      throw new GraphQLError(e.message, {
        extensions: { code: e instanceof WorkError ? e.code : 'PARTNER_UNAVAILABLE' },
      });
    throw e;
  }
}
const service =
  <I, T>(fn: (db: PoolClient, c: WorkContext, i: I) => Promise<T>) =>
  (_: unknown, a: { input: I }, ctx: ApiContext) =>
    staff(ctx, true, (db, c) => fn(db, c, a.input));
export function moneyServicesResolvers(identity: Pool) {
  const stepped =
    <I, T>(fn: (db: PoolClient, c: WorkContext, i: I, ok: boolean) => Promise<T>) =>
    (_: unknown, a: { input: I & { password: string } }, ctx: ApiContext) =>
      staff(ctx, true, async (db, c) => {
        if (c.policy.principal.role !== 'owner' || !a.input.password || a.input.password.length > 1024)
          return deny();
        const budget = await admit(ctx.appPool, 'login_source', 'money-owner/' + ctx.actor.identityId, 1);
        if (!budget.allowed) return deny();
        const who = (
          await identity.query('SELECT password_hash FROM identities WHERE id=$1', [ctx.actor.identityId])
        ).rows[0];
        if (!who || !(await verifyPassword(a.input.password, who.password_hash))) return deny();
        const { password: _password, ...safe } = a.input;
        return fn(db, c, safe as I, true);
      });
  return {
    Query: {
      moneyServicesWorkspace: (_: unknown, _args: unknown, ctx: ApiContext) =>
        staff(ctx, false, moneyServicesWorkspace),
    },
    Mutation: {
      requestConsumerFinancing: service(requestConsumerFinancing),
      refreshCapitalOffers: (_: unknown, i: { commandId: string }, ctx: ApiContext) =>
        staff(ctx, true, (db, c) => refreshCapitalOffers(db, c, i)),
      acceptCapitalOffer: stepped(acceptCapitalOffer),
      requestCapitalRepayment: stepped(requestCapitalRepayment),
      requestTreasuryTransfer: stepped(requestTreasuryTransfer),
      issueSpendCard: stepped(issueSpendCard),
      setSpendCardControls: stepped(setSpendCardControls),
      submitFundboxApplication: service(submitFundboxApplication),
      activatePaymentGateway: service(activatePaymentGateway),
      simulateMoneyEvent: (
        _: unknown,
        i: { product: Product; event: MoneyEvent; delaySeconds: number },
        ctx: ApiContext
      ) =>
        staff(ctx, true, async (db, c) => {
          if (
            process.env.NODE_ENV === 'production' ||
            c.policy.principal.role !== 'owner' ||
            !products.has(i.product) ||
            i.delaySeconds < 0 ||
            i.delaySeconds > 86400
          )
            return deny();
          const a = await activeAgreement(db, c.actor.tenantId, i.product);
          await enqueueMoneyEvent(db, a, i.event, i.delaySeconds);
          return { queued: true, eventId: i.event.eventId };
        }),
    },
  };
}
const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
export function registerMoneyServicesRoutes(app: FastifyInstance, pool: Pool, _identity: Pool) {
  registerAlternativeGatewayRoutes(app, pool);
  app.register(async (api) => {
    api.setErrorHandler((e: Error, _, r) => {
      if (e instanceof HubError || e instanceof WorkError || e instanceof RailUnavailable)
        return r
          .code(
            e instanceof RailUnavailable
              ? 503
              : e.code === 'FORBIDDEN'
                ? 403
                : e.code === 'NOT_FOUND'
                  ? 404
                  : e.code === 'CONFLICT'
                    ? 409
                    : e.code === 'UNAUTHORIZED'
                      ? 401
                      : 400
          )
          .send({ error: { message: e.message } });
      throw e;
    });
    api.get<{ Params: { id: string } }>('/hub/financing/:id', (q, r) => {
      r.header('Cache-Control', 'private, no-store');
      return withHubConsumerLoan(
        pool,
        (q.headers.authorization ?? '').replace(/^Bearer /, ''),
        q.params.id,
        'read',
        async (db, c, f) => ({
          id: f.id,
          state: f.state,
          amountMinor: f.offer_minor,
          href: f.application_href,
          completeBy: f.completion_due_on,
          simulation: (await activeAgreement(db, c.tenantId, 'wisetack')).mode === 'simulator',
        })
      );
    });
    api.post<{
      Params: { id: string };
      Body: { decision: 'approve' | 'decline'; consent: boolean; commandId: string };
    }>(
      '/hub/financing/:id/application',
      {
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            properties: {
              decision: { enum: ['approve', 'decline'] },
              consent: { const: true },
              commandId: { type: 'string', format: 'uuid' },
            },
            required: ['decision', 'consent', 'commandId'],
          },
        },
      },
      (q) =>
        withHubConsumerLoan(
          pool,
          (q.headers.authorization ?? '').replace(/^Bearer /, ''),
          q.params.id,
          'apply',
          async (db, c, f) => {
            const a = await activeAgreement(db, c.tenantId, 'wisetack');
            if (a.mode !== 'simulator' || process.env.NODE_ENV === 'production') return deny();
            await financeTenant(db, c.tenantId);
            if (!['offered', 'applied'].includes(f.state)) return { state: f.state };
            const existing = (
              await db.query(
                'SELECT sim_decision,sim_request FROM consumer_financing WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
                [c.tenantId, f.id]
              )
            ).rows[0];
            if (existing.sim_request) {
              if (existing.sim_request !== q.body.commandId || existing.sim_decision !== q.body.decision)
                throw new HubError('CONFLICT', 'A financing application is already awaiting review.');
              return { state: 'applied' };
            }
            await db.query(
              "UPDATE consumer_financing SET state='applied',sim_request=$3,sim_decision=$4,applied_contact=$5 WHERE tenant_id=$1 AND id=$2",
              [c.tenantId, f.id, q.body.commandId, q.body.decision, c.contactId]
            );
            await enqueueMoneyEvent(
              db,
              a,
              {
                ref: f.provider_ref,
                type: q.body.decision === 'approve' ? 'approved' : 'declined',
                eventId: 'review-' + q.body.commandId,
                amountMinor: f.offer_minor,
                at: new Date().toISOString(),
                currency: 'USD',
              },
              2
            );
            return { state: 'applied' };
          }
        )
    );
    api.post<{ Params: { id: string }; Body: { consent: boolean } }>(
      '/hub/financing/:id/confirm',
      {
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            properties: { consent: { const: true } },
            required: ['consent'],
          },
        },
      },
      (q) =>
        withHubConsumerLoan(
          pool,
          (q.headers.authorization ?? '').replace(/^Bearer /, ''),
          q.params.id,
          'confirm',
          async (db, c, f) => {
            const a = await activeAgreement(db, c.tenantId, 'wisetack'),
              region = await financeTenant(db, a.tenant);
            if (!['confirmed', 'funded'].includes(f.state))
              await moneyRail(a).execute(db, a, 'confirm/' + f.id, {
                type: 'confirm',
                applicationRef: f.provider_ref,
              });
            const result = await confirmConsumerWork(db, a, f.provider_ref, c.contactId, region.today);
            if (a.mode === 'simulator' && result.state === 'confirmed')
              await enqueueMoneyEvent(
                db,
                a,
                {
                  eventId: 'fund-' + f.id,
                  type: 'funded',
                  ref: f.provider_ref,
                  at: new Date().toISOString(),
                  amountMinor: f.offer_minor,
                  currency: 'USD',
                },
                5
              );
            return result;
          }
        )
    );
  });
  app.register(async (api) => {
    api.removeContentTypeParser('application/json');
    api.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 1048576 }, (_q, raw, done) =>
      done(null, raw)
    );
    api.post<{ Params: { tenant: string; product: Product }; Body: string }>(
      '/webhooks/money-services/:tenant/:product',
      async (q, r) => {
        const { tenant, product } = q.params;
        if (!uuid.test(tenant) || !products.has(product)) return r.code(404).send();
        const db = await pool.connect();
        try {
          await db.query('BEGIN');
          await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
          const a = await activeAgreement(db, tenant, product, true);
          const secret =
            a.mode === 'simulator' && process.env.NODE_ENV !== 'production'
              ? process.env.FSM_MONEY_SIM_SECRET
              : providerConfig(a).webhookSecret;
          const stripe = a.partner === 'stripe' && a.mode === 'production';
          if (
            !secret ||
            !checkSignature(
              secret,
              String(q.headers[stripe ? 'stripe-signature' : 'x-money-signature'] ?? ''),
              q.body
            )
          ) {
            await db.query('ROLLBACK');
            return r.code(403).send();
          }
          const raw = JSON.parse(q.body),
            event = stripe ? stripeMoneyEvent(raw, a.external) : (raw as MoneyEvent);
          if (!event) {
            await db.query('ROLLBACK');
            return r.code(204).send();
          }
          const result = await receiveMoneyEvent(db, a, event);
          await db.query('COMMIT');
          if (stripe && event.type === 'authorize')
            return r
              .header('Stripe-Version', providerConfig(a).apiVersion ?? '2024-06-20')
              .send({ approved: result.approved === true });
          return r.send(result);
        } catch (e) {
          await db.query('ROLLBACK');
          if (e instanceof WorkError || e instanceof SyntaxError)
            return r
              .code(
                e instanceof WorkError
                  ? e.code === 'NOT_FOUND'
                    ? 404
                    : e.code === 'CONFLICT'
                      ? 409
                      : 400
                  : 400
              )
              .send({ error: { message: e.message } });
          throw e;
        } finally {
          db.release();
        }
      }
    );
  });
}
