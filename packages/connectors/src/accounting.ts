import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
export type Provider = 'qbo' | 'xero';
export interface BookConnection {
  id: string;
  tenant: string;
  provider: Provider;
  account: string;
  access: string;
  syncDirection?:'two_way'|'one_way_push';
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
  exemptTaxCode?: string;
  loan: string;
};
export interface BookLine {
  description: string;
  quantity: string;
  unitMinor: string;
  amountMinor: string;
  taxable: boolean;
  itemRef?: string;
}
export interface RemotePosting {
  account: keyof RemoteAccounts;
  amountMinor: string;
}
export interface BookObject {
  country?: string;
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
  settlementAccount?: 'bank' | 'clearing';
}
export interface RemoteAck {
  id: string;
  version: string;
  invoiceEvidence?: Record<string, unknown>;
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
export interface RemoteChange {
  kind: 'customer' | 'item' | 'invoice' | 'payment' | 'refund';
  id: string;
  version: string;
  title?: string;
  email?: string;
  priceMinor?: string;
  amountMinor?: string;
  invoiceRef?: string;
  customerRef?: string;
  inactive?: boolean;
  invoiceEvidence?: Record<string, unknown>;
  currency?: string;
  day?: string;
  raw?: Record<string, unknown>;
}
export interface BookRail {
  pullChanges(db: PoolClient, c: BookConnection, cursor: string | null, since: Date, singlePage?:boolean): Promise<{cursor:string; changes:RemoteChange[]; more?:boolean}>;
  directory(db: PoolClient, c: BookConnection, kind: 'customer' | 'item', offset?: number): Promise<DirectoryEntry[]>;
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
function account(ref: string | undefined, key: keyof RemoteAccounts) {
  if (!ref) throw new BookError('validation', 'Configure the ' + key + ' account mapping.');
  return ref;
}
function invoiceTaxCode(country: string, taxable: boolean, a: RemoteAccounts) {
  if (country === 'US') return taxable ? 'TAX' : 'NON';
  const key = taxable ? 'taxCode' : 'exemptTaxCode';
  const code = account(a[key]?.trim(), key);
  if (['TAX', 'NON'].includes(code.toUpperCase()))
    throw new BookError('validation', `Configure the QuickBooks ${key} ID for ${country}.`);
  return code;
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
  if (d.lifecycle === 'void' && ['payment','deposit','tip'].includes(d.kind)) {
    if (!m) throw new BookError('manual','Reversing a receipt requires its provider ID.');
    return { path: d.kind === 'payment' ? 'payment' : 'journalentry', body: { ...version(m) } };
  }
  if (d.kind === 'invoice' && d.lifecycle==='void') {
    if (!m) throw new BookError('manual','Voiding requires the existing QuickBooks invoice ID.');
    return {path:'invoice',body:{...version(m)}};
  }
  if (d.kind === 'invoice') {
    if (!d.customer) throw new BookError('validation', 'Map the invoice customer.');
    const country = d.country ?? 'US';
    const lines: Record<string, unknown>[] = (d.lines ?? []).map((l) => ({
      Description: l.description,
      Amount: price(l.amountMinor),
      DetailType: 'SalesItemLineDetail',
      SalesItemLineDetail: {
        ItemRef: contact(l.itemRef || account(a.serviceItem, 'serviceItem')),
        Qty: Number(l.quantity),
        UnitPrice: invoiceUnit(l, d.currency),
        TaxCodeRef: contact(invoiceTaxCode(country, l.taxable, a)),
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
        ...(country !== 'US' && { GlobalTaxCalculation: 'TaxExcluded' }),
        Line: lines,
        ...(country === 'CA' || BigInt(d.taxMinor ?? '0') > 0n
          ? {
              TxnTaxDetail: {
                ...(country === 'US' && { TxnTaxCodeRef: contact(account(a.taxCode, 'taxCode')) }),
                TotalTax: price(d.taxMinor ?? '0'),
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
        DepositToAccountRef: contact(account(a[d.settlementAccount ?? 'clearing'], d.settlementAccount ?? 'clearing')),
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
  if (d.kind === 'payment' && d.lifecycle === 'void') {
    if (!m) throw new BookError('manual','Reversing a receipt requires its provider ID.');
    return {path:'Payments/'+encodeURIComponent(m.id),key:'Payments',idField:'PaymentID',body:{Status:'DELETED'}};
  }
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
        Account: { Code: account(a[d.settlementAccount ?? 'clearing'], d.settlementAccount ?? 'clearing') },
        Date: d.day,
        Amount: price(d.principalMinor),
        Reference: d.title,
      },
    };
  throw new BookError('manual', 'Reconcile this ' + d.kind + ' in Xero separately.');
}
type Json = Record<string, any>;
// Capture the original JSON numeric lexemes before conversion to IEEE doubles.
// The normal provider evidence retains its original shape for two-way comparison.
const monetarySources = new WeakMap<object, Record<string,string>>();
function captureMoney(this: object, key: string, value: unknown, context?: { source?: string }) {
  if ((key === 'TotalTax' || key === 'TotalAmt') && typeof value === 'number' && context?.source) {
    const sources = monetarySources.get(this) ?? {};
    sources[key] = context.source;
    monetarySources.set(this, sources);
  }
  return value;
}
async function jsonFetch(url: URL, init: RequestInit, expectArray = false, captureTotals = false): Promise<Json> {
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
    body = captureTotals ? JSON.parse(await res.text(), captureMoney) : await res.json();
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

export function qboEnvironment(): 'sandbox' | 'production' {
  const setting = process.env.FSM_QBO_ENVIRONMENT ?? (process.env.FSM_QBO_SANDBOX === 'true' ? 'sandbox' : 'production');
  if (setting !== 'sandbox' && setting !== 'production')
    throw new BookError('validation', 'FSM_QBO_ENVIRONMENT must be sandbox or production.');
  return setting;
}
export const qboBase = (account: string) => {
  if (!/^\d+$/.test(account)) throw new BookError('authentication', 'Invalid QuickBooks realm.');
  return (
    'https://' +
    (qboEnvironment() === 'sandbox'
      ? 'sandbox-quickbooks.api.intuit.com'
      : 'quickbooks.api.intuit.com') +
    '/v3/company/' +
    account +
    '/'
  );
};
function responseMinor(row: Json | null | undefined, field: string, digits: number): string | null {
  if (!row || typeof row !== 'object') return null;
  const raw = monetarySources.get(row)?.[field] ?? row[field];
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  const value = String(raw);
  if (value.length > 100) return null;
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(value);
  if (!match) return null;
  const fraction = match[3] ?? '';
  const shift = digits + Number(match[4] ?? 0) - fraction.length;
  if (Math.abs(shift) > 100) return null;
  const scaled = BigInt(match[1] + match[2] + fraction);
  const power = 10n ** BigInt(Math.abs(shift));
  if (shift < 0 && scaled % power !== 0n) return null;
  return String(shift < 0 ? scaled / power : scaled * power);
}
// Keep the billed content from the provider acknowledgment. A later payment may
// update balance, status and version without amending the original invoice.
function invoiceEvidence(provider: Provider, row: Json) {
  if (!(provider === 'qbo' ? row.Line : row.LineItems)?.length) return undefined;
  const fields =
    provider === 'qbo'
      ? [
          'DocNumber',
          'TxnDate',
          'DueDate',
          'CustomerRef',
          'CurrencyRef',
          'ExchangeRate',
          'TotalAmt',
          'Line',
          'TxnTaxDetail',
          'PrivateNote',
          'CustomerMemo',
          'BillAddr',
          'ShipAddr',
          'SalesTermRef',
          'GlobalTaxCalculation',
        ]
      : [
          'InvoiceNumber',
          'Reference',
          'DateString',
          'DueDateString',
          'Contact',
          'CurrencyCode',
          'CurrencyRate',
          'Total',
          'LineItems',
          'LineAmountTypes',
          'SubTotal',
          'TotalTax',
          'Type',
        ];
  const evidence: Record<string, unknown> = {};
  for (const field of fields) if (row[field] != null) evidence[field] = row[field];
  if (provider === 'xero') evidence.status = row.Status === 'PAID' ? 'AUTHORISED' : row.Status;
  return evidence;
}

class LiveBooks implements BookRail {
  async pullChanges(db: PoolClient, c: BookConnection, cursor: string | null, since: Date,singlePage=false) {
    let page=await this.pullPage(db,c,cursor,since);
    if (singlePage || !page.more) return page;
    const changes=[...page.changes];
    while(page.more) {
      page=await this.pullPage(db,c,page.cursor,since);
      changes.push(...page.changes);
    }
    return {cursor:page.cursor,changes};
  }
  private async pullPage(db: PoolClient, c: BookConnection, cursor: string | null, since: Date) {
    // A continuation freezes the search window across worker restarts.
    const resume = cursor?.startsWith('{') ? JSON.parse(cursor) as {start:string;until:string;entity:number;page:number;position?:number;boundary?:number;seen?:string[]} : undefined;
    const start = resume?.start ?? new Date(cursor ?? since).toISOString();
    const until = resume?.until ?? new Date(Date.now() - (c.provider === 'qbo' ? 60_000 : 0)).toISOString();
    const changes: RemoteChange[] = [];
    const qbo = c.provider === 'qbo';
    const { currency: homeCurrency } = (
      await db.query('SELECT currency FROM tenants WHERE id=$1', [c.tenant])
    ).rows[0];
    const journalRefunds = qbo
      ? new Set(
          (
            await db.query(
              "SELECT external_id FROM accounting_mappings WHERE tenant_id=$1 AND connection_id=$2 AND entity_type='refund'",
              [c.tenant, c.id],
            )
          ).rows.map((r) => r.external_id),
        )
      : new Set<string>();
    const entities = [
      ['customer', 'Customer', 'Contacts', 'ContactID'],
      ['item', 'Item', 'Items', 'ItemID'],
      ['invoice', 'Invoice', 'Invoices', 'InvoiceID'],
      ['payment', 'Payment', 'Payments', 'PaymentID'],
      ['refund', 'RefundReceipt', 'CreditNotes', 'CreditNoteID'],
      ['refund', 'JournalEntry', '', ''],
    ] as const;
    for (let index=resume?.entity ?? 0; index<entities.length; index++) {
      const [kind,entity,collection,key]=entities[index];
      if (entity === 'JournalEntry' && (!qbo || !journalRefunds.size)) continue;
      const page = index===resume?.entity ? resume.page : 1;
      const url = new URL(
        qbo ? qboBase(c.account) + 'query' : 'https://api.xero.com/api.xro/2.0/' + collection,
      );
      const headers: Record<string, string> = {
        Authorization: 'Bearer ' + c.access,
        Accept: 'application/json',
      };
      let position = resume?.entity === index ? resume.position : undefined;
      const boundary = resume?.entity === index ? resume.boundary : undefined;
      const seen = new Set(resume?.entity === index ? resume.seen : []);
      if (qbo) {
        const activeFilter = kind === 'customer' || kind === 'item' ? ' AND Active IN (true,false)' : '';
        const condition = `FROM ${entity} WHERE MetaData.LastUpdatedTime >= '${start}' AND MetaData.LastUpdatedTime <= '${until}'${activeFilter}`;
        // Read the fixed window backwards. Edits leaving it can only shift an
        // unread record towards a smaller offset, which we have yet to visit.
        if (position === undefined) {
          url.searchParams.set('query', 'SELECT COUNT(*) ' + condition);
          const count = (await jsonFetch(url, {headers})).QueryResponse?.totalCount;
          if (!Number.isSafeInteger(count) || count < 0) throw new BookError('temporary', 'Invalid provider change count.');
          position = 1 + Math.max(0, count - 500);
        }
        url.searchParams.set('query', `SELECT * ${condition} ORDERBY MetaData.LastUpdatedTime, Id STARTPOSITION ${position} MAXRESULTS 500`);
      } else {
        headers['Xero-tenant-id'] = c.account;
        headers['If-Modified-Since'] = start.replace('T', ' ').slice(0, 19);
        if (kind !== 'item') url.searchParams.set('page', String(page));
      }
      const response = await jsonFetch(url, { headers });
      if (qbo && (!response.QueryResponse || typeof response.QueryResponse !== 'object'))
        throw new BookError('temporary', 'Invalid QuickBooks query response.');
      const rows: Json[] = qbo ? (response.QueryResponse?.[entity] ?? []) : response[collection];
      if (!Array.isArray(rows)) throw new BookError('temporary', 'Invalid provider change page.');
      let nextBoundary = boundary;
      let nextSeen = new Set(seen);
      for (const r of rows) {
        if (qbo) {
          const time = Date.parse(r.MetaData?.LastUpdatedTime);
          if (!Number.isFinite(time) || !r.Id || r.SyncToken == null)
            throw new BookError('temporary', 'Invalid QuickBooks change watermark.');
          const key = JSON.stringify([String(r.Id),String(r.SyncToken)]);
          if (nextBoundary === undefined || time < nextBoundary) {
            nextBoundary = time;
            nextSeen = new Set();
          }
          if (time === nextBoundary) nextSeen.add(key);
          if (boundary !== undefined && (time > boundary || time === boundary && seen.has(key))) continue;
        }
        if (
          !qbo &&
          ((kind === 'invoice' && r.Type !== 'ACCREC') ||
            (kind === 'payment' && r.PaymentType !== 'ACCRECPAYMENT') ||
            (kind === 'refund' && r.Type !== 'ACCRECCREDIT'))
        )
          continue;
        if (entity === 'JournalEntry' && !journalRefunds.has(String(r.Id))) continue;
        const remoteId = qbo ? r.Id : r[key],
          version = qbo ? r.SyncToken : r.UpdatedDateUTC;
        if (!remoteId || version == null)
          throw new BookError('temporary', 'Provider change has no identifier or version.');
        const currency = r.CurrencyRef?.value ?? r.Invoice?.CurrencyCode ?? r.CurrencyCode ?? homeCurrency;
        const minor = (v: unknown) =>
          v == null ? undefined : String(Math.round(Number(v) * 10 ** places(currency)));
        const line = r.Line?.length === 1 ? r.Line[0] : undefined;
        const link = line?.LinkedTxn?.length === 1 ? line.LinkedTxn[0] : undefined;
        const invoiceRef = qbo
          ? link?.TxnType === 'Invoice' &&
            Number(line.Amount) === Number(r.TotalAmt) &&
            Number(r.UnappliedAmt ?? 0) === 0
            ? link.TxnId
            : undefined
          : r.Invoice?.InvoiceID;
        const date = r.TxnDate ?? r.DateString ?? r.Date;
        const xeroDate = typeof date === 'string' && /\/Date\((\d+)/.exec(date);
        changes.push({
          kind,
          id: qbo && entity === 'RefundReceipt' ? 'receipt/' + remoteId : String(remoteId),
          version: String(version),
          title: r.DisplayName ?? r.Name,
          email: r.PrimaryEmailAddr?.Address ?? r.EmailAddress,
          priceMinor: minor(r.UnitPrice ?? r.SalesDetails?.UnitPrice),
          amountMinor: minor(r.TotalAmt ?? r.Amount ?? r.Total),
          currency,
          invoiceRef,
          customerRef: r.CustomerRef?.value ?? r.Invoice?.Contact?.ContactID,
          inactive:
            r.Active === false || ['VOIDED', 'DELETED', 'ARCHIVED'].includes(r.Status ?? r.ContactStatus),
          invoiceEvidence: kind === 'invoice' ? invoiceEvidence(c.provider, r) : undefined,
          day: xeroDate ? new Date(Number(xeroDate[1])).toISOString().slice(0, 10) : date?.slice(0, 10),
          raw: r,
        });
      }
      const fullPage=qbo ? position! > 1 : kind!=='item' && rows.length >= 100;
      const nextEntity=fullPage ? index : index+1;
      if (nextEntity<entities.length) return {
        cursor:JSON.stringify({start,until,entity:nextEntity,page:fullPage ? page+1 : 1,
          ...(qbo && fullPage ? {position:Math.max(1,position!-499),boundary:nextBoundary,seen:[...nextSeen]} : {})}),changes,more:true,
      };
    }
    // QBO timestamps have second resolution. Re-read the boundary second on
    // the next pull; reconciliation already keys acknowledgments by Id and SyncToken.
    return { cursor: qbo ? until.slice(0,19) + 'Z' : until, changes };
  }
  async directory(_db: PoolClient, c: BookConnection, kind: 'customer' | 'item', offset?: number) {
    if (c.provider !== 'qbo') throw new BookError('validation', 'Xero has no initial directory import.');
    const name = kind === 'customer' ? 'Customer' : 'Item',
      result: DirectoryEntry[] = [];
    for (let start = 1 + (offset ?? 0); ; start += 500) {
      const url = new URL(qboBase(c.account) + 'query');
      url.searchParams.set('query', 'SELECT * FROM ' + name + ' ORDERBY Id STARTPOSITION ' + start + ' MAXRESULTS 500');
      const r = await jsonFetch(url, {
        headers: { Authorization: 'Bearer ' + c.access, Accept: 'application/json' },
      });
      const rows = (r.QueryResponse?.[name] ?? []) as Json[];
      if (!Array.isArray(rows))
        throw new BookError('temporary', 'Provider returned an invalid directory page.');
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
      if (offset !== undefined || rows.length < 500) break;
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
      const invoiceTax = d.kind === 'invoice' && d.lifecycle !== 'void'
        ? { digits: places(d.currency), localMinor: BigInt((d.taxMinor ?? '0').replace(/\.0+$/, '')) }
        : null;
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
        if (c.syncDirection === 'two_way' && String(unchanged.SyncToken) !== m.version)
          throw new BookError('temporary', 'Pull the changed QuickBooks record before pushing local edits.');
        Object.assign(req.body, {
          SyncToken: String(unchanged.SyncToken),
          ...(d.lifecycle === 'void' ? {} : { sparse: true }),
        });
      }
      const deleteJournal = d.lifecycle === 'void' && req.path === 'journalentry';
      if (d.lifecycle === 'void') {
        if (d.kind === 'payment') {
          url.searchParams.set('operation','update');
          url.searchParams.set('include','void');
        } else url.searchParams.set('operation',deleteJournal ? 'delete' : 'void');
      }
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
      }, false, d.kind === 'invoice');
      const obj = (res.Customer ?? res.Item ?? res.Invoice ?? res.Payment ?? res.JournalEntry) as Json;
      if (!obj?.Id) throw new BookError('temporary', 'Missing QuickBooks acknowledgment.');
      if (
        d.lifecycle === 'void' &&
        (String(obj.Id) !== m?.id || (deleteJournal ? obj.status !== 'Deleted' : obj.TotalAmt == null || Number(obj.TotalAmt) !== 0))
      )
        throw new BookError('manual', 'QuickBooks did not confirm the mapped invoice was voided.');
      let evidence = d.kind === 'invoice' ? invoiceEvidence('qbo', obj) : undefined;
      if (invoiceTax) {
        const remoteTotalMinor = responseMinor(obj, 'TotalAmt', invoiceTax.digits);
        // US QuickBooks omits tax detail on untaxed invoices. The posted total corroborates the zero.
        const omittedZeroTax = (d.country ?? 'US') === 'US' && invoiceTax.localMinor === 0n &&
          obj.TxnTaxDetail === undefined && remoteTotalMinor !== null && remoteTotalMinor === d.totalMinor;
        const remoteTaxMinor = omittedZeroTax ? '0' : responseMinor(obj.TxnTaxDetail, 'TotalTax', invoiceTax.digits);
        evidence = {
          ...evidence,
          remoteTaxMinor,
          remoteTotalMinor,
          taxDiscrepancyMinor: remoteTaxMinor === null ? null : String(BigInt(remoteTaxMinor) - invoiceTax.localMinor),
          ...((remoteTaxMinor === null || remoteTotalMinor === null) && { taxVerification: 'unverified' }),
        };
      }
      return {
        id: String(obj.Id),
        version: String(obj.SyncToken ?? '0'),
        ...(evidence && { invoiceEvidence: evidence }),
      };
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
    if (c.syncDirection === 'two_way' && m && ['customer', 'item', 'invoice', 'payment'].includes(d.kind)) {
      const existing = await jsonFetch(
        new URL('https://api.xero.com/api.xro/2.0/' + req.key + '/' + encodeURIComponent(m.id)),
        { headers: head },
      );
      if (String(existing[req.key]?.[0]?.UpdatedDateUTC) !== m.version)
        throw new BookError('temporary', 'Pull the changed Xero record before pushing local edits.');
    }
    if (d.kind === 'refund') return sendXeroRefund(d, a, key, head, req.body, m);
    const res = await jsonFetch(url, {
      method: d.lifecycle === 'void' || (m && ['customer','item','invoice'].includes(d.kind)) ? 'POST' : 'PUT',
      headers: head,
      body: JSON.stringify(d.kind === 'payment' && d.lifecycle === 'void' ? req.body : { [req.key]: [req.body] }),
    });
    const row = res[req.key]?.[0];
    if (!row?.[req.idField] || row.HasValidationErrors)
      throw new BookError('validation', 'Xero rejected the accounting object.');
    if (d.lifecycle === 'void' && (String(row[req.idField]) !== m?.id || row.Status !== (d.kind === 'payment' ? 'DELETED' : 'VOIDED')))
      throw new BookError('manual', 'Xero did not confirm the mapped invoice was voided.');
    const evidence = d.kind === 'invoice' && invoiceEvidence('xero', row);
    return {
      id: row[req.idField],
      version: String(row.UpdatedDateUTC ?? key),
      ...(evidence && { invoiceEvidence: evidence }),
    };
  }
}
class LocalBooks implements BookRail {
  async pullChanges(db: PoolClient, c: BookConnection, cursor: string | null, _since:Date,singlePage=false) {
    const rows=(await db.query(`SELECT entity,external_ref,remote_version,change_sequence,data FROM accounting_sim_objects
      WHERE tenant_id=$1 AND connection_id=$2 AND change_sequence>$3 ORDER BY change_sequence LIMIT $4`,[c.tenant,c.id,cursor ?? '0',singlePage ? 500 : null])).rows;
    return {cursor:String(rows.at(-1)?.change_sequence ?? cursor ?? '0'), more:singlePage && rows.length===500,changes:rows.map(r=>({
      ...r.data,kind:r.entity,id:r.external_ref,version:String(r.remote_version)
    }) as RemoteChange)};
  }
  async directory(db: PoolClient, c: BookConnection, kind: 'customer' | 'item', offset?: number) {
    if (c.provider !== 'qbo') throw new BookError('validation', 'Xero has no initial directory import.');
    return (
      await db.query(
        'SELECT external_ref AS id,remote_version::text AS version,data FROM accounting_sim_objects WHERE tenant_id=$1 AND connection_id=$2 AND entity=$3 ORDER BY external_ref LIMIT $4 OFFSET $5',
        [c.tenant, c.id, kind, offset === undefined ? null : 500, offset ?? 0],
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
        'SELECT fail_next,remote_version FROM accounting_sim_objects WHERE tenant_id=$1 AND connection_id=$2 AND entity=$3 AND external_ref=$4',
        [c.tenant, c.id, d.kind, id],
      )
    ).rows[0];
    if (failed?.fail_next) throw new BookError('validation', String(failed.fail_next));
    if(c.syncDirection==='two_way' && m && String(failed?.remote_version)!==m.version) throw new BookError('temporary','Pull the changed remote record before pushing local edits.');
    const row = (
      await db.query(
        `INSERT INTO accounting_sim_objects(tenant_id,connection_id,entity,external_ref,data) VALUES($1,$2,$3,$4,$5)
   ON CONFLICT(tenant_id,connection_id,entity,external_ref) DO UPDATE SET data=excluded.data,change_sequence=NULL,remote_version=accounting_sim_objects.remote_version+1 RETURNING remote_version`,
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
export async function injectSimulatedBookChange(
  db: PoolClient,
  c: BookConnection,
  change: Omit<RemoteChange, 'version'>,
  error?: string | null,
) {
  if (process.env.NODE_ENV === 'production' || c.access)
    throw new BookError('authentication', 'Local simulator controls are unavailable.');
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [c.id]);
  const { kind, id, ...data } = change;
  await db.query(
    `INSERT INTO accounting_sim_objects(tenant_id,connection_id,entity,external_ref,data,fail_next,change_sequence)
    VALUES($1,$2,$3,$4,$5,$6,nextval('accounting_sim_change_sequence')) ON CONFLICT(tenant_id,connection_id,entity,external_ref)
    DO UPDATE SET data=excluded.data,change_sequence=excluded.change_sequence,fail_next=excluded.fail_next,remote_version=accounting_sim_objects.remote_version+1`,
    [c.tenant, c.id, kind, id, data, error?.slice(0, 200) ?? null],
  );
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
  if (p === 'qbo') qboEnvironment();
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
  if (p === 'qbo') qboEnvironment();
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
    !r.access_token ||
    typeof r.refresh_token !== 'string' ||
    !r.refresh_token ||
    !Number.isSafeInteger(Number(r.expires_in)) || Number(r.expires_in) <= 0 || Number(r.expires_in) > 2147483647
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
