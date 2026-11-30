import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
export type Product = 'wisetack' | 'capital' | 'treasury' | 'fundbox' | 'alternative';
export interface Agreement {
  tenant: string;
  id: string;
  product: Product;
  mode: 'production' | 'simulator';
  partner: string;
  external: string;
  credential: string;
}
export type RailAction =
  | {
      type: 'application';
      product: 'wisetack' | 'fundbox';
      localId: string;
      amountMinor: string;
      customerId?: string;
      dueOn?: string;
      invoices?: { id: string; number: string; openMinor: string; currency: string }[];
    }
  | { type: 'capitalAccept'; offerRef: string; principalMinor: string }
  | { type: 'capitalOffers' }
  | { type: 'capitalRepay'; offerRef: string; amountMinor: string; kind: 'voluntary' }
  | { type: 'transfer'; accountRef: string; destinationRef: string; amountMinor: string }
  | {
      type: 'issueCard';
      accountRef: string;
      holderRef: string;
      shippingName: string;
      shippingAddress: {
        line1: string;
        line2?: string;
        city: string;
        state: string;
        postal_code: string;
        country: 'US';
      };
    }
  | {
      type: 'card';
      cardRef: string;
      dailyMinor: string;
      monthlyMinor: string;
      frozen: boolean;
      allowedCategories: string[];
    }
  | { type: 'confirm'; applicationRef: string };
