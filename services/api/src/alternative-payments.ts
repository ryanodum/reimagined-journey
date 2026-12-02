import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { withHubInvoice, withHubQuoteDeposit } from '../../../packages/domains/src/client-hub.ts';
import { loadInvoiceOrder, receiveInvoiceCharge } from '../../../packages/domains/src/invoice-checkout.ts';
import { invoicePaymentRail } from '../../../packages/connectors/src/invoice-payments.ts';
import {
  alternativeConfig,
  anet,
  paypalOrigin,
  paypalToken,
  type GatewayConfig,
} from '../../../packages/connectors/src/alternative-payments.ts';
import type { Merchant } from '../../../packages/connectors/src/wallet.ts';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
function equal(l: string, r: string) {
  const a = Buffer.from(l),
    b = Buffer.from(r);
  return a.length === b.length && timingSafeEqual(a, b);
}
export function registerAlternativeGatewayRoutes(app: FastifyInstance, pool: Pool) {
  const hosted=(kind:'invoice'|'quote',document:string,attempt:string,r:import('fastify').FastifyReply)=>
    async (db:import('pg').PoolClient,actor:{tenantId:string;clientId:string})=>{
          const x = await loadInvoiceOrder(db, actor.tenantId, attempt);
          if (
            (kind==='quote'?x.quoteId:x.invoiceId) !== document ||
            x.clientId !== actor.clientId ||
            x.merchant.provider !== 'authorize_net'
          )
            return r.code(404).send();
          const s = (
            await db.query(
              'SELECT hosted_token FROM alternative_gateway_sessions WHERE tenant_id=$1 AND attempt_id=$2 AND expires_at>now() AND hosted_token IS NOT NULL',
              [actor.tenantId, x.attemptId]
            )
          ).rows[0];
          if (!s) return r.code(410).send();
          const host = alternativeConfig(x.merchant).sandbox
            ? 'https://test.authorize.net'
            : 'https://accept.authorize.net';
          return r
            .header('Cache-Control', 'no-store')
            .send({ token: s.hosted_token, formAction: host + '/payment/payment' });
    };
  app.get<{Params:{document:string;attempt:string}}>('/hub/invoices/:document/hosted/:attempt',(q,r)=>
    withHubInvoice(pool,(q.headers.authorization??'').replace(/^Bearer /,''),q.params.document,false,hosted('invoice',q.params.document,q.params.attempt,r)));
  app.get<{Params:{document:string;attempt:string}}>('/hub/quotes/:document/hosted/:attempt',(q,r)=>
    withHubQuoteDeposit(pool,(q.headers.authorization??'').replace(/^Bearer /,''),q.params.document,false,hosted('quote',q.params.document,q.params.attempt,r)));
  app.register(async (api) => {
    api.removeContentTypeParser('application/json');
    api.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 1048576 }, (_q, raw, done) =>
      done(null, raw)
    );
    api.post<{ Params: { tenant: string; gateway: string }; Body: string }>(
      '/webhooks/alternative/:tenant/:gateway',
      async (q, r) => {
        const { tenant, gateway } = q.params;
        if (!uuid.test(tenant) || !uuid.test(gateway)) return r.code(404).send();
        const db = await pool.connect();
        try {
          await db.query('BEGIN');
          await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
          const merchant = (
            await db.query<Merchant>(
              `SELECT id,tenant_id AS "tenantId",provider,merchant_ref AS "merchantRef",credential_ref AS "credentialRef",country FROM payment_gateways WHERE tenant_id=$1 AND id=$2 AND provider IN('square','paypal_express','authorize_net')`,
              [tenant, gateway]
            )
          ).rows[0];
          if (!merchant || merchant.credentialRef.startsWith('simulator:')) {
            await db.query('ROLLBACK');
            return r.code(404).send();
          }
          const cfg = alternativeConfig(merchant),
            raw = JSON.parse(q.body),
            verified = await verifiedAlternative(merchant, cfg, q.headers, q.body, raw);
          if (!verified) {
            await db.query('ROLLBACK');
            return r.code(403).send();
          }
          let orderRef: string | undefined, sessionRef: string | undefined, chargeRef: string | undefined;
          if (
            merchant.provider === 'square' &&
            ['payment.created', 'payment.updated'].includes(raw.type) &&
            raw.merchant_id
          ) {
            orderRef = raw.data?.object?.payment?.order_id;
            chargeRef = raw.data?.object?.payment?.id;
          } else if (merchant.provider === 'paypal_express') {
            orderRef =
              raw.resource?.supplementary_data?.related_ids?.order_id ??
              (raw.event_type === 'CHECKOUT.ORDER.APPROVED' ? raw.resource?.id : undefined);
          } else if (
            merchant.provider === 'authorize_net' &&
            raw.eventType === 'net.authorize.payment.authcapture.created'
          ) {
            chargeRef = raw.payload?.id ? String(raw.payload.id) : undefined;
            if (chargeRef) {
              const details = await anet(cfg, 'getTransactionDetailsRequest', { transId: chargeRef });
              sessionRef = details.transaction?.order?.invoiceNumber;
            }
          }
          if (!orderRef && !sessionRef) {
            await db.query('COMMIT');
            return r.code(204).send();
          }
          const local = (
            await db.query(
              'SELECT attempt_id,provider_ref FROM alternative_gateway_sessions WHERE tenant_id=$1 AND gateway_id=$2 AND (order_ref=$3 OR provider_ref=$4) FOR UPDATE',
              [tenant, gateway, orderRef ?? null, sessionRef ?? null]
            )
          ).rows[0];
          if (!local) {
            await db.query('ROLLBACK');
            return r.code(404).send();
          }
          if (chargeRef)
            await db.query(
              'UPDATE alternative_gateway_sessions SET confirmed_ref=$3 WHERE tenant_id=$1 AND attempt_id=$2',
              [tenant, local.attempt_id, chargeRef]
            );
          const order = await loadInvoiceOrder(db, tenant, local.attempt_id),
            result = await invoicePaymentRail(merchant).readCheckout(db, order, local.provider_ref);
          if (result.charge) await receiveInvoiceCharge(db, order, result.charge);
          await db.query('COMMIT');
          return r.code(204).send();
        } catch (e) {
          await db.query('ROLLBACK');
          if (e instanceof SyntaxError) return r.code(400).send();
          throw e;
        } finally {
          db.release();
        }
      }
    );
  });
}
async function verifiedAlternative(
  m: Merchant,
  c: GatewayConfig,
  h: Record<string, string | string[] | undefined>,
  raw: string,
  event: unknown
) {
  if (m.provider === 'square')
    return (
      !!c.signatureKey &&
      !!c.callbackUrl &&
      equal(
        String(h['x-square-hmacsha256-signature'] ?? ''),
        createHmac('sha256', c.signatureKey)
          .update(c.callbackUrl + raw)
          .digest('base64')
      )
    );
  if (m.provider === 'authorize_net')
    return (
      !!c.signatureKey &&
      /^[\da-f]{128}$/i.test(c.signatureKey) &&
      equal(
        String(h['x-anet-signature'] ?? '').toUpperCase(),
        'SHA512=' +
          createHmac('sha512', Buffer.from(c.signatureKey, 'hex')).update(raw).digest('hex').toUpperCase()
      )
    );
  if (!c.webhookId) return false;
  const token = await paypalToken(c);
  const res = await fetch(paypalOrigin(c) + '/v1/notifications/verify-webhook-signature', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(9000),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({
      auth_algo: h['paypal-auth-algo'],
      cert_url: h['paypal-cert-url'],
      transmission_id: h['paypal-transmission-id'],
      transmission_sig: h['paypal-transmission-sig'],
      transmission_time: h['paypal-transmission-time'],
      webhook_id: c.webhookId,
      webhook_event: event,
    }),
  });
  return res.ok && (await res.json()).verification_status === 'SUCCESS';
}
