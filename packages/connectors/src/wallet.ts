import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';

export interface Merchant {
  id: string;
  tenantId: string;
  provider: string;
  merchantRef: string;
  credentialRef: string;
  country: string;
  platformFeeBps?: number;
  platformFeeFixedMinor?: number;
  achFeeBps?: number;
  achFeeCapMinor?: number;
}
export interface SetupSession {
  sessionRef: string;
  checkoutUrl: string | null;
  expiresAt: Date;
}
export interface VaultedCard {
  token: string;
  lastFour: string;
  brand: string;
  expiryMonth: number;
  expiryYear: number;
  mandateRef: string;
}
export type SimulationChoice = 'visa' | 'mastercard' | 'decline' | 'cancel';
export class WalletRailError extends Error {
  code: 'UNAVAILABLE' | 'INCOMPLETE' | 'EXPIRED';
  constructor(code: WalletRailError['code'], message: string) {
    super(message);
    this.code = code;
  }
}
export interface WalletRail {
  mode: 'production' | 'simulator';
  createCustomer(clientId: string): Promise<string>;
  customerForCard(token: string): Promise<string | null>;
  createSetup(id: string, customerRef: string, origin: string): Promise<SetupSession>;
  verifiedCard(id: string, customerRef: string, sessionRef: string): Promise<VaultedCard>;
  detach(token: string, customerRef: string, idempotencyKey: string): Promise<void>;
}
const key = (s: string) => createHash('sha256').update(s).digest('hex');
const paused = () => new WalletRailError('UNAVAILABLE', 'The payment provider is unavailable. Try again.');
const incomplete = () => new WalletRailError('INCOMPLETE', 'Card setup has not completed.');
const tokenId = (value: string) => {
  if (!/^[a-z]+_[a-zA-Z0-9]+$/.test(value)) throw paused();
  return encodeURIComponent(value);
};

