import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
export type Provider = 'qbo' | 'xero';
export interface BookConnection {
  id: string;
  tenant: string;
  provider: Provider;
  account: string;
  access: string;
}
export interface Tokens {
  access: string;
  refresh: string;
  expiresIn: number;
  account: string;
}
export type ObjectKind =
  | 'customer'
  | 'item'
  | 'invoice'
  | 'payment'
  | 'refund'
  | 'fee'
  | 'payout'
  | 'tip'
  | 'deposit_application'
  | 'deposit'
  | 'repayment';
export type RemoteAccounts = {
  revenue: string;
  serviceItem: string;
  receivable: string;
  clearing: string;
  bank: string;
  fees: string;
  tips: string;
  deposit: string;
  taxCode: string;
  loan: string;
};
export interface BookLine {
  description: string;
  quantity: string;
  unitMinor: string;
  amountMinor: string;
  taxable: boolean;
}
export interface RemotePosting {
  account: keyof RemoteAccounts;
  amountMinor: string;
}
export interface BookObject {
  kind: ObjectKind;
  id: string;
  title: string;
  currency: string;
  day: string;
  customer?: string;
  invoice?: string;
  priceMinor?: string;
  principalMinor?: string;
  tipMinor?: string;
  totalMinor?: string;
  taxMinor?: string;
  discountMinor?: string;
  lines?: BookLine[];
  postings?: RemotePosting[];
  dueDay?: string;
  email?: string;
  catalogType?: string;
  lifecycle?: 'void';
}
export interface RemoteAck {
  id: string;
  version: string;
}
export interface DirectoryEntry {
  id: string;
  version: string;
  name: string;
  priceMinor: string;
  email?: string;
  kind: 'customer' | 'item';
}
export class BookError extends Error {
  readonly code: 'validation' | 'authentication' | 'temporary' | 'manual';
  constructor(code: BookError['code'], message: string) {
    super(message);
    this.code = code;
  }
}
export interface BookRail {
  directory(db: PoolClient, c: BookConnection, kind: 'customer' | 'item'): Promise<DirectoryEntry[]>;
  send(
    db: PoolClient,
    c: BookConnection,
    doc: BookObject,
    accounts: RemoteAccounts,
    key: string,
    mapped?: RemoteAck,
  ): Promise<RemoteAck>;
}
const supportedCurrency = /^[A-Z]{3}$/;
function places(currency: string) {
  if (!supportedCurrency.test(currency)) throw new BookError('validation', 'Invalid currency.');
  return (
    new Intl.NumberFormat('en-US', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ??
    2
  );
}
function amount(minor: string | undefined, currency: string) {
  if (!minor || !/^[-+]?\d+(?:\.0+)?$/.test(minor))
    throw new BookError('validation', 'Accounting amount is missing or fractional in minor units.');
  const n = Number(minor);
  if (!Number.isSafeInteger(n))
    throw new BookError('manual', 'Amount exceeds the external system precision.');
  return n / 10 ** places(currency);
}
function invoiceUnit(line: BookLine, currency: string) {
  const quantity = Number(line.quantity),
    net = amount(line.amountMinor, currency),
    scale = 10 ** places(currency);
  if (!Number.isFinite(quantity) || quantity <= 0)
    throw new BookError('validation', 'Invalid invoice quantity.');
  const unit = Number((net / quantity).toFixed(4));
  if (Math.round(quantity * unit * scale) !== Number(line.amountMinor))
    throw new BookError(
      'manual',
      'The accounting provider cannot represent the discounted unit amount with this quantity.',
    );
  return unit;
}
const version = (ack?: RemoteAck) => (ack ? { Id: ack.id, SyncToken: ack.version } : {});
const contact = (v: string | undefined) => ({ value: v });
function account(ref: string, key: keyof RemoteAccounts) {
  if (!ref) throw new BookError('validation', 'Configure the ' + key + ' account mapping.');
  return ref;
}
export function qboRequest(
  d: BookObject,
  a: RemoteAccounts,
  m?: RemoteAck,
): { path: string; body: Record<string, unknown> } {
  const base = { ...version(m) },
    currency = { value: d.currency },
    price = (v: string | undefined) => amount(v, d.currency);
  if (d.kind === 'customer')
    return {
      path: 'customer',
      body: { ...base, DisplayName: d.title, ...(d.email ? { PrimaryEmailAddr: { Address: d.email } } : {}) },
    };
  if (d.kind === 'item')
    return {
      path: 'item',
      body: {
        ...base,
        Name: d.title,
        Type: d.catalogType === 'material' ? 'NonInventory' : 'Service',
        UnitPrice: price(d.priceMinor),
        IncomeAccountRef: contact(account(a.revenue, 'revenue')),
      },
    };
  if (d.kind === 'invoice' && d.lifecycle==='void') {
    if (!m) throw new BookError('manual','Voiding requires the existing QuickBooks invoice ID.');
    return {path:'invoice',body:{...version(m)}};
  }
  if (d.kind === 'invoice') {
    if (!d.customer) throw new BookError('validation', 'Map the invoice customer.');
    const lines: Record<string, unknown>[] = (d.lines ?? []).map((l) => ({
      Description: l.description,
      Amount: price(l.amountMinor),
      DetailType: 'SalesItemLineDetail',
      SalesItemLineDetail: {
        ItemRef: contact(account(a.serviceItem, 'serviceItem')),
        Qty: Number(l.quantity),
        UnitPrice: invoiceUnit(l, d.currency),
        TaxCodeRef: contact(l.taxable ? 'TAX' : 'NON'),
      },
    }));
    // Each posted line already includes its local and allocated order discounts.
    return {
      path: 'invoice',
      body: {
        ...base,
        CustomerRef: contact(d.customer),
        DocNumber: d.title,
        TxnDate: d.day,
        DueDate: d.dueDay,
        CurrencyRef: currency,
        Line: lines,
        ...(BigInt(d.taxMinor ?? '0') > 0n
          ? {
              TxnTaxDetail: {
                TxnTaxCodeRef: contact(account(a.taxCode, 'taxCode')),
                TotalTax: price(d.taxMinor),
              },
            }
          : {}),
      },
    };
  }
  if (d.kind === 'payment' && d.invoice) {
    return {
      path: 'payment',
      body: {
        ...base,
        CustomerRef: contact(d.customer),
        TxnDate: d.day,
        CurrencyRef: currency,
        TotalAmt: price(d.principalMinor),
        DepositToAccountRef: contact(account(a.clearing, 'clearing')),
        Line: [{ Amount: price(d.principalMinor), LinkedTxn: [{ TxnId: d.invoice, TxnType: 'Invoice' }] }],
      },
    };
  }
  const lines = (d.postings ?? []).map((p) => ({
    DetailType: 'JournalEntryLineDetail',
    Amount: Math.abs(price(p.amountMinor)),
    Description: d.title,
    JournalEntryLineDetail: {
      PostingType: BigInt(p.amountMinor) > 0n ? 'Debit' : 'Credit',
      AccountRef: contact(account(a[p.account], p.account)),
      ...(p.account === 'receivable' && d.customer
        ? { Entity: { Type: 'Customer', EntityRef: contact(d.customer) } }
        : {}),
    },
  }));
  if (!lines.length) throw new BookError('validation', 'Missing balanced external posting.');
  return {
    path: 'journalentry',
    body: { ...base, TxnDate: d.day, CurrencyRef: currency, DocNumber: d.title.slice(0, 21), Line: lines },
  };
}
export function xeroRequest(
  d: BookObject,
  a: RemoteAccounts,
  m?: RemoteAck,
): { path: string; key: string; idField: string; body: Record<string, unknown> } {
  const price = (v: string | undefined) => amount(v, d.currency);
  if (d.kind === 'customer')
    return {
      path: 'Contacts',
      key: 'Contacts',
      idField: 'ContactID',
      body: {
        ...(m ? { ContactID: m.id } : {}),
        Name: d.title,
        ...(d.email ? { EmailAddress: d.email } : {}),
      },
    };
  if (d.kind === 'item')
    return {
      path: 'Items',
      key: 'Items',
      idField: 'ItemID',
      body: {
        ...(m ? { ItemID: m.id } : {}),
        Code: 'FW-' + d.id.replaceAll('-', '').slice(0, 22),
        Name: d.title,
        SalesDetails: { UnitPrice: price(d.priceMinor), AccountCode: account(a.revenue, 'revenue') },
      },
    };
  if (d.kind === 'invoice' && d.lifecycle==='void') {
    if (!m) throw new BookError('manual','Voiding requires the existing Xero invoice ID.');
    return {path:'Invoices/'+encodeURIComponent(m.id),key:'Invoices',idField:'InvoiceID',body:{InvoiceID:m.id,Status:'VOIDED'}};
  }
  if (d.kind === 'invoice' || d.kind === 'refund') {
    if (!d.customer) throw new BookError('validation', 'Map the Xero contact.');
    const refund = d.kind === 'refund',
      lines = refund
        ? [
            {
              Description: d.title,
              Quantity: 1,
              UnitAmount: price(d.principalMinor),
              AccountCode: account(a.revenue, 'revenue'),
              TaxType: 'NONE',
            },
          ]
        : (d.lines ?? []).map((l) => {
            if (BigInt(l.amountMinor) < 0n)
              throw new BookError('manual', 'Xero needs manual reconciliation for negative invoice lines.');
            return {
              Description: l.description,
              Quantity: Number(l.quantity),
              UnitAmount: invoiceUnit(l, d.currency),
              LineAmount: price(l.amountMinor),
              AccountCode: account(a.revenue, 'revenue'),
              TaxType: l.taxable && BigInt(d.taxMinor ?? '0') ? account(a.taxCode, 'taxCode') : 'NONE',
            };
          });

    return {
      path: refund ? 'CreditNotes' : 'Invoices',
      key: refund ? 'CreditNotes' : 'Invoices',
      idField: refund ? 'CreditNoteID' : 'InvoiceID',
      body: {
        ...(m ? { [refund ? 'CreditNoteID' : 'InvoiceID']: m.id } : {}),
        Type: refund ? 'ACCRECCREDIT' : 'ACCREC',
        Status: 'AUTHORISED',
        Date: d.day,
        ...(refund ? { Reference: d.title } : { InvoiceNumber: d.title, DueDate: d.dueDay }),
        CurrencyCode: d.currency,
        Contact: { ContactID: d.customer },
        LineAmountTypes: 'Exclusive',
        LineItems: lines,
      },
    };
  }
  if (d.kind === 'payment' && d.invoice)
    return {
      path: 'Payments',
      key: 'Payments',
      idField: 'PaymentID',
      body: {
        Invoice: { InvoiceID: d.invoice },
        Account: { Code: account(a.clearing, 'clearing') },
        Date: d.day,
        Amount: price(d.principalMinor),
        Reference: d.title,
      },
    };
  throw new BookError('manual', 'Reconcile this ' + d.kind + ' in Xero separately.');
}
type Json = Record<string, any>;
async function jsonFetch(url: URL, init: RequestInit, expectArray = false): Promise<Json> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(10000) });
  } catch {
    throw new BookError('temporary', 'Accounting provider unavailable.');
  }
  if (!res.ok)
    throw new BookError(
      res.status === 401 || res.status === 403
        ? 'authentication'
        : res.status === 429 || res.status >= 500
          ? 'temporary'
          : 'validation',
      'Accounting provider returned HTTP ' + res.status + '.',
    );
  let body: Json;
  try {
    body = await res.json();
  } catch {
    throw new BookError('temporary', 'Accounting provider returned an unreadable response.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) !== expectArray ||
      (body.Elements != null && !Array.isArray(body.Elements)))
    throw new BookError('temporary', 'Accounting provider returned an unexpected response.');
  if (body.Fault || body.HasErrors || body.Elements?.some((e: Json) => e?.HasValidationErrors))
    throw new BookError('validation', 'The accounting provider rejected the object.');
  return body;
}
/** A refund spans two Xero writes. Xero forgets Idempotency-Key after six minutes,
 * so recover the documents by their durable business identifiers before another PUT. */
