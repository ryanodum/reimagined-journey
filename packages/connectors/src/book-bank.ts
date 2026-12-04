import type { PoolClient } from 'pg';
export interface BankAccount {
  external: string;
  name: string;
  type: 'depository' | 'credit';
  currency: string;
  balanceMinor: string;
}
export interface BankChange {
  ref: string;
  account: string;
  date: string;
  memo: string;
  amountMinor: string;
  currency?: string | null;
  category: string;
  pending: boolean;
}
export interface BankPage {
  added: BankChange[];
  modified: BankChange[];
  removed: string[];
  cursor: string;
  more: boolean;
}
export interface ReadOnlyBank {
  link(reference: string): Promise<string>;
  exchange(link: string, publicToken: string, session: string): Promise<{ external: string; access: string }>;
  accounts(access: string): Promise<BankAccount[]>;
  sync(access: string, cursor: string): Promise<BankPage>;
  disconnect(access: string): Promise<void>;
}
export class BankError extends Error {}
function minor(value: unknown) {
  const m = /^(-?)(\d{1,15})(?:\.(\d{1,2}))?$/.exec(String(value));
  if (!m) throw new BankError('The bank returned an unsupported amount.');
  return (BigInt(m[2]) * 100n + BigInt((m[3] ?? '').padEnd(2, '0'))) * (m[1] ? -1n : 1n);
}
type RawAccount = {
  account_id: string;
  name: string;
  type: string;
  balances: { current: number | null; iso_currency_code: string };
};
type RawChange = {
  transaction_id: string;
  account_id: string;
  date: string;
  name: string;
  amount: number;
  iso_currency_code?: string | null;
  pending: boolean;
  personal_finance_category?: { primary: string };
};
function normalized(x: RawChange): BankChange {
  if (!x.transaction_id || !x.account_id || !/^\d{4}-\d\d-\d\d$/.test(x.date))
    throw new BankError('The bank returned an incomplete transaction.');
  return {
    ref: x.transaction_id,
    account: x.account_id,
    date: x.date,
    memo: x.name,
    amountMinor: (-minor(x.amount)).toString(),
    pending: x.pending,
    currency: x.iso_currency_code ?? null,
    category: x.personal_finance_category?.primary ?? '',
  };
}
export class PlaidReadOnlyBank implements ReadOnlyBank {
  async call<T>(path: string, input: object): Promise<T> {
    const hostname = process.env.FSM_PLAID_ENV === 'sandbox' ? 'sandbox.plaid.com' : 'production.plaid.com';
    if (!process.env.PLAID_CLIENT_ID || !process.env.PLAID_SECRET)
      throw new BankError('Plaid read-only bank credentials are unavailable.');
    const r = await fetch('https://' + hostname + path, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(16000),
      headers: {
        'content-type': 'application/json',
        'Plaid-Version': '2020-09-14',
        'PLAID-CLIENT-ID': process.env.PLAID_CLIENT_ID,
        'PLAID-SECRET': process.env.PLAID_SECRET,
      },
      body: JSON.stringify(input),
    });
    if (!r.ok) throw new BankError('Plaid bank request failed with status ' + r.status + '.');
    return (await r.json()) as T;
  }
  async link(reference: string) {
    return (
      await this.call<{ link_token: string }>('/link/token/create', {
        user: { client_user_id: reference },
        client_name: 'Fieldwork Bookkeeping',
        products: ['transactions'],
        country_codes: ['US'],
        language: 'en',
        transactions: { days_requested: 730 },
        ...(process.env.FSM_PLAID_REDIRECT_URI ? { redirect_uri: process.env.FSM_PLAID_REDIRECT_URI } : {}),
      })
    ).link_token;
  }
  async exchange(link: string, publicToken: string, session: string) {
    const details = await this.call<{
      link_sessions?: {
        link_session_id: string;
        results?: { item_add_results?: { public_token: string }[] };
      }[];
    }>('/link/token/get', { link_token: link });
    if (
      !session ||
      !details.link_sessions?.some(
        (x) =>
          x.link_session_id === session &&
          x.results?.item_add_results?.some((a) => a.public_token === publicToken)
      )
    )
      throw new BankError('The completed Link session does not match this engagement.');
    const res = await this.call<{ item_id: string; access_token: string }>('/item/public_token/exchange', {
      public_token: publicToken,
    });
    return { external: res.item_id, access: res.access_token };
  }
  async accounts(access: string) {
    const r = await this.call<{ accounts: RawAccount[] }>('/accounts/get', { access_token: access });
    return r.accounts
      .filter(
        (x) =>
          ['depository', 'credit'].includes(x.type) &&
          x.balances.current !== null &&
          x.balances.iso_currency_code === 'USD'
      )
      .map((x) => ({
        external: x.account_id,
        name: x.name,
        type: x.type as 'depository' | 'credit',
        currency: x.balances.iso_currency_code,
        balanceMinor: (minor(x.balances.current) * (x.type === 'credit' ? -1n : 1n)).toString(),
      }));
  }
  async sync(access: string, cursor: string) {
    const r = await this.call<{
      added: RawChange[];
      modified: RawChange[];
      removed: { transaction_id: string }[];
      next_cursor: string;
      has_more: boolean;
    }>('/transactions/sync', {
      access_token: access,
      cursor,
      count: 500,
      options: { include_personal_finance_category: true },
    });
    return {
      added: r.added.map(normalized),
      modified: r.modified.map(normalized),
      removed: r.removed.map((x) => x.transaction_id),
      cursor: r.next_cursor,
      more: r.has_more,
    };
  }
  async disconnect(access: string) {
    await this.call('/item/remove', { access_token: access });
  }
}
export class LocalReadOnlyBank implements ReadOnlyBank {
  db: PoolClient;
  tenant: string;
  item: string;
  constructor(db: PoolClient, tenant: string, item: string) {
    this.db = db;
    this.tenant = tenant;
    this.item = item;
  }
  async link(reference: string) {
    return 'local-link-' + reference;
  }
  async exchange(link: string, token: string, session: string) {
    if (token !== 'local-consent-' + link || session !== link)
      throw new BankError('Confirm the local bank consent screen first.');
    return { external: link, access: 'read-only-' + link };
  }
  async accounts(access: string) {
    const prefix = access.replace('read-only-', '');
    const accounts: BankAccount[] = [];
    for (const label of ['checking', 'card'] as const) {
      const external = prefix + '-' + label;
      const rows = await this.db.query<{ sum: string }>(
        `SELECT COALESCE(sum((b.payload->>'amountMinor')::numeric),0)::text sum FROM
    (SELECT DISTINCT ON(payload->>'ref') payload,kind FROM book_sim_changes WHERE tenant_id=$1 AND bank_item_id=$2 AND payload->>'account'=$3 AND kind<>'error' ORDER BY payload->>'ref',id DESC) b
    WHERE b.kind<>'removed' AND coalesce((b.payload->>'pending')::boolean,false)=false`,
        [this.tenant, this.item, external]
      );
      accounts.push({
        external,
        name: label === 'checking' ? 'Local business checking' : 'Local business card',
        type: label === 'checking' ? ('depository' as const) : ('credit' as const),
        currency: 'USD',
        balanceMinor: rows.rows[0].sum,
      });
    }
    return accounts;
  }
  async sync(_access: string, cursor: string) {
    if (cursor && !/^\d+$/.test(cursor)) throw new BankError('Invalid local feed cursor.');
    const rows = (
      await this.db.query(
        'SELECT id::text,kind,payload FROM book_sim_changes WHERE tenant_id=$1 AND bank_item_id=$2 AND id>$3 ORDER BY id LIMIT 26',
        [this.tenant, this.item, cursor || '0']
      )
    ).rows;
    const changes = rows.slice(0, 25);
    if (changes.some((x) => x.kind === 'error'))
      throw new BankError('The simulated financial institution is temporarily unavailable.');
    // A reference can be removed and reinstated between polls. Return its final
    // event on this page so grouping by kind preserves the institution's final state.
    const latest = [...new Map(changes.map((x) => [x.payload.account + '/' + x.payload.ref, x])).values()];
    return {
      added: latest.filter((x) => x.kind === 'added').map((x) => x.payload),
      modified: latest.filter((x) => x.kind === 'modified').map((x) => x.payload),
      removed: latest.filter((x) => x.kind === 'removed').map((x) => x.payload.ref),
      cursor: changes.at(-1)?.id ?? cursor,
      more: rows.length > 25,
    };
  }
  async disconnect(_access: string) {
    return;
  }
}
export function readBank(mode: string, db: PoolClient, t: string, item: string): ReadOnlyBank {
  if (mode === 'production') return new PlaidReadOnlyBank();
  if (mode === 'simulator' && process.env.NODE_ENV !== 'production') return new LocalReadOnlyBank(db, t, item);
  throw new BankError('An eligible read-only bank mode is required.');
}