// Each operation is scoped to the connected merchant. Stripe secret values never enter stored transport or user-visible errors.
class StripeWallet implements WalletRail {
  readonly mode = 'production';
  private readonly merchant: Merchant;
  constructor(merchant: Merchant) {
    this.merchant = merchant;
  }
  async call<T>(
    method: 'GET' | 'POST',
    path: string,
    fields: Record<string, string>,
    idempotencyKey?: string
  ): Promise<T> {
    const ref = this.merchant.credentialRef;
    const envName = /^env:(FSM_STRIPE_SECRET_KEY(?:_[A-Z0-9_]+)?)$/.exec(ref)?.[1];
    const secret = envName ? process.env[envName] : undefined;
    if (!secret || !/^(?:sk|rk)_(?:live|test)_/.test(secret)) throw paused();
    const headers: Record<string, string> = {
      Authorization: 'Bearer ' + secret,
      'Stripe-Version': '2024-06-20'
    };
    if (this.merchant.provider === 'stripe_connect') {
      if (!/^acct_[A-Za-z0-9]+$/.test(this.merchant.merchantRef)) throw paused();
      headers['Stripe-Account'] = this.merchant.merchantRef;
    }
    const params = new URLSearchParams(fields),
      url = new URL('/v1/' + path, 'https://api.stripe.com');
    if (method === 'GET') url.search = params.toString();
    else headers['Content-Type'] = 'application/x-www-form-urlencoded';
    if (idempotencyKey)
      headers['Idempotency-Key'] = key(
        this.merchant.tenantId + '/' + this.merchant.id + '/' + idempotencyKey
      );
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: method === 'POST' ? params : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(8000)
      });
    } catch {
      throw paused();
    }
    if (!response.ok) throw paused();
    return (await response.json()) as T;
  }
  async createCustomer(clientId: string) {
    const data = await this.call<{ id: string }>(
      'POST',
      'customers',
      { 'metadata[fsm_client]': clientId },
      'customer/' + clientId
    );
    if (!/^cus_[A-Za-z0-9]+$/.test(data.id)) throw paused();
    return data.id;
  }
  async customerForCard(token: string) {
    if (!/^pm_[A-Za-z0-9]+$/.test(token)) throw paused();
    const method = await this.call<{ id: string; type: string; customer: string | null }>(
      'GET',
      'payment_methods/' + tokenId(token),
      {}
    );
    if (
      method.id !== token ||
      method.type !== 'card' ||
      (method.customer !== null && !/^cus_[A-Za-z0-9]+$/.test(method.customer))
    )
      throw paused();
    return method.customer;
  }
  async createSetup(id: string, customerRef: string, origin: string) {
    const redirect = new URL('/wallet/return', origin);
    if (redirect.protocol !== 'https:')
      throw new WalletRailError('UNAVAILABLE', 'The customer return address must use HTTPS.');
    redirect.searchParams.set('setup', id);
    const data = await this.call<{ id: string; url: string; expires_at: number }>(
      'POST',
      'checkout/sessions',
      {
        mode: 'setup',
        customer: customerRef,
        'payment_method_types[0]': 'card',
        client_reference_id: id,
        success_url: redirect.href,
        cancel_url: new URL('/?wallet=cancelled', origin).href,
        'setup_intent_data[metadata][fsm_setup]': id
      },
      'setup/' + id
    );
    let hosted: URL;
    try {
      hosted = new URL(data.url);
    } catch {
      throw paused();
    }
    if (
      hosted.origin !== 'https://checkout.stripe.com' ||
      hosted.username ||
      hosted.password ||
      !/^cs_[A-Za-z0-9_]+$/.test(data.id) ||
      !Number.isFinite(data.expires_at)
    )
      throw paused();
    return { sessionRef: data.id, checkoutUrl: hosted.href, expiresAt: new Date(data.expires_at * 1000) };
  }
  async verifiedCard(id: string, customerRef: string, sessionRef: string): Promise<VaultedCard> {
    // Checkout IDs may contain additional underscores after the cs_ prefix.
    if (!/^cs_[A-Za-z0-9_]+$/.test(sessionRef)) throw paused();
    interface Method {
      id: string;
      customer: string;
      type: string;
      card: { last4: string; brand: string; exp_month: number; exp_year: number };
    }
    interface Intent {
      id: string;
      status: string;
      customer: string;
      metadata: { fsm_setup: string };
      payment_method: Method;
      mandate?: string | null;
    }
    const session = await this.call<{
      status: string;
      mode: string;
      client_reference_id: string;
      customer: string;
      setup_intent: Intent;
    }>('GET', 'checkout/sessions/' + encodeURIComponent(sessionRef), {
      'expand[0]': 'setup_intent.payment_method'
    });
    if (session.status === 'expired') throw new WalletRailError('EXPIRED', 'Card setup expired.');
    const i = session.setup_intent,
      pm = i?.payment_method;
    if (
      session.status !== 'complete' ||
      session.mode !== 'setup' ||
      session.client_reference_id !== id ||
      session.customer !== customerRef ||
      i?.status !== 'succeeded' ||
      i.customer !== customerRef ||
      i.metadata?.fsm_setup !== id ||
      pm?.type !== 'card' ||
      pm.customer !== customerRef
    )
      throw incomplete();
    if (
      !/^pm_[A-Za-z0-9]+$/.test(pm.id) ||
      !/^seti_[A-Za-z0-9]+$/.test(i.id) ||
      !pm.card ||
      !/^\d{4}$/.test(pm.card.last4) ||
      typeof pm.card.brand !== 'string' ||
      !Number.isInteger(pm.card.exp_month) ||
      pm.card.exp_month < 1 ||
      pm.card.exp_month > 12 ||
      !Number.isInteger(pm.card.exp_year) ||
      pm.card.exp_year < 2000 ||
      pm.card.exp_year > 9999
    )
      throw paused();
    return {
      token: pm.id,
      lastFour: pm.card.last4,
      brand: pm.card.brand,
      expiryMonth: pm.card.exp_month,
      expiryYear: pm.card.exp_year,
      mandateRef: i.mandate ?? i.id
    };
  }
  async detach(token: string, customerRef: string, idempotencyKey: string) {
    const ref = tokenId(token);
    const pm = await this.call<{ customer: string | null }>('GET', 'payment_methods/' + ref, {});
    if (pm.customer === null) return; // A provider success acknowledgement may have been lost.
    if (pm.customer !== customerRef) throw paused();
    await this.call('POST', 'payment_methods/' + ref + '/detach', {}, 'detach/' + idempotencyKey);
  }
}

