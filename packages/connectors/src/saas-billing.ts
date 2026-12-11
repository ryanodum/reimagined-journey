import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

type Env = Record<string, string | undefined>;
export type BillingPlan = 'Solo' | 'Crew';
export type BillingTerm = 'month_to_month' | 'annual_prepaid';
export interface BillingSelection {
  plan: BillingPlan;
  commitment: BillingTerm;
  extraSeats: number;
}
export interface CheckoutInput extends BillingSelection {
  tenantId: string;
  email: string;
  successUrl: string;
  cancelUrl: string;
  customerId?: string;
  requestKey?: string;
}
export interface StripeItem {
  id: string;
  price: { id: string };
  quantity: number;
}
export interface StripeSubscription {
  id: string;
  customer: string;
  status: string;
  latest_invoice?: {status: string} | null;
  metadata: Record<string, string>;
  items: { data: StripeItem[]; has_more?: boolean };
}
export function billingMode(env: Env = process.env): 'stripe' | 'simulator' {
  return env.NODE_ENV === 'production' || ['production', 'stripe'].includes(env.FSM_SAAS_BILLING_MODE ?? '')
    ? 'stripe' : 'simulator';
}
export function validSelection(i: BillingSelection) {
  return (
    (i.plan === 'Solo' || i.plan === 'Crew') &&
    ['month_to_month', 'annual_prepaid'].includes(i.commitment) &&
    Number.isInteger(i.extraSeats) &&
    i.extraSeats >= 0 &&
    i.extraSeats <= (i.plan === 'Crew' ? 10 : 0)
  );
}
function priceKey(plan: BillingPlan, term: BillingTerm, extra = false) {
  return (
    'FSM_STRIPE_PRICE_' +
    plan.toUpperCase() +
    (extra ? '_EXTRA_SEAT' : '') +
    (term === 'annual_prepaid' ? '_ANNUAL' : '_MONTHLY')
  );
}
export class IgnoredBillingEvent extends Error {}

export class StripeBillingRejection extends Error {}
export class SmsOverageReconciliationRequired extends Error {}

export interface SmsOverageReport {
  tenantId: string;
  eventId: string;
  deliveryId: string;
  priceId: string;
  segments: number;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  recordedAt: Date;
}

async function stripeRequest(env: Env, transport: typeof fetch, path: string, body?: URLSearchParams,
  key?: string, version = '2026-02-25.clover', signal = AbortSignal.timeout(10000)) {
  const secret = env.FSM_STRIPE_BILLING_SECRET_KEY ?? env.FSM_STRIPE_SECRET_KEY;
  if (!secret) throw new Error('Stripe Billing is unavailable.');
  const response = await transport('https://api.stripe.com/v1/' + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      authorization: 'Bearer ' + secret,
      'Stripe-Version': version,
      ...(key ? { 'Idempotency-Key': key } : {}),
    },
    body,
    redirect: 'error',
    signal,
  });
  if (!response.ok) {
    if (response.status >= 400 && response.status < 500 && ![401,403,408,409,429].includes(response.status))
      throw new StripeBillingRejection('Stripe Billing rejected the request.');
    throw new Error('Stripe Billing request failed.');
  }
  return response.json();
}