async function sendXeroRefund(
  d: BookObject,
  a: RemoteAccounts,
  key: string,
  head: Record<string, string>,
  credit: Json,
  mapped?: RemoteAck,
): Promise<RemoteAck> {
  const base = 'https://api.xero.com/api.xro/2.0/';
  const reference = 'FW-R-' + d.id;
  const principal = amount(d.principalMinor, d.currency);
  const clearing = account(a.clearing, 'clearing');
  async function search(resource: 'CreditNotes' | 'Payments', where: string): Promise<Json[]> {
    const url = new URL(resource, base);
    url.searchParams.set('where', where);
    url.searchParams.set('page', '1');
    url.searchParams.set('pageSize', '2');
    const response = await jsonFetch(url, { method: 'GET', headers: head });
    const rows = response[resource];
    if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row)) ||
        (response.pagination?.itemCount != null && Number(response.pagination.itemCount) > rows.length))
      throw new BookError('manual', 'Incomplete or ambiguous Xero refund lookup. Review the provider records.');
    return rows;
  }
  // Reference also locates earlier releases' unnumbered credit notes. A legacy or
  // conflicting candidate requires an accountant's review before money is touched.
  const notes = await search('CreditNotes', 'CreditNoteNumber==' + JSON.stringify(reference));
  if (!notes.length && (await search('CreditNotes', 'Reference==' + JSON.stringify(d.title))).length)
    throw new BookError(
      'manual',
      'Review the pre-existing Xero refund reference before creating a credit note.',
    );
  let note: Json | undefined = notes[0];
  if (
    notes.length > 1 ||
    (note &&
      (!note.CreditNoteID ||
        note.CreditNoteNumber !== reference ||
        note.CurrencyCode !== d.currency ||
        note.Contact?.ContactID !== d.customer ||
        note.Total !== principal ||
        note.Type !== 'ACCRECCREDIT' ||
        !['AUTHORISED', 'PAID'].includes(note.Status))) ||
    (mapped && mapped.id !== note?.CreditNoteID)
  )
    throw new BookError(
      'manual',
      'Review the existing Xero credit note against this refund before reconciling.',
    );
  if (!note) {
    const result = await jsonFetch(new URL('CreditNotes', base), {
      method: 'PUT',
      headers: head,
      body: JSON.stringify({ CreditNotes: [{ ...credit, CreditNoteNumber: reference }] }),
    });
    note = result.CreditNotes?.[0];
    if (!note?.CreditNoteID || note.HasValidationErrors)
      throw new BookError('validation', 'Xero rejected the refund credit note.');
  } else {
    const matches = await search('Payments', 'Reference==' + JSON.stringify(reference));
    const settled = matches[0];
    if (matches.length) {
      if (
        matches.length !== 1 ||
        settled.Reference !== reference ||
        !settled.PaymentID ||
        settled.CreditNote?.CreditNoteID !== note.CreditNoteID ||
        settled.PaymentType !== 'ARCREDITPAYMENT' ||
        settled.Status !== 'AUTHORISED' ||
        settled.Amount !== principal ||
        settled.Account?.Code !== clearing ||
        note.RemainingCredit !== 0
      )
        throw new BookError('manual', 'Review the Xero refund payment, account and remaining credit.');
      return { id: note.CreditNoteID, version: String(note.UpdatedDateUTC ?? key) };
    }
    if (note.Status !== 'AUTHORISED' || note.RemainingCredit !== principal)
      throw new BookError(
        'manual',
        'The Xero credit note has a different remaining balance. Reconcile its existing payments.',
      );
  }
  const payment = await jsonFetch(new URL('Payments', base), {
    method: 'PUT',
    headers: { ...head, 'Idempotency-Key': key + '-refund' },
    body: JSON.stringify({
      Payments: [
        {
          CreditNote: { CreditNoteID: note.CreditNoteID },
          Account: { Code: clearing },
          Date: d.day,
          Amount: principal,
          Reference: reference,
        },
      ],
    }),
  });
  if (!payment.Payments?.[0]?.PaymentID || payment.Payments[0].HasValidationErrors)
    throw new BookError('validation', 'Xero did not confirm the refund payment.');
  return { id: note.CreditNoteID, version: String(note.UpdatedDateUTC ?? key) };
}

