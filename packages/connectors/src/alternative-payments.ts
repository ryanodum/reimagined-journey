import { documentId } from './invoice-payments.ts';
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { InvoicePaymentRail, InvoiceOrder, ChargeResult, CheckoutResult } from './invoice-payments.ts';
import type { Merchant } from './wallet.ts';
export interface GatewayConfig {
  sandbox?: boolean;
  accessToken?: string;
  clientId?: string;
  clientSecret?: string;
  apiLoginId?: string;
  transactionKey?: string;
  signatureKey?: string;
  webhookId?: string;
  callbackUrl?: string;
}
export function alternativeConfig(m: Merchant): GatewayConfig {
  const k = /^env:(FSM_GATEWAY_[A-Z0-9_]+)$/.exec(m.credentialRef)?.[1];
  if (!k || !process.env[k]) throw Error('Approved gateway credentials are required.');
  try {
    return JSON.parse(process.env[k]!) as GatewayConfig;
  } catch {
    throw Error('Invalid gateway credential configuration.');
  }
}
const total = (o: InvoiceOrder) => BigInt(o.principalMinor) + BigInt(o.tipMinor);
const decimal = (n: bigint) => (n / 100n).toString() + '.' + (n % 100n).toString().padStart(2, '0');
function cents(v: unknown) {
  const m = /^(\d{1,16})(?:\.(\d{1,2}))?$/.exec(String(v));
  if (!m) throw Error('Invalid gateway amount.');
  return BigInt(m[1]) * 100n + BigInt((m[2] ?? '').padEnd(2, '0'));
}
const future = (ms: number) => new Date(Date.now() + ms).toISOString();
function safeUrl(v: unknown, hosts: string[]) {
  if (typeof v !== 'string') throw Error('Gateway handoff unavailable.');
  const u = new URL(v);
  if (
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    !hosts.some((x) => u.hostname === x || u.hostname.endsWith('.' + x))
  )
    throw Error('Unexpected gateway handoff.');
  return u.href;
}
export const gatewayBack = (origin: string, o: InvoiceOrder) => {
  const u = new URL('/', origin);
  if (!o.quoteId) u.searchParams.set('invoice', documentId(o));
  u.searchParams.set('kind', o.quoteId ? 'quote' : 'invoice');
  u.searchParams.set('document', documentId(o));
  u.searchParams.set('payment', o.attemptId);
  return u.href;
};
async function get<T>(url: string, init: RequestInit): Promise<T> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(10000), redirect: 'error' });
  if (!r.ok) throw Error('Gateway temporarily unavailable (' + r.status + ').');
  return (await r.json()) as T;
}
type Wire = Record<string, any>;
export function paypalOrigin(c: GatewayConfig) {
  return c.sandbox ? 'https://api-m.sandbox.paypal.com' : 'https://api-m.paypal.com';
}
export async function paypalToken(c: GatewayConfig) {
  if (!c.clientId || !c.clientSecret) throw Error('PayPal OAuth credentials required.');
  const r = await get<{ access_token: string }>(paypalOrigin(c) + '/v1/oauth2/token', {
    method: 'POST',
    headers: {
      authorization: 'Basic ' + Buffer.from(c.clientId + ':' + c.clientSecret).toString('base64'),
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });
  if (!r.access_token) throw Error('PayPal authentication failed.');
  return r.access_token;
}
function squareOrigin(c: GatewayConfig) {
  return c.sandbox ? 'https://connect.squareupsandbox.com' : 'https://connect.squareup.com';
}
async function square(c: GatewayConfig, path: string, body?: object) {
  if (!c.accessToken) throw Error('Square access token required.');
  return get<Wire>(squareOrigin(c) + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      authorization: 'Bearer ' + c.accessToken,
      'Square-Version': '2025-04-16',
      'content-type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}
export const anetInvoice = (id: string) => createHash('sha256').update(id).digest('hex').slice(0, 20);
export async function anet(c: GatewayConfig, type: string, payload: object, emptyReport = false) {
  if (!c.apiLoginId || !c.transactionKey) throw Error('Authorize.net merchant authentication is unavailable.');
  const value = await get<Wire>(
    c.sandbox
      ? 'https://apitest.authorize.net/xml/v1/request.api'
      : 'https://api.authorize.net/xml/v1/request.api',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        [type]: {
          merchantAuthentication: { name: c.apiLoginId, transactionKey: c.transactionKey },
          ...payload,
        },
      }),
    }
  );
  if (
    emptyReport &&
    value.messages?.resultCode === 'Error' &&
    value.messages.message?.every((m: Wire) => m.code === 'E00040') &&
    value.messages.message?.length
  ) {
    return { transactions: [], batchList: [], totalNumInResultSet: 0 };
  }
  if (value.messages?.resultCode !== 'Ok') throw Error('Authorize.net rejected the financial operation.');
  return value;
}
function reportingRows(value: Wire, key: string): Wire[] {
  if (value == null) return [];
  const rows = Array.isArray(value) ? value : value[key];
  if (!Array.isArray(rows)) throw Error('Incomplete Authorize.net reporting response.');
  return rows;
}