export async function reportMeteredSmsOverage(input: SmsOverageReport, transport: typeof fetch = fetch,
  bindRequest?: (requestHash: string) => Promise<Date | null>) {
  if (!Number.isSafeInteger(input.segments) || input.segments < 1 || !input.deliveryId || !input.priceId)
    throw new StripeBillingRejection('Invalid SMS overage.');

  async function bind(path: string, body?: URLSearchParams) {
    if (!bindRequest) return;
    const hash = createHash('sha256').update(JSON.stringify([path, body?.toString()])).digest('hex');
    const until = await bindRequest(hash);
    if (!until || Date.now() >= until.getTime())
      throw new SmsOverageReconciliationRequired('SMS usage requires reconciliation before resubmission.');
  }
  if (billingMode() === 'simulator') {
    await bind('simulator');
    return { state: 'simulated' as const, ref: 'sim-overage-' + input.eventId };
  }

  if (!input.stripeCustomerId?.trim())
    throw new SmsOverageReconciliationRequired('The tenant has no Stripe billing customer ID.');
  const eventName = process.env.FSM_STRIPE_SMS_METER_EVENT_NAME?.trim();
  const timestamp = String(Math.floor(input.recordedAt.getTime() / 1000));
  const signal = AbortSignal.timeout(10000);
  if (eventName) {
    const body = new URLSearchParams({
      event_name: eventName, identifier: input.deliveryId, timestamp,
      'payload[stripe_customer_id]': input.stripeCustomerId, 'payload[value]': String(input.segments),
    });
    const path = 'billing/meter_events';
    await bind(path, body);
    const event = await stripeRequest(process.env, transport, path, body,
      'sms-overage:' + input.tenantId + ':' + input.eventId, undefined, signal);
    if (event.identifier !== input.deliveryId) throw new Error('Missing Stripe meter event confirmation.');
    return { state: 'reported' as const, ref: input.deliveryId };
  }

  if (!input.stripeSubscriptionId?.trim())
    throw new SmsOverageReconciliationRequired('The tenant has no Stripe subscription ID for legacy usage records.');
  // Basil removed usage_records. One page of 100 covers Stripe's 20 items per subscription.
  const version = '2025-02-24.acacia';
  const query = new URLSearchParams({ subscription: input.stripeSubscriptionId, limit: '100' });
  const items = await stripeRequest(process.env, transport, 'subscription_items?' + query, undefined,
    undefined, version, signal);
  if (!Array.isArray(items.data) || items.has_more) throw new Error('Incomplete Stripe subscription item list.');
  const matching = items.data.filter((item: StripeItem) => item.price.id === input.priceId);
  if (matching.length !== 1 || !matching[0].id)
    throw new SmsOverageReconciliationRequired('The Stripe subscription has no unique item for the SMS overage price.');
  const path = 'subscription_items/' + encodeURIComponent(matching[0].id) + '/usage_records';
  const body = new URLSearchParams({ quantity: String(input.segments), action: 'increment', timestamp });
  await bind(path, body);
  const usage = await stripeRequest(process.env, transport, path, body, 'sms-overage:' + input.eventId, version, signal);
  if (!usage.id) throw new Error('Missing Stripe usage record confirmation.');
  return { state: 'reported' as const, ref: String(usage.id) };
}