const qboBase = (account: string) => {
  if (!/^\d+$/.test(account)) throw new BookError('authentication', 'Invalid QuickBooks realm.');
  return (
    'https://' +
    (process.env.FSM_QBO_SANDBOX === 'true'
      ? 'sandbox-quickbooks.api.intuit.com'
      : 'quickbooks.api.intuit.com') +
    '/v3/company/' +
    account +
    '/'
  );
};
class LiveBooks implements BookRail {
  async directory(_db: PoolClient, c: BookConnection, kind: 'customer' | 'item') {
    if (c.provider !== 'qbo') throw new BookError('validation', 'Xero has no initial directory import.');
    const name = kind === 'customer' ? 'Customer' : 'Item',
      result: DirectoryEntry[] = [];
    for (let start = 1; ; start += 500) {
      const url = new URL(qboBase(c.account) + 'query');
      url.searchParams.set('query', 'SELECT * FROM ' + name + ' STARTPOSITION ' + start + ' MAXRESULTS 500');
      const r = await jsonFetch(url, {
        headers: { Authorization: 'Bearer ' + c.access, Accept: 'application/json' },
      });
      const rows = (r.QueryResponse?.[name] ?? []) as Json[];
      if (!Array.isArray(rows)) throw new BookError('temporary', 'Provider returned an invalid directory page.');
      for (const x of rows) {
        if (!x?.Id || !(x.Name ?? x.DisplayName))
          throw new BookError('validation', 'Provider returned an invalid directory row.');
        result.push({
          id: x.Id,
          version: String(x.SyncToken ?? '0'),
          kind,
          name: x.Name ?? x.DisplayName,
          priceMinor: String(Math.round(Number(x.UnitPrice ?? 0) * 100)),
          email: x.PrimaryEmailAddr?.Address,
        });
      }
      if (rows.length < 500) break;
    }
    return result;
  }
  async send(
    _db: PoolClient,
    c: BookConnection,
    d: BookObject,
    a: RemoteAccounts,
    key: string,
    m?: RemoteAck,
  ): Promise<RemoteAck> {
    if (c.provider === 'qbo') {
      const req = qboRequest(d, a, m),
        url = new URL(qboBase(c.account) + req.path);
      if (m) {
        const original = await jsonFetch(new URL(url.pathname + '/' + encodeURIComponent(m.id), url), {
          headers: { Authorization: 'Bearer ' + c.access, Accept: 'application/json' },
        });
        const unchanged = (original.Customer ??
          original.Item ??
          original.Invoice ??
          original.Payment ??
          original.JournalEntry) as Json;
        if (String(unchanged?.Id ?? '') !== m.id || unchanged.SyncToken == null)
          throw new BookError('validation', 'The mapped QuickBooks record is no longer available.');
        Object.assign(req.body, { SyncToken: String(unchanged.SyncToken), ...(d.lifecycle === 'void' ? {} : {sparse:true}) });
      }
      if (d.lifecycle === 'void') url.searchParams.set('operation','void');
      url.searchParams.set('requestid', key);
      url.searchParams.set('minorversion', '75');
      const res = await jsonFetch(url, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + c.access,
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(req.body),
      });
      const obj = (res.Customer ?? res.Item ?? res.Invoice ?? res.Payment ?? res.JournalEntry) as Json;
      if (!obj?.Id) throw new BookError('temporary', 'Missing QuickBooks acknowledgment.');
      if (d.lifecycle === 'void' && (String(obj.Id)!==m?.id || obj.TotalAmt == null || Number(obj.TotalAmt)!==0))
        throw new BookError('manual','QuickBooks did not confirm the mapped invoice was voided.');
      return { id: String(obj.Id), version: String(obj.SyncToken ?? '0') };
    }
    const req = xeroRequest(d, a, m),
      url = new URL('https://api.xero.com/api.xro/2.0/' + req.path);
    if (d.kind === 'invoice') url.searchParams.set('unitdp', '4');
    const head = {
      Authorization: 'Bearer ' + c.access,
      'Xero-tenant-id': c.account,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Idempotency-Key': key,
    };
    if (d.kind === 'refund') return sendXeroRefund(d, a, key, head, req.body, m);
    const res = await jsonFetch(url, {
      method: d.lifecycle==='void' ? 'POST' : 'PUT',
      headers: head,
      body: JSON.stringify({ [req.key]: [req.body] }),
    });
    const row = res[req.key]?.[0];
    if (!row?.[req.idField] || row.HasValidationErrors)
      throw new BookError('validation', 'Xero rejected the accounting object.');
    if (d.lifecycle === 'void' && (String(row.InvoiceID)!==m?.id || row.Status!=='VOIDED'))
      throw new BookError('manual','Xero did not confirm the mapped invoice was voided.');
    return { id: row[req.idField], version: String(row.UpdatedDateUTC ?? key) };
  }
}
class LocalBooks implements BookRail {
  async directory(db: PoolClient, c: BookConnection, kind: 'customer' | 'item') {
    if (c.provider !== 'qbo') throw new BookError('validation', 'Xero has no initial directory import.');
    return (
      await db.query(
        'SELECT external_ref AS id,remote_version::text AS version,data FROM accounting_sim_objects WHERE tenant_id=$1 AND connection_id=$2 AND entity=$3 ORDER BY external_ref',
        [c.tenant, c.id, kind],
      )
    ).rows.map((r) => ({
      id: r.id,
      version: r.version,
      kind,
      name: String(r.data.title),
      priceMinor: String(r.data.priceMinor ?? '0'),
      email: r.data.email as string | undefined,
    }));
  }
  async send(
    db: PoolClient,
    c: BookConnection,
    d: BookObject,
    a: RemoteAccounts,
    key: string,
    m?: RemoteAck,
  ) {
    const receipts = (
      await db.query<{ reply: RemoteAck }>(
        'SELECT reply FROM accounting_sim_receipts WHERE tenant_id=$1 AND connection_id=$2 AND command_ref=$3',
        [c.tenant, c.id, key],
      )
    ).rows[0];
    if (receipts) return receipts.reply;
    const rendered = c.provider === 'qbo' ? qboRequest(d, a, m) : xeroRequest(d, a, m);
    const id =
      m?.id ??
      (c.provider === 'xero'
        ? randomUUID()
        : 'fw' +
          createHash('sha256')
            .update(c.id + '/' + d.kind + '/' + d.id)
            .digest('hex')
            .slice(0, 16));
    const failed = (
      await db.query(
        'SELECT fail_next FROM accounting_sim_objects WHERE tenant_id=$1 AND connection_id=$2 AND entity=$3 AND external_ref=$4',
        [c.tenant, c.id, d.kind, id],
      )
    ).rows[0]?.fail_next;
    if (failed) throw new BookError('validation', String(failed));
    const row = (
      await db.query(
        `INSERT INTO accounting_sim_objects(tenant_id,connection_id,entity,external_ref,data) VALUES($1,$2,$3,$4,$5)
   ON CONFLICT(tenant_id,connection_id,entity,external_ref) DO UPDATE SET data=excluded.data,remote_version=accounting_sim_objects.remote_version+1 RETURNING remote_version`,
        [c.tenant, c.id, d.kind, id, { ...d, wire: rendered }],
      )
    ).rows[0];
    const reply = { id, version: String(row.remote_version) };
    await db.query(
      'INSERT INTO accounting_sim_receipts(tenant_id,connection_id,command_ref,reply) VALUES($1,$2,$3,$4)',
      [c.tenant, c.id, key, reply],
    );
    return reply;
  }
}
export function bookRail(sim: boolean): BookRail {
  if (sim && process.env.NODE_ENV === 'production')
    throw new BookError('authentication', 'Simulator disabled.');
  return sim ? new LocalBooks() : new LiveBooks();
}
const vendors = {
  qbo: {
    authorize: 'https://appcenter.intuit.com/connect/oauth2',
    token: 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer',
    scope: 'com.intuit.quickbooks.accounting',
    key: 'QBO',
  },
  xero: {
    authorize: 'https://login.xero.com/identity/connect/authorize',
    token: 'https://identity.xero.com/connect/token',
    scope: 'offline_access accounting.transactions accounting.contacts accounting.settings',
    key: 'XERO',
  },
};
export function consentUrl(p: Provider, state: string) {
  const v = vendors[p],
    client = process.env['FSM_' + v.key + '_CLIENT_ID'],
    redirect = process.env.FSM_ACCOUNTING_REDIRECT_URI;
  if (!client || !redirect || new URL(redirect).protocol !== 'https:')
    throw new BookError('authentication', 'Configure accounting OAuth client and HTTPS redirect URI.');
  const url = new URL(v.authorize);
  url.search = new URLSearchParams({
    client_id: client,
    redirect_uri: redirect,
    response_type: 'code',
    scope: v.scope,
    state,
  }).toString();
  return url.href;
}
export async function exchangeBookToken(
  p: Provider,
  grant: 'code' | 'refresh',
  value: string,
  realm: string,
): Promise<Tokens> {
  const v = vendors[p],
    client = process.env['FSM_' + v.key + '_CLIENT_ID'],
    secret = process.env['FSM_' + v.key + '_CLIENT_SECRET'],
    redirect = process.env.FSM_ACCOUNTING_REDIRECT_URI;
  if (!client || !secret || !redirect)
    throw new BookError('authentication', 'Missing accounting OAuth credentials.');
  const body =
    grant === 'code'
      ? { grant_type: 'authorization_code', code: value, redirect_uri: redirect }
      : { grant_type: 'refresh_token', refresh_token: value };
  const r = await jsonFetch(new URL(v.token), {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(client + ':' + secret).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(
      Object.entries(body).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    ),
  });
  if (
    typeof r.access_token !== 'string' ||
    typeof r.refresh_token !== 'string' ||
    !Number.isFinite(Number(r.expires_in))
  )
    throw new BookError('authentication', 'Invalid OAuth token response.');
  let accountRef = realm;
  if (p === 'xero' && grant === 'code') {
    const response = (await jsonFetch(new URL('https://api.xero.com/connections'), {
      headers: { Authorization: 'Bearer ' + r.access_token },
    }, true)) as unknown as { tenantId: string; tenantType: string }[];
    const orgs = response.filter((x) => x?.tenantType === 'ORGANISATION');
    if (realm && !orgs.some((x) => x.tenantId === realm))
      throw new BookError('authentication', 'Xero organization unavailable.');
    if (!realm && orgs.length !== 1)
      throw new BookError('validation', 'Select one authorized Xero organization.');
    accountRef = realm || orgs[0].tenantId;
  }
  if ((p === 'qbo' && !/^\d+$/.test(accountRef)) || (p === 'xero' && !/^[a-f\d-]{36}$/i.test(accountRef)))
    throw new BookError('validation', 'Invalid remote account.');
  return {
    access: r.access_token,
    refresh: r.refresh_token,
    expiresIn: Number(r.expires_in),
    account: accountRef,
  };
}
