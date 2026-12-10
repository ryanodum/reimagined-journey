import {AlternativeHostedPayments} from './alternative-payments.ts';
import type { PoolClient } from 'pg';
import type { Merchant } from './wallet.ts';
import { computeApplicationFeeMinor, connectedStripe, type StripeTransport } from './stripe-connect.ts';

export interface InvoiceOrder {
  merchant: Merchant;
  attemptId: string;
  channel?: string;
  invoiceId: string | null;
  quoteId?: string | null;
  clientId: string;
  principalMinor: string;
  tipMinor: string;
  currency: string;
}
export interface ChargeResult {
  walletBrand?: 'apple_pay' | 'google_pay';
  intentRef: string;
  principalMinor: string;
  tipMinor: string;
  currency: string;
  status: 'succeeded' | 'declined' | 'processing' | 'requires_action';
}
export interface CheckoutSession {
  sessionRef: string;
  checkoutUrl: string | null;
  expiresAt: string;
}
export interface CheckoutResult {
  status: 'open' | 'expired' | 'complete';
  charge: ChargeResult | null;
}
export interface InvoicePaymentRail {
  startCheckout(db: PoolClient, order: InvoiceOrder, portalOrigin: string): Promise<CheckoutSession>;
  readCheckout(db: PoolClient, order: InvoiceOrder, sessionRef: string): Promise<CheckoutResult>;
  chargeOffSession(
    db: PoolClient,
    order: InvoiceOrder,
    method: { customerRef: string; methodRef: string; type?: 'card' | 'us_bank_account' }
  ): Promise<ChargeResult>;
  retrieveIntent(db: PoolClient, order: InvoiceOrder, intentRef: string): Promise<ChargeResult>;
}
export interface SavedInvoiceRail extends InvoicePaymentRail {
  chargeSaved(
    db: PoolClient, order: InvoiceOrder,
    method: {customerRef:string;methodRef:string;type:'card'|'us_bank_account'}, origin:string
  ):Promise<ChargeResult & {actionUrl:string|null}>;
}
export class InvoiceRailError extends Error {}
export function documentId(order: InvoiceOrder) {
  if (!!order.invoiceId === !!order.quoteId) throw new InvoiceRailError('A single payment document is required.');
  return (order.quoteId ?? order.invoiceId)!;
}
const meta = (o: InvoiceOrder) => ({
  fsm_tenant: o.merchant.tenantId,
  fsm_attempt: o.attemptId,
  ...(o.quoteId ? { fsm_quote: o.quoteId } : { fsm_invoice: documentId(o) }),
  fsm_client: o.clientId,
  fsm_principal: o.principalMinor,
  fsm_tip: o.tipMinor
});
function tagged(body: URLSearchParams, o: InvoiceOrder, prefix: string) {
  for (const [k, v] of Object.entries(meta(o))) body.set(prefix + '[' + k + ']', v!);
}
function setApplicationFee(body: URLSearchParams, order: InvoiceOrder, channel?: string, checkout = false) {
  if (order.merchant.provider === 'stripe') return;
  const total = BigInt(order.principalMinor) + BigInt(order.tipMinor);
  const fee = computeApplicationFeeMinor(total, channel, order.merchant);
  if (fee > 0n) body.set(checkout ? 'payment_intent_data[application_fee_amount]' : 'application_fee_amount', String(fee));
}
type Intent = {
  customer?:string;payment_method?:string;next_action?:{type:string;redirect_to_url?:{url:string}};
  id: string;
  amount: number;
  amount_received: number;
  status: string;
  currency: string;
  metadata: Record<string, string>;
  last_payment_error?: unknown;
  latest_charge?: { payment_method_details?: { type?: string; card?: { wallet?: { type?: string } } } } | string | null;
};
function checked(intent: Intent, o: InvoiceOrder): ChargeResult {
  const total = BigInt(o.principalMinor) + BigInt(o.tipMinor);
  if (
    !/^pi_[A-Za-z0-9_]+$/.test(intent.id) ||
    !Number.isSafeInteger(intent.amount) ||
    BigInt(intent.amount) !== total ||
    intent.currency?.toUpperCase() !== o.currency ||
    intent.metadata?.[o.quoteId ? 'fsm_invoice' : 'fsm_quote'] != null ||
    Object.entries(meta(o)).some(([k, v]) => intent.metadata?.[k] !== v) ||
    (intent.status === 'succeeded' &&
      (!Number.isSafeInteger(intent.amount_received) || BigInt(intent.amount_received) !== total))
  )
    throw new InvoiceRailError('Processor amount or account identity could not be verified.');
  const status =
    intent.status === 'succeeded'
      ? 'succeeded'
      : intent.status === 'canceled' ||
          (intent.status === 'requires_payment_method' && intent.last_payment_error)
        ? 'declined'
        : intent.status === 'requires_action'
          ? 'requires_action'
          : 'processing';
  const details = typeof intent.latest_charge === 'object' ? intent.latest_charge?.payment_method_details : undefined;
  if (o.channel === 'ach' && status === 'succeeded' && details?.type !== 'us_bank_account')
    throw new InvoiceRailError('The completed debit does not match its approved bank payment method.');
  const wallet = details?.type === 'card' ? details.card?.wallet?.type : null;
  return {
    ...(wallet === 'apple_pay' || wallet === 'google_pay' ? { walletBrand: wallet } : {}),
    intentRef: intent.id,
    status,
    principalMinor: o.principalMinor,
    tipMinor: o.tipMinor,
    currency: o.currency
  };
}
type Session = {
  id: string;
  url: string | null;
  expires_at: number;
  status: 'open' | 'complete' | 'expired';
  payment_intent: Intent | null;
  amount_total: number;
  currency: string;
  client_reference_id: string;
  metadata: Record<string, string>;
};
export class StripeInvoicePayments implements SavedInvoiceRail {
  private readonly call: StripeTransport;
  constructor(fetcher: typeof fetch = fetch) {
    this.call = connectedStripe(fetcher);
  }
  private async send<T>(
    o: InvoiceOrder,
    method: 'GET' | 'POST',
    path: string,
    body?: URLSearchParams,
    key?: string,
    acceptDecline = false
  ): Promise<T> {
    let reply: Response;
    try {
      reply = await this.call(o.merchant, method, path, body, key);
    } catch {
      throw new InvoiceRailError('The processor connection was interrupted. Retry the same payment.');
    }
    if (acceptDecline && reply.status === 402) {
      const data = await reply.json();
      if (data.error?.payment_intent) return data.error.payment_intent as T;
    }
    if (!reply.ok)
      throw new InvoiceRailError('The connected payment provider could not process this request.');
    return reply.json() as Promise<T>;
  }
  private session(s: Session, o: InvoiceOrder) {
    if (
      !/^cs_[A-Za-z0-9_]+$/.test(s.id) ||
      s.client_reference_id !== o.attemptId ||
      !Number.isSafeInteger(s.amount_total) ||
      BigInt(s.amount_total) !== BigInt(o.principalMinor) + BigInt(o.tipMinor) ||
      s.currency?.toUpperCase() !== o.currency ||
      s.metadata?.[o.quoteId ? 'fsm_invoice' : 'fsm_quote'] != null ||
      Object.entries(meta(o)).some(([k, v]) => s.metadata?.[k] !== v)
    )
      throw new InvoiceRailError('Checkout session does not match the invoice reservation.');
  }
  async startCheckout(_db: PoolClient, o: InvoiceOrder, portal: string) {
    const origin = new URL(portal);
    if (origin.protocol !== 'https:' || origin.username || origin.password)
      throw new InvoiceRailError('Configure the HTTPS Client Hub origin.');
    const back = new URL('/', origin);
    back.searchParams.set('kind', o.quoteId ? 'quote' : 'invoice');
    back.searchParams.set('document', documentId(o));
    back.searchParams.set('payment', o.attemptId);
    const body = new URLSearchParams({
      mode: 'payment',
      'payment_method_types[]': o.channel === 'ach' ? 'us_bank_account' : 'card',
      client_reference_id: o.attemptId,
      success_url: back.href,
      cancel_url: back.href
    });
    if (o.channel === 'ach') {
      body.set('payment_method_options[us_bank_account][verification_method]', 'automatic');
      body.set('payment_method_options[us_bank_account][financial_connections][permissions][]', 'payment_method');
    }
    const line = (i: number, label: string, minor: string) => {
      const k = 'line_items[' + i + ']';
      body.set(k + '[quantity]', '1');
      body.set(k + '[price_data][currency]', o.currency.toLowerCase());
      body.set(k + '[price_data][unit_amount]', minor);
      body.set(k + '[price_data][product_data][name]', label);
    };
    setApplicationFee(body, o, o.channel, true);
    line(0, o.quoteId ? 'Quote deposit' : 'Invoice payment', o.principalMinor);
    if (BigInt(o.tipMinor) > 0n) line(1, 'Tip', o.tipMinor);
    tagged(body, o, 'metadata');
    tagged(body, o, 'payment_intent_data[metadata]');
    const session = await this.send<Session>(o, 'POST', 'checkout/sessions', body, o.attemptId + '/checkout');
    this.session(session, o);
    if (!session.url || new URL(session.url).origin !== 'https://checkout.stripe.com')
      throw new InvoiceRailError('A verified hosted checkout URL is required.');
    return {
      sessionRef: session.id,
      checkoutUrl: session.url,
      expiresAt: new Date(session.expires_at * 1000).toISOString()
    };
  }
  async readCheckout(_db: PoolClient | null, o: InvoiceOrder, ref: string): Promise<CheckoutResult> {
    if (!/^cs_[A-Za-z0-9_]+$/.test(ref)) throw new InvoiceRailError('Invalid checkout reference.');
    const s = await this.send<Session>(o, 'GET', 'checkout/sessions/' + ref + '?expand[]=payment_intent.latest_charge');
    this.session(s, o);
    if (s.id !== ref) throw new InvoiceRailError('Checkout reference mismatch.');
    return { status: s.status, charge: s.payment_intent ? checked(s.payment_intent, o) : null };
  }
  async chargeOffSession(
    _db: PoolClient,
    o: InvoiceOrder,
    method: { customerRef: string; methodRef: string; type?: 'card' | 'us_bank_account' }
  ) {
    if (!/^cus_[A-Za-z0-9]+$/.test(method.customerRef) || !/^pm_[A-Za-z0-9]+$/.test(method.methodRef))
      throw new InvoiceRailError('The stored payment method is unavailable.');
    if (method.type === 'us_bank_account' && (o.merchant.country !== 'US' || o.currency !== 'USD'))
      throw new InvoiceRailError('ACH requires a US merchant and USD invoice.');
    const body = new URLSearchParams({
      amount: (BigInt(o.principalMinor) + BigInt(o.tipMinor)).toString(),
      currency: o.currency.toLowerCase(),
      customer: method.customerRef,
      payment_method: method.methodRef,
      off_session: 'true',
      confirm: 'true',
      'payment_method_types[]': method.type ?? 'card'
    });
    setApplicationFee(body, o, method.type);
    tagged(body, o, 'metadata');
    return checked(
      await this.send<Intent>(o, 'POST', 'payment_intents', body, o.attemptId + '/autopay', true),
      o
    );
  }
  async chargeSaved(_db:PoolClient,o:InvoiceOrder,method:{customerRef:string;methodRef:string;type:'card'|'us_bank_account'},origin:string){
    if(!/^cus_[A-Za-z0-9]+$/.test(method.customerRef)||!/^pm_[A-Za-z0-9]+$/.test(method.methodRef))throw new InvoiceRailError('The saved payment method is unavailable.');
    const back=new URL('/',origin);
    if(back.protocol!=='https:') throw new InvoiceRailError('A secure customer return URL is required.');
    back.searchParams.set('kind','invoice');back.searchParams.set('document',documentId(o));back.searchParams.set('savedPayment',o.attemptId);
    const body=new URLSearchParams({customer:method.customerRef,payment_method:method.methodRef,amount:(BigInt(o.principalMinor)+BigInt(o.tipMinor)).toString(),currency:o.currency.toLowerCase(),confirm:'true',return_url:back.href,
      'payment_method_types[]':method.type,'expand[]':'latest_charge'});
    setApplicationFee(body, o, method.type);
    tagged(body,o,'metadata');
    const intent=await this.send<Intent>(o,'POST','payment_intents',body,o.attemptId+'/saved',true);
    if(intent.customer!==method.customerRef || intent.payment_method!==method.methodRef)
      throw new InvoiceRailError('The processor returned a different saved payment method.');
    const next=intent.next_action?.type==='redirect_to_url'?intent.next_action.redirect_to_url?.url:null;
    if(next&&(new URL(next).protocol!=='https:'||new URL(next).username||new URL(next).password)) throw new InvoiceRailError('Invalid authentication redirect.');
    return {...checked(intent,o),actionUrl:next??null};
  }
  retrieveIntent(_db: PoolClient | null, o: InvoiceOrder, ref: string) {
    return this.readIntent(o,ref);
  }
  async readIntent(o: InvoiceOrder, ref: string) {
    if (!/^pi_[A-Za-z0-9_]+$/.test(ref)) throw new InvoiceRailError('Invalid processor intent.');
    const intent = await this.send<Intent>(o, 'GET', 'payment_intents/' + ref + '?expand[]=latest_charge');
    if (intent.id !== ref) throw new InvoiceRailError('Incorrect processor intent.');
    return checked(intent, o);
  }
}
export class LocalInvoicePayments implements SavedInvoiceRail {
  private async create(db: PoolClient, o: InvoiceOrder, checkout: boolean) {
    const short = o.attemptId.replaceAll('-', ''),
      intent = 'pi_local_' + short,
      session = checkout ? 'cs_local_' + short : null;
    await db.query(
      `INSERT INTO invoice_sim_intents(tenant_id,attempt_id,invoice_id,gateway_id,client_id,intent_ref,session_ref,principal_minor,tip_minor,currency,expires_at,outcome,settles_at,quote_id)
  SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,CASE WHEN $11 THEN now()+interval '1 hour' END,CASE WHEN $11 THEN 'awaiting' ELSE coalesce(r.outcome,'approve') END,CASE WHEN $11 THEN NULL ELSE coalesce(r.settles_at,now()) END,$12
  FROM (VALUES(1)) singleton(n) LEFT JOIN invoice_sim_outcomes r ON (r.tenant_id,r.gateway_id,r.client_id)=($1,$4,$5)
  ON CONFLICT(tenant_id,attempt_id) DO NOTHING`,
      [
        o.merchant.tenantId,
        o.attemptId,
        o.invoiceId,
        o.merchant.id,
        o.clientId,
        intent,
        session,
        o.principalMinor,
        o.tipMinor,
        o.currency,
        checkout, o.quoteId ?? null
      ]
    );
    return { intent, session };
  }
  private async row(db: PoolClient, o: InvoiceOrder) {
    const r = (
      await db.query(
        `SELECT *,now()>=settles_at AS due,now()>=expires_at AS expired FROM invoice_sim_intents WHERE tenant_id=$1 AND attempt_id=$2 AND invoice_id IS NOT DISTINCT FROM $3 AND client_id=$4 AND gateway_id=$5 AND principal_minor=$6 AND tip_minor=$7 AND currency=$8 AND quote_id IS NOT DISTINCT FROM $9`,
        [
          o.merchant.tenantId,
          o.attemptId,
          o.invoiceId,
          o.clientId,
          o.merchant.id,
          o.principalMinor,
          o.tipMinor,
          o.currency, o.quoteId ?? null
        ]
      )
    ).rows[0];
    if (!r) throw new InvoiceRailError('Local payment reservation unavailable.');
    return r;
  }
  async startCheckout(db: PoolClient, o: InvoiceOrder, _portal: string) {
    const refs = await this.create(db, o, true);
    const row = await this.row(db, o);
    return { sessionRef: refs.session!, checkoutUrl: null, expiresAt: row.expires_at.toISOString() };
  }
  async readCheckout(db: PoolClient, o: InvoiceOrder, ref: string): Promise<CheckoutResult> {
    const r = await this.row(db, o);
    if (ref !== r.session_ref) throw new InvoiceRailError('Invalid local checkout.');
    if (r.outcome === 'expired' || (r.expired && r.outcome === 'awaiting'))
      return { status: 'expired', charge: null };
    if (r.outcome === 'awaiting') return { status: 'open', charge: null };
    return { status: 'complete', charge: await this.retrieveIntent(db, o, r.intent_ref) };
  }
  async present(db: PoolClient, o: InvoiceOrder, choice: 'approve' | 'decline' | 'delay' | 'cancel' | 'apple_pay' | 'google_pay') {
    const wallet = choice === 'apple_pay' || choice === 'google_pay' ? choice : null;
    if (wallet && o.channel !== 'card') throw new InvoiceRailError('Digital wallets require card checkout.');
    const outcome = choice === 'cancel' ? 'expired' : wallet ? 'approve' :
      o.channel === 'ach' && choice === 'approve' ? 'delay' : choice;
    await db.query(
      `UPDATE invoice_sim_intents SET outcome=$3,wallet_brand=$4,settles_at=now()+CASE
       WHEN $3='delay' AND $5='ach' THEN interval '2 days'
       WHEN $3='delay' THEN interval '5 seconds' ELSE interval '0' END
   WHERE tenant_id=$1 AND attempt_id=$2 AND session_ref IS NOT NULL AND expires_at>now() AND outcome='awaiting'`,
      [o.merchant.tenantId, o.attemptId, outcome, wallet, o.channel ?? 'card']
    );
    const r = await this.row(db, o);
    return this.readCheckout(db, o, r.session_ref);
  }
  async chargeOffSession(
    db: PoolClient,
    o: InvoiceOrder,
    _method: { customerRef: string; methodRef: string; type?: 'card' | 'us_bank_account' }
  ) {
    const refs = await this.create(db, o, false);
    return this.retrieveIntent(db, o, refs.intent);
  }
  async chargeSaved(db:PoolClient,o:InvoiceOrder,method:{customerRef:string;methodRef:string;type:'card'|'us_bank_account'},_origin:string){
    const refs=await this.create(db,o,false);
    if(method.type==='us_bank_account') await db.query(`UPDATE invoice_sim_intents s SET settles_at=now()+interval '5 seconds'
      WHERE s.tenant_id=$1 AND s.attempt_id=$2 AND s.outcome='approve' AND NOT EXISTS(SELECT FROM invoice_sim_outcomes r WHERE r.tenant_id=$1 AND r.gateway_id=$3 AND r.client_id=$4)`,[o.merchant.tenantId,o.attemptId,o.merchant.id,o.clientId]);
    return {...await this.retrieveIntent(db,o,refs.intent),actionUrl:null};
  }
  async retrieveIntent(db: PoolClient, o: InvoiceOrder, ref: string): Promise<ChargeResult> {
    const row = await this.row(db, o);
    if (row.intent_ref !== ref) throw new InvoiceRailError('Incorrect local payment intent.');
    const status =
      row.outcome === 'decline' || row.outcome === 'expired'
        ? 'declined'
        : row.outcome === 'requires_action'
          ? 'requires_action'
          : row.outcome === 'awaiting' || !row.due
            ? 'processing'
            : 'succeeded';
    return {
      ...(row.wallet_brand ? {walletBrand: row.wallet_brand} : {}),
      intentRef: ref,
      status,
      principalMinor: o.principalMinor,
      tipMinor: o.tipMinor,
      currency: o.currency
    };
  }
}
export function invoicePaymentRail(merchant: Merchant): InvoicePaymentRail {
  if (!['stripe_connect','stripe','square','paypal_express','authorize_net'].includes(merchant.provider)) throw new InvoiceRailError('Unsupported invoice processor.');
  if(merchant.credentialRef.startsWith('simulator:') && process.env.NODE_ENV!=='production')return new LocalInvoicePayments();
  return ['stripe_connect','stripe'].includes(merchant.provider)?new StripeInvoicePayments():new AlternativeHostedPayments();
}

export function savedInvoiceRail(merchant: Merchant): SavedInvoiceRail {
  if (!['stripe_connect', 'stripe'].includes(merchant.provider))
    throw new InvoiceRailError('The active processor does not support this saved method.');
  if (!merchant.credentialRef.startsWith('simulator:')) return new StripeInvoicePayments();
  if (process.env.NODE_ENV === 'production') throw new InvoiceRailError('Configure the production payment processor.');
  return new LocalInvoicePayments();
}
