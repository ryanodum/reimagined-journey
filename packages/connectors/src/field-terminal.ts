import { createHash } from 'node:crypto';
import { connectedStripe, type StripeTransport } from './stripe-connect.ts';
import type { PoolClient } from 'pg';
import type { Merchant } from './wallet.ts';

export interface TerminalOrder {
  tenant: string;
  attempt: string;
  device: string;
  merchant: Merchant;
  amountMinor: string;
  currency: string;
  mode: 'tap' | 'reader';
  readerRef: string | null;
}
export interface TerminalCharge {
  reference: string;
  status: 'succeeded' | 'requires_presentation' | 'processing' | 'declined';
  clientSecret?: string;
}
export class TerminalRailError extends Error {}
export interface TerminalRail {
  create(db: PoolClient, order: TerminalOrder): Promise<TerminalCharge>;
  retrieve(db: PoolClient, order: TerminalOrder, reference: string): Promise<TerminalCharge>;
  verifyEnrollment(merchant: Merchant, location: string, reader: string | null): Promise<void>;
  connectionToken(merchant: Merchant, location: string): Promise<string>;
}
type StripeIntent = {
  id: string;
  amount: number;
  amount_received: number;
  currency: string;
  status: string;
  client_secret: string | null;
  metadata: Record<string, string>;
  last_payment_error?: unknown;
};
function canonical(intent: StripeIntent, order: TerminalOrder): TerminalCharge {
  if (
    !/^pi_[A-Za-z0-9_]+$/.test(intent.id) ||
    String(intent.amount) !== order.amountMinor ||
    intent.currency?.toUpperCase() !== order.currency ||
    intent.metadata?.fsm_attempt !== order.attempt ||
    intent.metadata?.fsm_tenant !== order.tenant ||
    (intent.status === 'succeeded' && String(intent.amount_received) !== order.amountMinor)
  )
    throw new TerminalRailError('The processor response could not be reconciled.');
  if (intent.status === 'succeeded') return { reference: intent.id, status: 'succeeded' };
  if (
    intent.status === 'canceled' ||
    (intent.status === 'requires_payment_method' && intent.last_payment_error)
  )
    return { reference: intent.id, status: 'declined' };
  if (
    order.mode === 'tap' &&
    ['requires_payment_method', 'requires_confirmation'].includes(intent.status) &&
    intent.client_secret
  )
    return { reference: intent.id, status: 'requires_presentation', clientSecret: intent.client_secret };
  return { reference: intent.id, status: 'processing' };
}
export class StripeTerminalRail implements TerminalRail {
  private readonly transport: StripeTransport;
  constructor(transport: typeof fetch = fetch) {
    this.transport = connectedStripe(transport);
  }
  private async request<T>(
    m: Merchant,
    method: 'GET' | 'POST',
    path: string,
    fields?: URLSearchParams,
    key?: string
  ): Promise<T> {
    let response: Response;
    try {
      response = await this.transport(m, method, path, fields, key);
    } catch {
      throw new TerminalRailError('Terminal connection interrupted. Retry the original collection.');
    }
    if (!response.ok)
      throw new TerminalRailError(
        'The processor could not complete the terminal request. Retry the original collection.'
      );
    return response.json() as Promise<T>;
  }
  async create(db: PoolClient, order: TerminalOrder) {
    const body = new URLSearchParams({
      amount: order.amountMinor,
      currency: order.currency.toLowerCase(),
      'payment_method_types[]': 'card_present',
      capture_method: 'automatic',
      'metadata[fsm_tenant]': order.tenant,
      'metadata[fsm_attempt]': order.attempt
    });
    const intent = await this.request<StripeIntent>(
      order.merchant,
      'POST',
      'payment_intents',
      body,
      order.attempt + '/intent'
    );
    const state = canonical(intent, order);
    if (
      order.mode === 'reader' &&
      intent.status === 'requires_payment_method' &&
      !intent.last_payment_error
    ) {
      if (!order.readerRef || !/^tmr_[A-Za-z0-9]+$/.test(order.readerRef))
        throw new TerminalRailError('Choose a paired Stripe reader.');
      await this.request(
        order.merchant,
        'POST',
        'terminal/readers/' + order.readerRef + '/process_payment_intent',
        new URLSearchParams({ payment_intent: intent.id }),
        order.attempt + '/reader'
      );
      return this.retrieve(db, order, intent.id);
    }
    return state;
  }
  async retrieve(_db: PoolClient, order: TerminalOrder, ref: string) {
    if (!/^pi_[A-Za-z0-9_]+$/.test(ref)) throw new TerminalRailError('Invalid terminal payment reference.');
    return canonical(
      await this.request<StripeIntent>(order.merchant, 'GET', 'payment_intents/' + ref),
      order
    );
  }
  async verifyEnrollment(merchant: Merchant, location: string, reader: string | null) {
    if (!/^tml_[A-Za-z0-9]+$/.test(location) || (reader !== null && !/^tmr_[A-Za-z0-9]+$/.test(reader)))
      throw new TerminalRailError('Enter a valid terminal location and reader.');
    const site = await this.request<{ id: string; deleted?: boolean }>(
      merchant,
      'GET',
      'terminal/locations/' + location
    );
    if (site.id !== location || site.deleted)
      throw new TerminalRailError('The connected merchant does not own this terminal location.');
    if (reader) {
      const device = await this.request<{ id: string; location: string; deleted?: boolean }>(
        merchant,
        'GET',
        'terminal/readers/' + reader
      );
      if (device.id !== reader || device.location !== location || device.deleted)
        throw new TerminalRailError('The reader is not registered at this location.');
    }
  }
  async connectionToken(merchant: Merchant, location: string) {
    if (!/^tml_[A-Za-z0-9]+$/.test(location))
      throw new TerminalRailError('A verified terminal location is required.');
    const result = await this.request<{ secret: string }>(
      merchant,
      'POST',
      'terminal/connection_tokens',
      new URLSearchParams({ location })
    );
    if (!result.secret) throw new TerminalRailError('No terminal token was issued.');
    return result.secret;
  }
}
export function simulatorTerminalReferences(merchant: Merchant) {
  const fingerprint = createHash('sha256')
    .update(merchant.tenantId + '/' + merchant.id + '/' + merchant.merchantRef)
    .digest('hex')
    .slice(0, 20);
  return { locationRef: 'tml_sim' + fingerprint, readerRef: 'tmr_sim' + fingerprint };
}
export class SimulatedTerminalRail implements TerminalRail {
  async create(db: PoolClient, o: TerminalOrder) {
    const ref = 'pi_sim_' + o.attempt.replaceAll('-', '');
    await db.query(
      `INSERT INTO terminal_sim_intents(tenant_id,attempt_id,gateway_id,provider_ref,amount_minor,currency,outcome,settles_at)
   SELECT $1,$2,$3,$4,$5,$6,coalesce(r.outcome,'approve'),coalesce(r.available_at,now()) FROM (VALUES(1)) seed(n)
   LEFT JOIN terminal_sim_rules r ON r.tenant_id=$1 AND r.device_id=$7 ON CONFLICT(tenant_id,attempt_id) DO NOTHING`,
      [o.tenant, o.attempt, o.merchant.id, ref, o.amountMinor, o.currency, o.device]
    );
    return this.retrieve(db, o, ref);
  }
  async retrieve(db: PoolClient, o: TerminalOrder, ref: string): Promise<TerminalCharge> {
    const row = (
      await db.query<{ outcome: string; due: boolean }>(
        `SELECT outcome,settles_at<=statement_timestamp() AS due FROM terminal_sim_intents
   WHERE tenant_id=$1 AND attempt_id=$2 AND gateway_id=$3 AND provider_ref=$4 AND amount_minor=$5 AND currency=$6`,
        [o.tenant, o.attempt, o.merchant.id, ref, o.amountMinor, o.currency]
      )
    ).rows[0];
    if (!row) throw new TerminalRailError('Simulated terminal payment unavailable.');
    return {
      reference: ref,
      status: row.outcome === 'decline' ? 'declined' : row.due ? 'succeeded' : 'processing'
    };
  }
  async verifyEnrollment(merchant: Merchant, location: string, reader: string | null) {
    const offered = simulatorTerminalReferences(merchant);
    if (location !== offered.locationRef || (reader !== null && reader !== offered.readerRef))
      throw new TerminalRailError('Enter a local simulator location and reader.');
  }
  async connectionToken(): Promise<string> {
    throw new TerminalRailError('The local terminal accepts simulated collection without a device token.');
  }
}
export function terminalRail(merchant: Merchant): TerminalRail {
  if (merchant.credentialRef.startsWith('simulator:') && process.env.NODE_ENV !== 'production')
    return new SimulatedTerminalRail();
  return new StripeTerminalRail();
}
