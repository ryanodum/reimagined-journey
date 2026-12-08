import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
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
  LocalInvoicePayments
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
    hooks.post<{ Params: { tenant: string }; Body: Buffer }>(
      '/v1/payments/callback/:tenant',
      { schema: { params: object({ tenant: id }) } },
      async (req, reply) => {
        const t = req.params.tenant,
          db = await pool.connect();
        let discard = false;
        try {
          await db.query('BEGIN');
          await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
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
            if (process.env.NODE_ENV === 'production')
              throw new HubError('FORBIDDEN', 'Signed processor callback required.');
            digest = (
              await db.query<{ mac: string }>('SELECT fsm.terminal_sim_mac($1) mac', [
                'invoice/' + stamp + '.' + req.body.toString('utf8')
              ])
            ).rows[0].mac;
          } else {
            let key: unknown;
            try {
              key = JSON.parse(process.env.FSM_STRIPE_INVOICE_WEBHOOK_SECRETS ?? '{}')[t];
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
          if (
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
            const o = await loadInvoiceOrder(db, t, attempt),
              rail = invoicePaymentRail(o.merchant);
            if ((o.quoteId ? remote.metadata.fsm_quote !== o.quoteId || remote.metadata.fsm_invoice != null
                : remote.metadata.fsm_invoice !== o.invoiceId || remote.metadata.fsm_quote != null))
              throw new HubError('FORBIDDEN', 'Incorrect payment document.');
            if (
              rail instanceof LocalInvoicePayments !== local ||
              (!local && event.account !== o.merchant.merchantRef)
            )
              throw new HubError('FORBIDDEN', 'Incorrect merchant.');
            if (event.type.startsWith('checkout.')) {
              const r = await rail.readCheckout(db, o, remote.id);
              if (r.charge) await receiveInvoiceCharge(db, o, r.charge);
              else if (r.status === 'expired')
                await declineInvoiceCharge(db, {
                  tenantId: t,
                  gatewayId: o.merchant.id,
                  attemptId: attempt,
                  reason: 'checkout_expired'
                });
            } else await receiveInvoiceCharge(db, o, await rail.retrieveIntent(db, o, remote.id));
          }
          await db.query('COMMIT');
          return reply.code(204).send();
        } catch (e) {
          try {
            await db.query('ROLLBACK');
          } catch {
            discard = true;
          }
          throw e;
        } finally {
          db.release(discard);
        }
      }
    );
  });
}
export { InvoiceRailError };
