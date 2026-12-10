import { stripeConnectPlatform } from '../../../packages/connectors/src/stripe-connect.ts';
import { AccountingError } from '../../../packages/domains/src/accounting-access.ts';
import { StripeSettlements } from '../../../packages/connectors/src/settlements.ts';
import { connectOwner, getConnectStatus, startConnectOnboarding, syncConnectAccountStatus, adoptDashboardRefund } from '../../../packages/domains/src/stripe-connect-onboarding.ts';
import { getGateway } from '../../../packages/domains/src/processor-settlement.ts';
import { recurringTransaction } from '../../../packages/domains/src/recurring-transaction.ts';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import { chargeSavedInvoice, listUncertainPaymentAttempts, prepareSavedChargeLookup, lookupSavedCharge, reconcileUncertainSavedCharge } from '../../../packages/domains/src/saved-invoice.ts';
import { HubError } from '../../../packages/domains/src/client-hub.ts';
import {
  hubPaymentOptions,
  resumeHubCheckout, releaseHubCheckout,
  startHubCheckout,
  refreshHubCheckout,
  loadInvoiceOrder,
  receiveInvoiceCharge,
  InvoiceRailError
} from '../../../packages/domains/src/invoice-checkout.ts';
import {
  invoicePaymentRail,
  LocalInvoicePayments, StripeInvoicePayments, type CheckoutResult
} from '../../../packages/connectors/src/invoice-payments.ts';
import { quoteDepositOptions, startQuoteCheckout, refreshQuoteCheckout } from '../../../packages/domains/src/quote-deposit-checkout.ts';
import { declineInvoiceCharge } from '../../../packages/domains/src/financial-payments.ts';

