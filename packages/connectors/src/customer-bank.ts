import { createHash, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { connectedStripe } from './stripe-connect.ts';
import type { Merchant } from './wallet.ts';
export type BankEntry = 'manual' | 'check_scan' | 'plaid';
export interface BankDetails {
  routing: string;
  account: string;
  kind: 'checking' | 'savings';
  holder: string;
  holderType: 'individual' | 'company';
}
export interface BankContext {
  tenant: string;
  client: string;
  setup: string;
  customer: string;
  merchant: Merchant;
}
export interface DebitAcceptance {
  ip: string;
  userAgent: string;
}
export interface BankVerification {
  state: 'pending' | 'verified' | 'failed';
  ref: string;
  lastFour: string;
  method: string;
  mandate: string | null;
}
export class BankRailError extends Error {}
const bad = (s: string): never => {
  throw new BankRailError(s);
};
export function validRouting(s: string) {
  return (
    /^[0-9]{9}$/.test(s) &&
    /^(?:0[0-9]|1[0-2]|2[1-9]|3[0-2]|6[1-9]|7[0-2]|80)/.test(s) &&
    s !== '000000000' &&
    [...s].reduce((sum, x, i) => sum + Number(x) * [3, 7, 1][i % 3], 0) % 10 === 0
  );
}
export function validBank(i: BankDetails) {
  if (
    !validRouting(i.routing) ||
    !/^\d{4,17}$/.test(i.account) ||
    !['checking', 'savings'].includes(i.kind) ||
    !['individual', 'company'].includes(i.holderType) ||
    !i.holder.trim() ||
    i.holder.length > 150
  )
    bad('Review the routing number, account number, holder and account type.');
  return i;
}
export interface CustomerBankRail {
  readonly mode: 'production' | 'simulator';
  link(c: BankContext): Promise<string>;
  fromPlaid(
    c: BankContext,
    link: string,
    publicToken: string,
    accountId: string,
    holder: string,
    holderType: BankDetails['holderType']
  ): Promise<BankDetails>;
  create(
    c: BankContext,
    entry: BankEntry,
    details: BankDetails,
    accepted: DebitAcceptance
  ): Promise<BankVerification>;
  read(c: BankContext, ref: string): Promise<BankVerification>;
  verify(c: BankContext, ref: string, amounts: [number, number] | string): Promise<BankVerification>;
}
export function validAmounts(a: number[]): a is [number, number] {
  return a.length === 2 && a.every((x) => Number.isInteger(x) && x >= 1 && x <= 99);
}
type SetupIntent = {
  id: string;
  customer: string;
  status: string;
  metadata: Record<string, string>;
  payment_method: {
    id: string;
    type: string;
    customer: string | null;
    us_bank_account?: { last4: string; status_details?: { blocked?: object } };
  };
  mandate: string | null;
  next_action?: { type: string };
};
export class StripePlaidBankRail implements CustomerBankRail {
  readonly mode = 'production';
  private transport: typeof fetch;
  private stripe: ReturnType<typeof connectedStripe>;
  constructor(transport: typeof fetch = fetch) {
    this.transport = transport;
    this.stripe = connectedStripe(transport);
  }
  private async plaid<T>(path: string, input: object): Promise<T> {
    const host = process.env.FSM_PLAID_ENV === 'sandbox' ? 'sandbox.plaid.com' : 'production.plaid.com',
      client = process.env.PLAID_CLIENT_ID,
      secret = process.env.PLAID_SECRET;
    if (!client || !secret) bad('The bank login provider is unavailable.');
    const response = await this.transport('https://' + host + path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'Plaid-Version': '2020-09-14',
        'PLAID-CLIENT-ID': client!,
        'PLAID-SECRET': secret!
      },
      body: JSON.stringify(input),
      redirect: 'error',
      signal: AbortSignal.timeout(13000)
    });
    if (!response.ok) bad('The bank login provider could not complete this request.');
    return response.json() as Promise<T>;
  }
  async link(c: BankContext) {
    const r = await this.plaid<{ link_token: string }>('/link/token/create', {
      client_name: 'Fieldwork',
      user: { client_user_id: c.tenant + '/' + c.client + '/' + c.setup },
      products: ['auth'],
      auth: { automated_microdeposits_enabled: false, instant_microdeposits_enabled: false },
      country_codes: ['US'],
      language: 'en',
      account_filters: { depository: { account_subtypes: ['checking', 'savings'] } },
      ...(process.env.FSM_PLAID_REDIRECT_URI ? { redirect_uri: process.env.FSM_PLAID_REDIRECT_URI } : {})
    });
    if (!r.link_token?.startsWith('link-')) bad('Invalid bank login session.');
    return r.link_token;
  }
  async fromPlaid(
    c: BankContext,
    link: string,
    publicToken: string,
    accountId: string,
    holder: string,
    holderType: BankDetails['holderType']
  ) {
    if (
      !publicToken.startsWith('public-') ||
      publicToken.length > 300 ||
      !accountId ||
      accountId.length > 160
    )
      bad('Bank login result unavailable.');
    // A public token from another user or Link session is never exchanged under this customer's mandate.
    const state = await this.plaid<{
      link_token: string;
      link_sessions?: {
        results?: { item_add_results?: { public_token: string; accounts: { id: string }[] }[] };
        on_success?: { public_token: string; metadata: { accounts: { id: string }[] } };
      }[];
    }>('/link/token/get', { link_token: link });
    if (state.link_token !== link) bad('Bank login session does not match.');
    if (
      !state.link_sessions?.some(
        (s) =>
          s.results?.item_add_results?.some(
            (i) => i.public_token === publicToken && i.accounts?.some((a) => a.id === accountId)
          ) ||
          (s.on_success?.public_token === publicToken &&
            s.on_success.metadata?.accounts?.some((a) => a.id === accountId))
      )
    )
      bad('The bank has not confirmed this Link session yet.');
    const x = await this.plaid<{ access_token: string }>('/item/public_token/exchange', {
      public_token: publicToken
    });
    if (!x.access_token?.startsWith('access-')) bad('Bank login could not be verified.');
    try {
      const auth = await this.plaid<{
        accounts: { account_id: string; type: string; subtype: string }[];
        numbers: { ach: { account_id: string; routing: string; account: string }[] };
      }>('/auth/get', { access_token: x.access_token, options: { account_ids: [accountId] } });
      const a = auth.accounts.find((a) => a.account_id === accountId && a.type === 'depository'),
        n = auth.numbers.ach.find((a) => a.account_id === accountId);
      if (!n || !a || !['checking', 'savings'].includes(a.subtype))
        return bad('Choose an eligible US checking or savings account.');
      return validBank({
        routing: n.routing,
        account: n.account,
        kind: a.subtype as BankDetails['kind'],
        holder,
        holderType
      });
    } finally {
      await this.plaid('/item/remove', { access_token: x.access_token });
    }
  }
  private async call(c: BankContext, path: string, body: URLSearchParams | undefined, key?: string) {
    const response = await this.stripe(c.merchant, body ? 'POST' : 'GET', path, body, key);
    if (!response.ok)
      bad('The processor could not verify these bank details. Check the details and try again.');
    const i = (await response.json()) as SetupIntent;
    if (
      !/^seti_[A-Za-z0-9]+$/.test(i.id) ||
      i.customer !== c.customer ||
      i.metadata?.fsm_setup !== c.setup ||
      i.metadata.fsm_client !== c.client ||
      i.metadata.fsm_tenant !== c.tenant
    )
      bad('Bank setup identity could not be verified.');
    const pm = i.payment_method;
    if (i.status === 'canceled' || i.status === 'requires_payment_method')
      return { state: 'failed' as const, ref: i.id, lastFour: '', method: '', mandate: null };
    if (
      !pm ||
      typeof pm !== 'object' ||
      pm.type !== 'us_bank_account' ||
      !/^pm_[A-Za-z0-9]+$/.test(pm.id) ||
      !/^\d{4}$/.test(pm.us_bank_account?.last4 ?? '') ||
      pm.us_bank_account?.status_details?.blocked ||
      (pm.customer && pm.customer !== c.customer)
    )
      bad('Bank account identity could not be verified.');
    const verified =
      i.status === 'succeeded' &&
      pm.customer === c.customer &&
      typeof i.mandate === 'string' &&
      /^mandate_[A-Za-z0-9]+$/.test(i.mandate);
    if (
      !verified &&
      !(i.status === 'requires_action' && i.next_action?.type === 'verify_with_microdeposits') &&
      i.status !== 'processing'
    )
      bad('The bank requires another verification step.');
    return {
      state: verified ? ('verified' as const) : ('pending' as const),
      ref: i.id,
      method: pm.id,
      lastFour: pm.us_bank_account!.last4,
      mandate: verified ? i.mandate : null
    };
  }
  async create(c: BankContext, _entry: BankEntry, details: BankDetails, a: DebitAcceptance) {
    validBank(details);
    const body = new URLSearchParams({
      customer: c.customer,
      usage: 'off_session',
      confirm: 'true',
      'payment_method_types[]': 'us_bank_account',
      'payment_method_data[type]': 'us_bank_account',
      'payment_method_data[us_bank_account][routing_number]': details.routing,
      'payment_method_data[us_bank_account][account_number]': details.account,
      'payment_method_data[us_bank_account][account_type]': details.kind,
      'payment_method_data[us_bank_account][account_holder_type]': details.holderType,
      'payment_method_data[billing_details][name]': details.holder.trim(),
      'payment_method_options[us_bank_account][verification_method]': 'microdeposits',
      'mandate_data[customer_acceptance][type]': 'online',
      'mandate_data[customer_acceptance][online][ip_address]': a.ip,
      'mandate_data[customer_acceptance][online][user_agent]': a.userAgent,
      'metadata[fsm_tenant]': c.tenant,
      'metadata[fsm_client]': c.client,
      'metadata[fsm_setup]': c.setup,
      'expand[]': 'payment_method'
    });
    return this.call(c, 'setup_intents', body, 'bank_setup/' + c.setup);
  }
  async read(c: BankContext, ref: string) {
    if (!/^seti_[A-Za-z0-9]+$/.test(ref)) return bad('Invalid bank setup.');
    const v = await this.call(c, 'setup_intents/' + ref + '?expand%5B%5D=payment_method', undefined);
    if (v.ref !== ref) return bad('The processor returned a different bank setup.');
    return v;
  }
  async verify(c: BankContext, ref: string, amounts: [number, number] | string) {
    if (
      !/^seti_[A-Za-z0-9]+$/.test(ref) ||
      (typeof amounts === 'string' ? !/^SM[A-Z0-9]{4}$/.test(amounts) : !validAmounts(amounts))
    )
      return bad('Enter the two microdeposit amounts in cents.');
    const body =
      typeof amounts === 'string'
        ? new URLSearchParams({ descriptor_code: amounts, 'expand[]': 'payment_method' })
        : new URLSearchParams([
            ['amounts[]', String(amounts[0])],
            ['amounts[]', String(amounts[1])],
            ['expand[]', 'payment_method']
          ]);
    const v = await this.call(
      c,
      'setup_intents/' + ref + '/verify_microdeposits',
      body,
      'bank_verify/' + c.setup + '/' + (typeof amounts === 'string' ? amounts : amounts.join('-'))
    );
    if (v.ref !== ref) return bad('The processor returned a different bank setup.');
    return v;
  }
}
export class LocalCustomerBank implements CustomerBankRail {
  readonly mode = 'simulator';
  private db: PoolClient;
  constructor(db: PoolClient) {
    this.db = db;
  }
  async link(c: BankContext) {
    return 'link-local-' + c.setup;
  }
  async present(c: BankContext, choice: 'checking' | 'savings' | 'cancel') {
    if (choice === 'cancel') return { publicToken: null, accountId: null };
    const publicToken = 'public-local-' + randomBytes(24).toString('hex'),
      accountId = choice + '-' + c.setup;
    await this.db.query(
      'INSERT INTO bank_link_simulations(tenant_id,setup_id,account_ref,public_token_hash) VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,setup_id) DO UPDATE SET account_ref=EXCLUDED.account_ref,public_token_hash=EXCLUDED.public_token_hash',
      [c.tenant, c.setup, accountId, createHash('sha256').update(publicToken).digest()]
    );
    return { publicToken, accountId };
  }
  async fromPlaid(
    c: BankContext,
    link: string,
    pub: string,
    id: string,
    holder: string,
    holderType: BankDetails['holderType']
  ) {
    if (link !== 'link-local-' + c.setup || !['checking-' + c.setup, 'savings-' + c.setup].includes(id))
      return bad('Local bank login mismatch.');
    const row = await this.db.query(
      'UPDATE bank_link_simulations SET public_token_hash=NULL WHERE tenant_id=$1 AND setup_id=$2 AND public_token_hash=$3 AND account_ref=$4',
      [c.tenant, c.setup, createHash('sha256').update(pub).digest(), id]
    );
    if (!row.rowCount) return bad('Local bank authorization expired or already consumed.');
    return {
      account: id.startsWith('checking') ? '000123456789' : '000987654321',
      routing: '110000000',
      holder,
      holderType,
      kind: id.startsWith('checking') ? ('checking' as const) : ('savings' as const)
    };
  }
  async create(c: BankContext, _entry: BankEntry, d: BankDetails) {
    validBank(d);
    const k = c.setup.replaceAll('-', '');
    await this.db.query(
      'INSERT INTO bank_link_simulations(tenant_id,setup_id,last_four,provider_method,mandate,verified) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,setup_id) DO UPDATE SET last_four=EXCLUDED.last_four,provider_method=EXCLUDED.provider_method,mandate=EXCLUDED.mandate,verified=EXCLUDED.verified',
      [c.tenant, c.setup, d.account.slice(-4), 'pm_simbank' + k, 'mandate_sim' + k, false]
    );
    return this.read(c, 'seti_sim' + k);
  }
  async read(c: BankContext, ref: string): Promise<BankVerification> {
    if (ref !== 'seti_sim' + c.setup.replaceAll('-', '')) return bad('Local bank setup mismatch.');
    const r = (
      await this.db.query('SELECT * FROM bank_link_simulations WHERE tenant_id=$1 AND setup_id=$2', [
        c.tenant,
        c.setup
      ])
    ).rows[0];
    if (!r?.provider_method) return bad('No bank details to verify.');
    return {
      state: r.attempts >= 3 ? 'failed' : r.verified ? 'verified' : 'pending',
      ref,
      method: r.provider_method,
      lastFour: r.last_four,
      mandate: r.verified ? r.mandate : null
    };
  }
  async verify(c: BankContext, ref: string, a: [number, number] | string) {
    if (typeof a === 'string' ? !/^SM[A-Z0-9]{4}$/.test(a) : !validAmounts(a))
      return bad('Enter two microdeposit amounts.');
    await this.db.query(
      'UPDATE bank_link_simulations SET verified=$3,attempts=attempts+1 WHERE tenant_id=$1 AND setup_id=$2 AND NOT verified AND attempts<3',
      [c.tenant, c.setup, typeof a === 'string' ? a === 'SM11AA' : [...a].sort().join(',') === '32,45']
    );
    return this.read(c, ref);
  }
}
export function customerBankRail(db: PoolClient, g: Merchant): CustomerBankRail {
  if (g.country !== 'US' || !['stripe', 'stripe_connect'].includes(g.provider))
    return bad('An active US bank processor is required.');
  const mode = g.credentialRef.startsWith('simulator:') ? 'simulator' : 'production';
  if (mode === 'production') return new StripePlaidBankRail();
  if (mode === 'simulator' && process.env.NODE_ENV !== 'production') return new LocalCustomerBank(db);
  return bad('Select a configured bank processor.');
}