// Lost webhooks must not keep an abandoned invoice permanently reserved. Query both
// reports because settlement moves a captured transaction out of the unsettled list.
async function findReportedCharge(c: GatewayConfig, ref: string, expires: Date): Promise<string | null> {
  const now = Date.now();
  const reportStart = expires.getTime() - 20 * 60_000;
  if (now - reportStart > 31 * 86_400_000) {
    throw Error('This historical payment requires merchant reconciliation.');
  }
  const scan = async (batchId?: string) => {
    let offset = 1;
    let totalRows = 0;
    do {
      const payload = { ...(batchId ? { batchId } : {}), paging: { limit: 1000, offset } };
      const response = await anet(
        c,
        batchId ? 'getTransactionListRequest' : 'getUnsettledTransactionListRequest',
        payload,
        true
      );
      const rows = reportingRows(response.transactions, 'transaction');
      if (offset === 1) {
        totalRows = Number(response.totalNumInResultSet ?? rows.length);
        if (!Number.isSafeInteger(totalRows) || totalRows < rows.length || totalRows > 20_000) {
          throw Error('The payment report requires merchant reconciliation.');
        }
      }
      const found = rows.find(
        (row) =>
          row.invoiceNumber === ref &&
          row.transId &&
          !['declined', 'expired', 'voided', 'settlementError', 'failedReview'].includes(
            String(row.transactionStatus)
          )
      );
      if (found) return String(found.transId);
      if (offset * 1000 < totalRows && rows.length !== 1000) throw Error('Incomplete payment report page.');
      offset++;
    } while ((offset - 1) * 1000 < totalRows);
    return null;
  };
  const pending = await scan();
  if (pending) return pending;
  const batches = await anet(
    c,
    'getSettledBatchListRequest',
    {
      firstSettlementDate: new Date(reportStart).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      lastSettlementDate: new Date(now).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    },
    true
  );
  for (const batch of reportingRows(batches.batchList, 'batch')) {
    if (!batch.batchId) throw Error('Incomplete payment batch reference.');
    const captured = await scan(String(batch.batchId));
    if (captured) return captured;
  }
  return null;
}
function completed(o: InvoiceOrder, ref: string, value: bigint, currency: string): CheckoutResult {
  if (!ref || value !== total(o) || currency.toUpperCase() !== o.currency)
    throw Error('Gateway charge differs from the reserved invoice amount.');
  return {
    status: 'complete',
    charge: {
      intentRef: ref,
      status: 'succeeded',
      principalMinor: o.principalMinor,
      tipMinor: o.tipMinor,
      currency: o.currency,
    },
  };
}
const open = (): CheckoutResult => ({ status: 'open', charge: null });
export class AlternativeHostedPayments implements InvoicePaymentRail {
  async startCheckout(db: PoolClient, o: InvoiceOrder, origin: string) {
    const old = (
      await db.query(
        'SELECT provider_ref,hosted_origin,expires_at FROM alternative_gateway_sessions WHERE tenant_id=$1 AND attempt_id=$2',
        [o.merchant.tenantId, o.attemptId]
      )
    ).rows[0];
    if (old)
      return {
        sessionRef: old.provider_ref,
        checkoutUrl: old.hosted_origin,
        expiresAt: old.expires_at.toISOString(),
      };
    const c = alternativeConfig(o.merchant),
      back = gatewayBack(origin, o);
    let ref: string,
      href: string,
      order: string | null = null,
      hosted: string | null = null,
      expiry = future(3 * 3600000);
    if (o.merchant.provider === 'square') {
      if (total(o) > BigInt(Number.MAX_SAFE_INTEGER)) throw Error('Charge exceeds the gateway limit.');
      const data = await square(c, '/v2/online-checkout/payment-links', {
        idempotency_key: o.attemptId,
        order: {
          reference_id: o.attemptId,
          location_id: o.merchant.merchantRef,
          line_items: [
            {
              name: o.quoteId ? 'Quote deposit' : 'Invoice payment',
              quantity: '1',
              base_price_money: { amount: Number(total(o)), currency: o.currency },
            },
          ],
        },
        checkout_options: { redirect_url: back },
      });
      ref = data.payment_link?.id;
      order = data.payment_link?.order_id;
      href = safeUrl(data.payment_link?.url, [
        'square.link',
        'square.site',
        'squareup.com',
        'squareupsandbox.com',
      ]);
    } else if (o.merchant.provider === 'paypal_express') {
      const bearer = await paypalToken(c),
        data = await get<Wire>(paypalOrigin(c) + '/v2/checkout/orders', {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + bearer,
            'content-type': 'application/json',
            'PayPal-Request-Id': o.attemptId,
          },
          body: JSON.stringify({
            intent: 'CAPTURE',
            purchase_units: [
              {
                reference_id: o.attemptId,
                custom_id: o.attemptId,
                amount: { currency_code: o.currency, value: decimal(total(o)) },
                payee: { merchant_id: o.merchant.merchantRef },
              },
            ],
            payment_source: {
              paypal: {
                experience_context: {
                  return_url: back,
                  cancel_url: back,
                  user_action: 'PAY_NOW',
                  shipping_preference: 'NO_SHIPPING',
                },
              },
            },
          }),
        });
      ref = data.id;
      order = ref;
      href = safeUrl(data.links?.find((x: Wire) => ['payer-action', 'approve'].includes(x.rel))?.href, [
        'paypal.com',
      ]);
    } else if (o.merchant.provider === 'authorize_net') {
      ref = anetInvoice(o.attemptId);
      const data = await anet(c, 'getHostedPaymentPageRequest', {
        transactionRequest: {
          transactionType: 'authCaptureTransaction',
          amount: decimal(total(o)),
          currencyCode: o.currency,
          order: { invoiceNumber: ref, description: o.quoteId ? 'Quote deposit' : 'Customer invoice' },
        },
        hostedPaymentSettings: {
          setting: [
            {
              settingName: 'hostedPaymentReturnOptions',
              settingValue: JSON.stringify({ showReceipt: false, url: back, cancelUrl: back }),
            },
            {
              settingName: 'hostedPaymentPaymentOptions',
              settingValue: JSON.stringify({ showCreditCard: true, showBankAccount: false }),
            },
          ],
        },
      });
      hosted = data.token;
      if (!hosted) throw Error('Hosted page token unavailable.');
      const u = new URL(o.quoteId ? '/api/hub/authorizeQuoteDeposit' : '/api/hub/authorizePayment', origin);
      u.searchParams.set('id', documentId(o));
      u.searchParams.set('attempt', o.attemptId);
      href = u.href;
      expiry = future(15 * 60000);
    } else throw Error('Unsupported hosted payment provider.');
    if (!ref) throw Error('Gateway returned no session reference.');
    await db.query(
      'INSERT INTO alternative_gateway_sessions(tenant_id,attempt_id,gateway_id,provider_ref,order_ref,hosted_token,hosted_origin,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [o.merchant.tenantId, o.attemptId, o.merchant.id, ref, order, hosted, href, expiry]
    );
    return { sessionRef: ref, checkoutUrl: href, expiresAt: expiry };
  }
  async readCheckout(db: PoolClient, o: InvoiceOrder, ref: string): Promise<CheckoutResult> {
    const session = (
      await db.query(
        'SELECT order_ref,confirmed_ref,expires_at FROM alternative_gateway_sessions WHERE tenant_id=$1 AND attempt_id=$2 AND provider_ref=$3',
        [o.merchant.tenantId, o.attemptId, ref]
      )
    ).rows[0];
    if (!session) throw Error('Unknown hosted gateway session.');
    const c = alternativeConfig(o.merchant);
    if (o.merchant.provider === 'square') {
      const order = (await square(c, '/v2/orders/' + encodeURIComponent(session.order_ref))).order;
      if (order?.location_id !== o.merchant.merchantRef || order.reference_id !== o.attemptId)
        throw Error('Square order ownership mismatch.');
      if (order.state === 'CANCELED') return { status: 'expired', charge: null };
      const paymentRef = session.confirmed_ref ?? order.tenders?.find((t: Wire) => t.payment_id)?.payment_id;
      if (!paymentRef) return open();
      const p = (await square(c, '/v2/payments/' + encodeURIComponent(paymentRef))).payment;
      return p?.status === 'COMPLETED' && p.order_id === order.id
        ? completed(o, p.id, BigInt(p.total_money?.amount), p.total_money.currency)
        : open();
    }
    if (o.merchant.provider === 'paypal_express') {
      const token = await paypalToken(c),
        headers = {
          authorization: 'Bearer ' + token,
          'content-type': 'application/json',
          'PayPal-Request-Id': o.attemptId + '-capture',
        },
        url = paypalOrigin(c) + '/v2/checkout/orders/' + encodeURIComponent(ref);
      let order = await get<Wire>(url, { headers });
      if (order.status === 'VOIDED') return { status: 'expired', charge: null };
      const p = order.purchase_units?.[0];
      if (
        !p ||
        p.custom_id !== o.attemptId ||
        p.payee?.merchant_id !== o.merchant.merchantRef ||
        cents(p.amount?.value) !== total(o) ||
        p.amount?.currency_code !== o.currency
      )
        throw Error('PayPal order ownership or amount mismatch.');
      if (order.status === 'APPROVED')
        order = await get<Wire>(url + '/capture', { method: 'POST', headers, body: '{}' });
      const capture = order.purchase_units?.[0]?.payments?.captures?.[0];
      return capture?.status === 'COMPLETED'
        ? completed(o, capture.id, cents(capture.amount.value), capture.amount.currency_code)
        : open();
    }
    let transactionId: string | null = session.confirmed_ref;
    if (!transactionId) {
      const expires = new Date(session.expires_at);
      // The hosted token must be expired and the processor's reporting endpoints must
      // have had time to index the final customer submission before releasing AR.
      if (!Number.isFinite(expires.getTime()) || Date.now() < expires.getTime() + 10 * 60_000) return open();
      transactionId = await findReportedCharge(c, ref, expires);
      if (!transactionId) return { status: 'expired', charge: null };
    }
    const tx = (await anet(c, 'getTransactionDetailsRequest', { transId: transactionId })).transaction;
    if (tx?.order?.invoiceNumber !== ref) throw Error('Authorize.net invoice reference mismatch.');
    if (['voided', 'declined', 'expired', 'failedReview'].includes(tx.transactionStatus))
      return { status: 'expired', charge: null };
    return ['capturedPendingSettlement', 'settledSuccessfully'].includes(tx.transactionStatus)
      ? completed(o, String(tx.transId), cents(tx.settleAmount), tx.currencyCode ?? o.currency)
      : open();
  }
  async chargeOffSession(): Promise<ChargeResult> {
    throw Error('This hosted gateway requires the customer to approve each checkout.');
  }
  async retrieveIntent(): Promise<ChargeResult> {
    throw Error('Reconcile this gateway using its hosted checkout session.');
  }
}