const id = { type: 'string', format: 'uuid' },
  minor = { type: 'string', pattern: '^[0-9]{1,18}$' };
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required
});
function bearer(req: FastifyRequest) {
  const token = /^Bearer (hs1\.[A-Za-z0-9_.-]{1,256})$/i.exec(req.headers.authorization ?? '')?.[1];
  if (!token) throw new HubError('UNAUTHORIZED', 'Verify your Client Hub link.');
  return token;
}
export function registerInvoiceCheckout(app: FastifyInstance, pool: Pool, session: (req: FastifyRequest) => Promise<ApiContext>) {
  for (const action of ['onboard','refresh'] as const) {
    app.post('/v1/payments/connect/' + action, async req => {
      const ctx = await session(req);
      const origin = process.env.FSM_WEB_ORIGIN ?? (process.env.NODE_ENV !== 'production' ? 'http://localhost:3000' : '');
      return startConnectOnboarding((mode,fn) => withStaffContext(ctx,mode,fn),origin,action === 'refresh');
    });
  }
  app.get('/v1/payments/connect/status', async (req,reply) => {
    const ctx = await session(req);
    const status = await getConnectStatus((mode,fn) => withStaffContext(ctx,mode,fn));
    if (status.activationBlockedReason) return reply.code(409).send({...status,
      error:{code:'CONFLICT',message:'Another payment gateway is active. Disable it to activate Stripe Connect.'}});
    return status;
  });
  app.post<{Body:{gatewayId:string;refundRef:string}}>('/v1/payments/refunds/adopt',
    {schema:{body:object({gatewayId:id,refundRef:{type:'string',pattern:'^re_[A-Za-z0-9]+$',maxLength:128}})}},async req => {
      const ctx = await session(req);
      try {
        const g = await withStaffContext(ctx,false,(db,p) => getGateway(db,connectOwner(p),req.body.gatewayId));
        const refund = await new StripeSettlements().readRefund(g,req.body.refundRef).catch(() => {
          throw new InvoiceRailError('Stripe could not verify this refund.');
        });
        if (!refund?.unlinked) throw new HubError('CONFLICT','Choose a successful Stripe Dashboard refund.');
        return await withStaffContext(ctx,true,(db,p) => adoptDashboardRefund(db,connectOwner(p),g.id,
          refund.refundRef,refund.paymentIntentRef,refund.amountMinor,refund.currency,refund.day));
      } catch (error) {
        if (error instanceof AccountingError && error.code !== 'UNAVAILABLE') throw new HubError(error.code,error.message);
        throw error;
      }
    });
  app.get('/v1/payments/uncertain', async req => {
    const ctx = await session(req);
    return withStaffContext(ctx,false,(db,policy) => listUncertainPaymentAttempts(db,{actor:ctx.actor,policy}));
  });
  app.post<{Params:{attempt:string};Body:{commandId:string}}>('/v1/payments/uncertain/:attempt/reconcile',
    {schema:{params:object({attempt:id}),body:object({commandId:id})}}, async req => {
      const ctx = await session(req);
      const input = {attemptId:req.params.attempt,commandId:req.body.commandId};
      const plan = await withStaffContext(ctx,false,(db,policy) => prepareSavedChargeLookup(db,{actor:ctx.actor,policy},input));
      const charge = await lookupSavedCharge(plan);
      return withStaffContext(ctx,true,(db,policy) => reconcileUncertainSavedCharge(db,{actor:ctx.actor,policy},input,charge));
    });
  app.get<{ Params: { invoice: string }; Querystring:{expectedRevision?:string} }>(
    '/hub/invoices/:invoice/payment-options',
    { schema: { params: object({ invoice: id }),querystring:object({expectedRevision:{type:'string',pattern:'^[1-9][0-9]{0,9}$'}},[]) } },
    (req) => hubPaymentOptions(pool, bearer(req), req.params.invoice,req.query.expectedRevision === undefined ? undefined : Number(req.query.expectedRevision))
  );
  app.post<{
    Params: { invoice: string };
    Body: { expectedRevision?:number; commandId: string; amountMinor: string; tipMinor?: string; channel?: 'card'|'ach' };
  }>(
    '/hub/invoices/:invoice/checkout',
    {
      schema: {
        params: object({ invoice: id }),
        body: object({ expectedRevision:{type:'integer',minimum:1}, commandId: id, amountMinor: minor, tipMinor: minor, channel: {enum: ['card','ach']} }, ['commandId', 'amountMinor'])
      }
    },
    (req) => startHubCheckout(pool, bearer(req), req.params.invoice, req.body)
  );
  app.post<{ Params: { invoice: string }; Body: { attemptId: string } }>(
    '/hub/invoices/:invoice/refresh',
    { schema: { params: object({ invoice: id }), body: object({ attemptId: id }) } },
    (req) => refreshHubCheckout(pool, bearer(req), req.params.invoice, req.body.attemptId)
  );
  app.post<{
    Params: { invoice: string };
    Body: { attemptId: string; choice: 'approve' | 'decline' | 'delay' | 'cancel' | 'apple_pay' | 'google_pay' };
  }>(
    '/hub/invoices/:invoice/simulate',
    {
      schema: {
        params: object({ invoice: id }),
        body: object({ attemptId: id, choice: { enum: ['approve', 'decline', 'delay', 'cancel', 'apple_pay', 'google_pay'] } })
      }
    },
    (req) => refreshHubCheckout(pool, bearer(req), req.params.invoice, req.body.attemptId, req.body.choice)
  );
  app.post<{Params:{invoice:string};Body:Parameters<typeof chargeSavedInvoice>[3]}>('/hub/invoices/:invoice/checkout-saved',{
    schema:{params:object({invoice:id}),body:object({expectedRevision:{type:'integer',minimum:1},methodId:id,
      commandId:id,consent:{const:true},amountMinor:minor,tipMinor:minor},['methodId','commandId','consent','amountMinor'])}
  },req=>chargeSavedInvoice(pool,bearer(req),req.params.invoice,req.body));
  for (const [path,act] of [['resume',resumeHubCheckout],['release',releaseHubCheckout]] as const)
    app.post<{Params:{invoice:string};Body:{attemptId:string}}>('/hub/invoices/:invoice/'+path,
      {schema:{params:object({invoice:id}),body:object({attemptId:id})}},
      req=>act(pool,bearer(req),req.params.invoice,req.body.attemptId));
  const quoteParams=object({quote:id});
  app.get<{Params:{quote:string}}>('/hub/quotes/:quote/deposit-options',{schema:{params:quoteParams}},
    req=>quoteDepositOptions(pool,bearer(req),req.params.quote));
  app.post<{Params:{quote:string};Body:{commandId:string;channel:'card'|'ach'}}>('/hub/quotes/:quote/deposit-checkout',
    {schema:{params:quoteParams,body:object({commandId:id,channel:{enum:['card','ach']}})}},
    req=>startQuoteCheckout(pool,bearer(req),req.params.quote,req.body));
  app.post<{Params:{quote:string};Body:{attemptId:string}}>('/hub/quotes/:quote/deposit-refresh',
    {schema:{params:quoteParams,body:object({attemptId:id})}},
    req=>refreshQuoteCheckout(pool,bearer(req),req.params.quote,req.body.attemptId));
  app.post<{Params:{quote:string};Body:{attemptId:string;choice:'approve'|'decline'|'delay'|'cancel'|'apple_pay'|'google_pay'}}>('/hub/quotes/:quote/deposit-simulate',
    {schema:{params:quoteParams,body:object({attemptId:id,choice:{enum:['approve','decline','delay','cancel','apple_pay','google_pay']}})}},
    req=>refreshQuoteCheckout(pool,bearer(req),req.params.quote,req.body.attemptId,req.body.choice));
  app.register(async (hooks) => {
    hooks.removeContentTypeParser('application/json');
    hooks.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: 131072 },
      (_r, buf, done) => done(null, buf)
    );
    hooks.post<{ Params: { tenant?: string }; Body: Buffer }>(
      '/v1/payments/callback/:tenant?',
      { schema: { params: object({ tenant: id }, []) } },
      async (req, reply) => {
        const tenantParam = req.params.tenant;
        const local = typeof req.headers['x-fsm-payment-signature'] === 'string',
          signature = String(
            (local ? req.headers['x-fsm-payment-signature'] : req.headers['stripe-signature']) ?? ''
          );
        const tokens = signature.split(',').map((v) => v.trim()),
          stamp = tokens.find((v) => v.startsWith('t='))?.slice(2) ?? '';
        if (!/^\d{10,11}$/.test(stamp) || Math.abs(Date.now() / 1000 - Number(stamp)) > 300)
          throw new HubError('UNAUTHORIZED', 'Invalid payment callback.');
        let digest: string;
        if (local) {
          if (!tenantParam || process.env.NODE_ENV === 'production')
            throw new HubError('FORBIDDEN', 'Signed processor callback required.');
          digest = (
            await recurringTransaction(pool,tenantParam,db => db.query<{ mac: string }>('SELECT fsm.terminal_sim_mac($1) mac', [
              'invoice/' + stamp + '.' + req.body.toString('utf8')
            ]))
          ).rows[0].mac;
        } else {
          let key: unknown;
          try {
            key = tenantParam ? JSON.parse(process.env.FSM_STRIPE_INVOICE_WEBHOOK_SECRETS ?? '{}')[tenantParam] ?? process.env.FSM_STRIPE_CONNECT_WEBHOOK_SECRET : process.env.FSM_STRIPE_CONNECT_WEBHOOK_SECRET;
          } catch {}
          if (typeof key !== 'string' || !key.startsWith('whsec_'))
            throw new HubError('UNAUTHORIZED', 'Payment verification unavailable.');
          digest = createHmac('sha256', key)
            .update(stamp + '.')
            .update(req.body)
            .digest('hex');
        }
        if (
          !tokens.some(
            (v) =>
              /^v1=[a-f0-9]{64}$/i.test(v) &&
              timingSafeEqual(Buffer.from(v.slice(3), 'hex'), Buffer.from(digest, 'hex'))
          )
        )
          throw new HubError('UNAUTHORIZED', 'Invalid payment callback.');
        let event;
        try {
          event = JSON.parse(req.body.toString('utf8'));
        } catch {
          throw new HubError('INVALID_INPUT', 'Invalid payment callback.');
        }
        const remote = event?.data?.object,
          attempt = remote?.metadata?.fsm_attempt;
        const t = tenantParam ?? remote?.metadata?.fsm_tenant;
        if (typeof t !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(t))
          return reply.code(204).send();
        const transaction = <T>(work: (db: PoolClient) => Promise<T>) => recurringTransaction(pool,t,work);
        if (event.type === 'account.updated') {
          if (remote?.metadata?.fsm_tenant !== t || remote?.id !== event.account ||
              !/^acct_[a-zA-Z0-9]+$/.test(event.account) ||
              (local && process.env.FSM_CONNECT_ONBOARDING_MODE !== 'simulator'))
            throw new HubError('FORBIDDEN','Incorrect connected merchant.');
          const status = await stripeConnectPlatform().retrieveAccount(event.account);
          const synced = await transaction(db => syncConnectAccountStatus(db,t,status));
          if (synced.activationBlockedReason) return reply.code(200).send({activationBlockedReason:synced.activationBlockedReason});
        } else if (
          remote?.metadata?.fsm_tenant === t &&
          (typeof remote.metadata.fsm_invoice === 'string' || typeof remote.metadata.fsm_quote === 'string') &&
          typeof attempt === 'string' &&
          [
            'checkout.session.completed',
            'checkout.session.expired',
            'payment_intent.succeeded',
            'payment_intent.payment_failed',
            'payment_intent.processing',
            'payment_intent.canceled',
            'payment_intent.requires_action'
          ].includes(event.type)
        ) {
          if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(attempt))
            throw new HubError('INVALID_INPUT', 'Invalid payment reference.');
          const o = await transaction(db => loadInvoiceOrder(db,t,attempt)),
            rail = invoicePaymentRail(o.merchant);
          if ((o.quoteId ? remote.metadata.fsm_quote !== o.quoteId || remote.metadata.fsm_invoice != null
              : remote.metadata.fsm_invoice !== o.invoiceId || remote.metadata.fsm_quote != null))
            throw new HubError('FORBIDDEN', 'Incorrect payment document.');
          if (
            rail instanceof LocalInvoicePayments !== local ||
            (!local && event.account !== o.merchant.merchantRef)
          )
            throw new HubError('FORBIDDEN', 'Incorrect merchant.');
          const checkout = event.type.startsWith('checkout.');
          async function record(db: PoolClient, result:CheckoutResult) {
            if (result.charge) await receiveInvoiceCharge(db,o,result.charge);
            else if (result.status === 'expired') await declineInvoiceCharge(db,{
              tenantId:t,gatewayId:o.merchant.id,attemptId:attempt,reason:'checkout_expired',
            });
          }
          if (rail instanceof StripeInvoicePayments) {
            const result = checkout ? await rail.readCheckout(null,o,remote.id) :
              {status:'complete' as const,charge:await rail.retrieveIntent(null,o,remote.id)};
            await transaction(db => record(db,result));
          } else if (rail instanceof LocalInvoicePayments) {
            await transaction(async db => record(db,checkout ? await rail.readCheckout(db,o,remote.id) :
              {status:'complete',charge:await rail.retrieveIntent(db,o,remote.id)}));
          } else throw new HubError('FORBIDDEN','Incorrect processor.');
        }
        return reply.code(204).send();
      }
    );
  });
}
export { InvoiceRailError };