export function subscriptionSelection(
  s: StripeSubscription,
  env: Env = process.env
): BillingSelection & { priceId: string } {
  if (!s.items.has_more) {
    for (const plan of ['Solo', 'Crew'] as const)
      for (const commitment of ['month_to_month', 'annual_prepaid'] as const) {
        const priceId = env[priceKey(plan, commitment)];
        const base = s.items.data.find((i) => priceId && i.price.id === priceId && i.quantity === 1);
        if (!base || !priceId) continue;
        const others = s.items.data.filter((i) => i !== base && i.price.id !== env.FSM_STRIPE_SMS_OVERAGE_PRICE_ID);
        const extraSeats = others[0]?.quantity ?? 0;
        if (
          others.length &&
          (others.length !== 1 ||
            plan !== 'Crew' || extraSeats < 1 ||
            others[0].price.id !== env[priceKey(plan, commitment, true)])
        )
          continue;
        if (validSelection({ plan, commitment, extraSeats }))
          return { plan, commitment, extraSeats, priceId };
      }
  }
  throw new IgnoredBillingEvent('unrecognized_subscription_items');
}
export function verifyBillingWebhook(rawBody: Buffer | string, signatureHeader: string, secret: string) {
  if (!secret || typeof signatureHeader !== 'string') return false;
  const parts = signatureHeader.split(',').map((x) => x.trim());
  const timestamps = parts.filter((x) => /^t=\d+$/.test(x));
  if (timestamps.length !== 1) return false;
  const timestamp = timestamps[0].slice(2);
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300) return false;
  const digest = createHmac('sha256', secret)
    .update(timestamp + '.')
    .update(rawBody)
    .digest();
  return parts.some(
    (x) => /^v1=[a-f\d]{64}$/i.test(x) && timingSafeEqual(digest, Buffer.from(x.slice(3), 'hex'))
  );
}
export class StripeSaasBilling {
  verifyBillingWebhook = verifyBillingWebhook;
  private env: Env;
  private transport: typeof fetch;
  constructor(env: Env = process.env, transport: typeof fetch = fetch) {
    this.env = env;
    this.transport = transport;
  }
  private async request(path: string, body?: URLSearchParams, key?: string) {
    return stripeRequest(this.env, this.transport, path, body, key);
  }
  private items(i: BillingSelection) {
    if (!validSelection(i)) throw new Error('Invalid billing selection.');
    const prices = [{ price: this.env[priceKey(i.plan, i.commitment)], quantity: 1 }];
    if (i.extraSeats)
      prices.push({ price: this.env[priceKey('Crew', i.commitment, true)], quantity: i.extraSeats });
    if (prices.some((p) => !p.price)) throw new Error('Stripe Billing price is unavailable.');
    return prices;
  }
  async createCheckoutSession(i: CheckoutInput) {
    const body = new URLSearchParams({
      mode: 'subscription',
      client_reference_id: i.tenantId,
      success_url: i.successUrl,
      cancel_url: i.cancelUrl,
    });
    body.set(i.customerId ? 'customer' : 'customer_email', i.customerId || i.email);
    for (const [k, v] of Object.entries({
      fsm_tenant: i.tenantId,
      fsm_plan: i.plan,
      fsm_commitment: i.commitment,
      fsm_extra_seats: String(i.extraSeats),
    })) {
      body.set('metadata[' + k + ']', v);
      body.set('subscription_data[metadata][' + k + ']', v);
    }
    this.items(i).forEach((item, n) => {
      body.set('line_items[' + n + '][price]', item.price!);
      body.set('line_items[' + n + '][quantity]', String(item.quantity));
    });
    const session = await this.request('checkout/sessions', body, i.requestKey);
    if (!session.id || !session.url) throw new Error('Stripe did not return a checkout URL.');
    return { sessionId: String(session.id), url: String(session.url) };
  }
  async createBillingPortalSession(i: { customerId: string; returnUrl: string }) {
    const session = await this.request(
      'billing_portal/sessions',
      new URLSearchParams({ customer: i.customerId, return_url: i.returnUrl })
    );
    if (!session.url) throw new Error('Stripe did not return a portal URL.');
    return { url: String(session.url) };
  }
  async checkoutStatus(id: string): Promise<{ status: string }> {
    return this.request('checkout/sessions/' + encodeURIComponent(id));
  }
  async expireCheckout(id: string) {
    await this.request('checkout/sessions/' + encodeURIComponent(id) + '/expire', new URLSearchParams());
  }
  async subscription(id: string, includeInvoice = false): Promise<StripeSubscription> {
    return this.request('subscriptions/' + encodeURIComponent(id) + (includeInvoice ? '?expand[]=latest_invoice' : ''));
  }
  // Replace existing subscription items. Stripe holds a chargeable amendment until its invoice is paid.
  async changeSubscription(id: string, i: CheckoutInput) {
    const sub = await this.subscription(id);
    if (sub.customer !== i.customerId || sub.metadata.fsm_tenant !== i.tenantId)
      throw new Error('Subscription mismatch.');
    const current = subscriptionSelection(sub, this.env);
    const portal = () =>
      this.createBillingPortalSession({ customerId: sub.customer, returnUrl: i.successUrl });
    if (current.plan === i.plan && current.commitment === i.commitment && current.extraSeats === i.extraSeats)
      return { sessionId: id, ...(await portal()) };
    const base = sub.items.data.find((item) => item.price.id === current.priceId)!;
    const extra = sub.items.data.find((item) => item !== base && item.price.id !== this.env.FSM_STRIPE_SMS_OVERAGE_PRICE_ID);
    const body = new URLSearchParams({
      payment_behavior: 'pending_if_incomplete',
      proration_behavior: 'always_invoice',
      'expand[]': 'latest_invoice',
    });
    this.items(i).forEach((item, n) => {
      const prior = n === 0 ? base : extra;
      if (prior) body.set('items[' + n + '][id]', prior.id);
      body.set('items[' + n + '][price]', item.price!);
      body.set('items[' + n + '][quantity]', String(item.quantity));
    });
    if (extra && !i.extraSeats) {
      body.set('items[1][id]', extra.id);
      body.set('items[1][deleted]', 'true');
    }
    const key = createHash('sha256')
      .update(JSON.stringify([i.requestKey, sub.items.data, body.toString()]))
      .digest('hex');
    const updated = await this.request('subscriptions/' + encodeURIComponent(id), body, key);
    return { sessionId: id, url: updated.latest_invoice?.hosted_invoice_url || (await portal()).url };
  }
}
export class LocalSimulatorSaasBilling {
  constructor(env: Env = process.env) {
    if (env.NODE_ENV === 'production' || process.env.NODE_ENV === 'production')
      throw new Error('Local billing simulation is disabled in production.');
  }
  async createCheckoutSession(i: CheckoutInput) {
    if (!validSelection(i)) throw new Error('Invalid billing selection.');
    return { sessionId: 'sim_checkout_' + randomUUID(), url: i.successUrl };
  }
  async createBillingPortalSession(i: { customerId: string; returnUrl: string }) {
    return { url: i.returnUrl };
  }
}