export class SimulatedWallet implements WalletRail {
  readonly mode = 'simulator';
  private readonly db: PoolClient;
  private readonly merchant: Merchant;
  constructor(db: PoolClient, merchant: Merchant) {
    this.db = db;
    this.merchant = merchant;
  }
  async createCustomer(clientId: string) {
    return 'cus_sim' + key(this.merchant.id + clientId).slice(0, 24);
  }
  async customerForCard(token: string) {
    return (
      (
        await this.db.query<{ customer_ref: string }>(
          `SELECT customer_ref FROM wallet_sim_setups WHERE tenant_id=$1
      AND gateway_id=$2 AND outcome IN ('visa','mastercard') AND NOT detached AND 'pm_sim'||replace(id::text,'-','')=$3`,
          [this.merchant.tenantId, this.merchant.id, token]
        )
      ).rows[0]?.customer_ref ?? null
    );
  }
  async createSetup(id: string, customerRef: string): Promise<SetupSession> {
    await this.db.query(
      'INSERT INTO wallet_sim_setups(tenant_id,id,gateway_id,customer_ref) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      [this.merchant.tenantId, id, this.merchant.id, customerRef]
    );
    return { sessionRef: 'cs_sim_' + id, checkoutUrl: null, expiresAt: new Date(Date.now() + 86400000) };
  }
  async simulate(id: string, customerRef: string, outcome: SimulationChoice) {
    const result = await this.db.query(
      `UPDATE wallet_sim_setups SET outcome=$5 WHERE tenant_id=$1 AND id=$2 AND gateway_id=$3
      AND customer_ref=$4 AND (outcome IS NULL OR outcome=$5)`,
      [this.merchant.tenantId, id, this.merchant.id, customerRef, outcome]
    );
    if (!result.rowCount) throw incomplete();
    return { state: outcome === 'cancel' ? 'cancelled' : outcome === 'decline' ? 'failed' : 'succeeded' };
  }
  async verifiedCard(id: string, customerRef: string, sessionRef: string) {
    if (sessionRef !== 'cs_sim_' + id) throw incomplete();
    const record = (
      await this.db.query<{ outcome: SimulationChoice | null }>(
        `SELECT outcome FROM wallet_sim_setups
      WHERE tenant_id=$1 AND id=$2 AND customer_ref=$3 AND gateway_id=$4 AND NOT detached`,
        [this.merchant.tenantId, id, customerRef, this.merchant.id]
      )
    ).rows[0];
    if (record?.outcome !== 'visa' && record?.outcome !== 'mastercard') throw incomplete();
    return {
      token: 'pm_sim' + id.replaceAll('-', ''),
      brand: record.outcome,
      lastFour: record.outcome === 'visa' ? '4242' : '4444',
      expiryMonth: 12,
      expiryYear: 2099,
      mandateRef: 'seti_sim' + id.replaceAll('-', '')
    };
  }
  async detach(token: string, customerRef: string) {
    if (token.startsWith('pm_simbank')) {
      await this.db.query(`UPDATE bank_link_simulations b SET detached=true FROM customer_bank_setups s
        WHERE b.tenant_id=$1 AND s.gateway_id=$2 AND s.customer_ref=$3 AND b.provider_method=$4
        AND (s.tenant_id,s.id)=(b.tenant_id,b.setup_id)`,[this.merchant.tenantId,this.merchant.id,customerRef,token]);
      return;
    }

    await this.db.query(
      `UPDATE wallet_sim_setups SET detached=true WHERE tenant_id=$1 AND gateway_id=$2
      AND customer_ref=$3 AND 'pm_sim'||replace(id::text,'-','')=$4`,
      [this.merchant.tenantId, this.merchant.id, customerRef, token]
    );
  }
}

export function walletRail(db: PoolClient, merchant: Merchant): WalletRail {
  if (!['stripe', 'stripe_connect'].includes(merchant.provider)) throw paused();
  if (merchant.credentialRef.startsWith('simulator:') && process.env.NODE_ENV==='production') throw paused();
  return merchant.credentialRef.startsWith('simulator:')
    ? new SimulatedWallet(db, merchant)
    : new StripeWallet(merchant);
}