export interface CapitalQuote {
  ref: string;
  principalMinor: string;
  feeMinor: string;
  repaymentMode: 'sales_linked' | 'biweekly' | 'provider_terms';
  fixedMinor?: string;
  rateBps?: number;
  expiresAt?: string;
  href?: string;
}
export interface ActionResult {
  ref: string;
  lastFour?: string;
  href?: string;
  offers?: CapitalQuote[];
}
export interface MoneyServiceRail {
  execute(db: PoolClient, agreement: Agreement, command: string, input: RailAction): Promise<ActionResult>;
}
export interface MoneyEvent {
  eventId: string;
  type:
    | 'consumer_confirmed'
    | 'approved'
    | 'declined'
    | 'funded'
    | 'repayment'
    | 'balance'
    | 'treasury_credit'
    | 'transfer_settled'
    | 'transfer_failed'
    | 'transfer_returned'
    | 'authorize'
    | 'capture'
    | 'reverse'
    | 'fundbox_offer';
  ref: string;
  at: string;
  amountMinor?: string;
  feeMinor?: string;
  currency?: string;
  entityRef?: string;
  category?: string;
  atm?: boolean;
  kind?: 'voluntary' | 'biweekly' | 'sales_linked';
  offer?: CapitalQuote;
}
export class RailUnavailable extends Error {
  readonly unavailable = true;
}
type Config = {
  secret?: string;
  webhookSecret?: string;
  origin?: string;
  operations?: Partial<Record<RailAction['type'], string>>;
  apiVersion?: string;
  offerUrl?: string;
};
export function providerConfig(a: Agreement): Config {
  const key = /^env:(FSM_MONEY_[A-Z0-9_]+)$/.exec(a.credential)?.[1];
  if (!key || !process.env[key]) throw new RailUnavailable('Financial partner credentials are unavailable.');
  try {
    return JSON.parse(process.env[key]!) as Config;
  } catch {
    throw new RailUnavailable('The partner credential envelope is invalid.');
  }
}
function safeHref(raw: unknown) {
  if (typeof raw !== 'string') return undefined;
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:' && !u.username && !u.password) return u.href;
  } catch {}
  throw new RailUnavailable('The partner returned an invalid handoff URL.');
}
function bounded(v: unknown) {
  const s = String(v);
  if (!/^\d{1,18}$/.test(s)) throw new RailUnavailable('The partner returned an invalid monetary value.');
  return s;
}
function ref(v: unknown) {
  if (typeof v !== 'string' || !v || v.length > 255)
    throw new RailUnavailable('A valid partner identifier is required.');
  return v;
}
/** Private lender contracts are installed as an approved tenant-specific translation service. */
export class PartnerLenderRail implements MoneyServiceRail {
  async execute(_db: PoolClient, agreement: Agreement, command: string, input: RailAction) {
    const cfg = providerConfig(agreement),
      origin = safeHref(cfg.origin),
      path = cfg.operations?.[input.type];
    if (!origin || !cfg.secret || !path || !/^\/[a-zA-Z0-9_./-]+$/.test(path) || path.startsWith('//'))
      throw new RailUnavailable('An approved partner transport contract is required for this operation.');
    const url = new URL(path, origin);
    if (url.origin !== new URL(origin).origin) throw new RailUnavailable('Partner origin mismatch.');
    const r = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
      headers: {
        authorization: 'Bearer ' + cfg.secret,
        'content-type': 'application/json',
        'idempotency-key': command,
      },
      body: JSON.stringify({ account: agreement.external, commandId: command, operation: input }),
    });
    if (!r.ok) throw new RailUnavailable('Financial partner operation failed (' + r.status + ').');
    const result = (await r.json()) as ActionResult;
    return {
      ref: ref(result.ref),
      href: safeHref(result.href),
      ...(result.offers ? { offers: result.offers } : {}),
    };
  }
}
export class StripeMoneyRail implements MoneyServiceRail {
  async execute(_db: PoolClient, a: Agreement, key: string, x: RailAction): Promise<ActionResult> {
    const config = providerConfig(a);
    if (!config.secret || !/^acct_[A-Za-z0-9]+$/.test(a.external))
      throw new RailUnavailable('A connected Stripe account and approved credentials are required.');
    const headers: Record<string, string> = {
      authorization: 'Bearer ' + config.secret,
      'Stripe-Version': config.apiVersion ?? '2024-06-20',
    };
    const fetchStripe = async (path: string, params: URLSearchParams, read = false, platform = false) => {
      if (!platform) headers['Stripe-Account'] = a.external;
      if (!read) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        headers['Idempotency-Key'] = createHash('sha256')
          .update(a.id + '/' + key)
          .digest('hex');
      }
      const r = await fetch('https://api.stripe.com/v1/' + path + (read ? '?' + params : ''), {
        method: read ? 'GET' : 'POST',
        headers,
        body: read ? undefined : params.toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(12500),
      });
      if (!r.ok) throw new RailUnavailable('Stripe financial service unavailable (' + r.status + ').');
      return r.json();
    };
    if (x.type === 'capitalOffers') {
      const quotes: CapitalQuote[] = [];
      let cursor: string | undefined;
      do {
        const q = new URLSearchParams({ connected_account: a.external, limit: '100' });
        if (cursor) q.set('starting_after', cursor);
        const data = await fetchStripe('capital/financing_offers', q, true, true);
        for (const item of data.data ?? []) {
          if (item.account !== a.external && item.connected_account !== a.external) continue;
          const terms = item.offered_terms ?? {},
            rate = Number(terms.withhold_rate);
          if (!['undelivered', 'delivered', 'accepted'].includes(item.status)) continue;
          quotes.push({
            ref: ref(item.id),
            principalMinor: bounded(terms.advance_amount),
            feeMinor: bounded(terms.fee_amount),
            repaymentMode: Number.isFinite(rate) && rate > 0 ? 'sales_linked' : 'provider_terms',
            ...(Number.isFinite(rate) && rate > 0 ? { rateBps: Math.round(rate * 10000) } : {}),
            ...(item.expires_after ? { expiresAt: new Date(item.expires_after * 1000).toISOString() } : {}),
            href: safeHref(config.offerUrl),
          });
        }
        cursor = data.has_more ? ref(data.data?.at(-1)?.id) : undefined;
      } while (cursor);
      return { ref: a.external, offers: quotes };
    }
    if (x.type === 'transfer') {
      const p = new URLSearchParams({
        financial_account: x.accountRef,
        destination_payment_method: x.destinationRef,
        amount: x.amountMinor,
        currency: 'usd',
        'metadata[command]': key,
      });
      return { ref: ref((await fetchStripe('treasury/outbound_transfers', p)).id) };
    }
    if (x.type === 'issueCard') {
      const p = new URLSearchParams({
        cardholder: x.holderRef,
        financial_account: x.accountRef,
        type: 'physical',
        currency: 'usd',
        status: 'inactive',
        'shipping[name]': x.shippingName,
        'metadata[command]': key,
      });
      for (const [field, value] of Object.entries(x.shippingAddress))
        if (value) p.set('shipping[address][' + field + ']', value);
      const card = await fetchStripe('issuing/cards', p);
      if (!/^\d{4}$/.test(card.last4))
        throw new RailUnavailable('The issuer returned an invalid physical card.');
      return { ref: ref(card.id), lastFour: card.last4 };
    }
    if (x.type === 'card') {
      const p = new URLSearchParams({
        status: x.frozen ? 'inactive' : 'active',
        'spending_controls[spending_limits][0][interval]': 'daily',
        'spending_controls[spending_limits][0][amount]': x.dailyMinor,
        'spending_controls[spending_limits][1][interval]': 'monthly',
        'spending_controls[spending_limits][1][amount]': x.monthlyMinor,
      });
      if (!x.allowedCategories.length) p.set('spending_controls[allowed_categories]', '');
      for (const c of x.allowedCategories) p.append('spending_controls[allowed_categories][]', c);
      return { ref: ref((await fetchStripe('issuing/cards/' + encodeURIComponent(x.cardRef), p)).id) };
    }
    if (x.type === 'capitalAccept' && config.offerUrl)
      return { ref: x.offerRef, href: safeHref(config.offerUrl) };
    if (x.type === 'capitalRepay' && config.offerUrl)
      return { ref: x.offerRef, href: safeHref(config.offerUrl) };
    throw new RailUnavailable('That financial operation requires the connected lender’s hosted flow.');
  }
}
export class LocalMoneyRail implements MoneyServiceRail {
  async execute(db: PoolClient, a: Agreement, command: string, x: RailAction): Promise<ActionResult> {
    if (process.env.NODE_ENV === 'production')
      throw new RailUnavailable('Local money rails require a non-production environment.');
    if (x.type === 'capitalOffers')
      return {
        ref: a.external,
        offers: [
          {
            ref: 'local-capital-' + a.id,
            principalMinor: '1000000',
            feeMinor: '100000',
            repaymentMode: 'sales_linked',
            rateBps: 900,
          },
          {
            ref: 'local-fixed-' + a.id,
            principalMinor: '1000000',
            feeMinor: '100000',
            repaymentMode: 'biweekly',
            fixedMinor: '55000',
          },
        ],
      };
    if (x.type === 'capitalAccept') {
      const at = new Date().toISOString();
      await enqueueMoneyEvent(
        db,
        a,
        { type: 'approved', ref: x.offerRef, at, eventId: 'accept-' + command, currency: 'USD' },
        0
      );
      await enqueueMoneyEvent(
        db,
        a,
        {
          type: 'funded',
          ref: x.offerRef,
          at,
          eventId: 'fund-' + command,
          currency: 'USD',
          amountMinor: x.principalMinor,
        },
        3
      );
      return { ref: x.offerRef };
    }
    if (x.type === 'issueCard')
      return {
        ref: 'ic-local-' + command,
        lastFour: (BigInt('0x' + createHash('sha256').update(command).digest('hex').slice(0, 8)) % 10000n)
          .toString()
          .padStart(4, '0'),
      };
    if (x.type === 'card') return { ref: x.cardRef };
    if (x.type === 'confirm') return { ref: x.applicationRef };
    const partnerRef = 'sim-' + a.product + '-' + command;
    if (x.type === 'transfer' || x.type === 'capitalRepay') {
      const event: MoneyEvent =
        x.type === 'transfer'
          ? {
              type: 'transfer_settled',
              ref: partnerRef,
              amountMinor: x.amountMinor,
              feeMinor: '0',
              currency: 'USD',
              at: new Date().toISOString(),
              eventId: 'settle-' + command,
            }
          : {
              type: 'repayment',
              ref: partnerRef,
              entityRef: x.offerRef,
              amountMinor: x.amountMinor,
              kind: 'voluntary',
              currency: 'USD',
              at: new Date().toISOString(),
              eventId: 'repay-' + command,
            };
      await enqueueMoneyEvent(db, a, event, 3);
    }
    return { ref: partnerRef };
  }
}
export function moneyRail(a: Agreement): MoneyServiceRail {
  return a.mode === 'simulator'
    ? new LocalMoneyRail()
    : a.partner === 'stripe'
      ? new StripeMoneyRail()
      : new PartnerLenderRail();
}
export async function enqueueMoneyEvent(db: PoolClient, a: Agreement, event: MoneyEvent, delaySeconds: number) {
  if (a.mode !== 'simulator' || process.env.NODE_ENV === 'production')
    throw new RailUnavailable('This account has no simulator.');
  await db.query(
    'INSERT INTO financial_service_sim_queue(tenant_id,agreement_id,ref,event,due_at) VALUES($1,$2,$3,$4,statement_timestamp()+make_interval(secs=>$5)) ON CONFLICT(tenant_id,agreement_id,ref) DO NOTHING',
    [a.tenant, a.id, event.eventId, JSON.stringify(event), delaySeconds]
  );
}
export function signMoneyCallback(secret: string, timestamp: string, body: string) {
  return createHmac('sha256', secret)
    .update(timestamp + '.' + body)
    .digest('hex');
}
export function checkSignature(secret: string, header: string, body: string, now = Date.now()) {
  const fields = header.split(',').map((x) => x.split('=')),
    t = fields.find((x) => x[0] === 't')?.[1];
  if (!t || !/^\d{10}$/.test(t) || Math.abs(now / 1000 - Number(t)) > 300) return false;
  const expected = Buffer.from(signMoneyCallback(secret, t, body), 'hex');
  return fields
    .filter((x) => x[0] === 'v1' && /^[a-f0-9]{64}$/.test(x[1]))
    .some((x) => timingSafeEqual(expected, Buffer.from(x[1], 'hex')));
}
