import { issueImportedGroups, reverseImportedGroups } from './invoice-import-postings.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { authorize, authorizeNamed } from '../../policy/src/index.ts';
import {
  parseTable,
  csvField,
  csvIssue,
  currencyMinor,
  csvDate,
  csvBoolean,
  detectSource,
  errorReportCsv,
  mapHeaders,
  type CsvIssue
} from './crm-file-formats.ts';
import { type InvoiceLine } from './financial-invoices.ts';
import { bad, conflict, day, id, lockInvoiceImportSlot, money, note } from './financial-ledger.ts';
import { WorkError, deny, lost, type WorkContext } from './workforce-access.ts';

export type ImportHeader = {
  invoiceNumber: string;
  clientId: string;
  clientEmail: string;
  clientName: string;
  propertyId: string;
  issuedOn: string;
  dueOn: string;
  currency: string;
  status: string;
  paidOn: string;
  paidMinor?: string;
  balanceMinor?: string;
  totalMinor?: string;
};
export type ImportGroup = {
  header: ImportHeader;
  lines: InvoiceLine[];
  sourceRows: { number: number; values: string[] }[];
};
const unpaidStatuses = new Set(['unpaid', 'open', 'issued', 'draft', 'overdue']);
const outstandingStatuses = new Set(['sent', 'past due', 'awaiting payment', 'payment pending']);
export function paymentContradiction(header: ImportHeader, total = header.totalMinor) {
  if (outstandingStatuses.has(header.status) && header.paidOn &&
      (header.paidMinor != null ? BigInt(header.paidMinor) <= 0n
        : header.balanceMinor == null || (total != null && BigInt(header.balanceMinor) >= BigInt(total))))
    return 'Row status contradicts payment date.';
  if (!unpaidStatuses.has(header.status)) return;
  if (header.paidOn) return 'Row status contradicts payment date.';
  if ((header.paidMinor != null && BigInt(header.paidMinor) > 0n) ||
      (header.balanceMinor != null && total != null && BigInt(header.balanceMinor) < BigInt(total)))
    return 'Row status contradicts payment amount.';
}
const columns = [
  'invoiceNumber',
  'clientId',
  'clientEmail',
  'clientName',
  'propertyId',
  'issuedOn',
  'dueOn',
  'currency',
  'description',
  'quantity',
  'lineTotalMinor',
  'taxable',
  'taxRateBps',
  'discountMinor'
] as const;
const required = [
  'invoiceNumber',
  'issuedOn',
  'dueOn',
  'currency',
  'description',
  'quantity',
  'lineTotalMinor'
];
function allowed(c: WorkContext, write: boolean) {
  const req = {
    featureId: 'FIN-050',
    surface: 'api' as const,
    operation: write ? ('write' as const) : ('read' as const),
    target: { id: c.actor.tenantId, tenantId: c.actor.tenantId }
  };
  const result = write ? authorize(c.policy, req) : authorizeNamed(c.policy, 'invoiceImportHistory', req);
  if (!result.allowed) deny();
}
export function parseInvoiceFile(csv: string, defaultCurrency = 'USD', today?: string) {
  if (typeof csv !== 'string' || Buffer.byteLength(csv) > 16777216 || csv.includes('\0'))
    return bad('Upload a UTF-8 CSV up to 16 MiB.');
  const [headers, ...rows] = parseTable(csv.replace(/^\uFEFF/, ''), ',');
  if (!headers) return bad('Include an invoice header.');
  const native = detectSource(headers, columns) === 'fieldwork';
  const head = mapHeaders(headers, columns, {
    invoiceNumber: ['invoice #'],
    clientName: ['customer name', 'customer', 'client'],
    clientEmail: ['email', 'customer email'],
    issuedOn: ['issued date', 'invoice date', 'date issued'],
    dueOn: ['due date'],
    status: ['invoice status'],
    paidOn: ['paid date', 'paid at', 'date paid'],
    amountPaid: ['paid amount', 'amount collected'],
    balance: ['balance due', 'outstanding balance'],
    total: ['amount', 'total amount', 'invoice total'],
    lineTotal: ['line amount'],
    unitPrice: ['price', 'rate'],
    description: ['line item', 'line items', 'item name', 'item description'],
    quantity: ['qty']
  });
  if (
    new Set(head.filter(Boolean)).size !== head.filter(Boolean).length ||
    (native
      ? required.some((k) => !head.includes(k))
      : !head.includes('invoiceNumber') ||
        !head.includes('issuedOn') ||
        !['lineTotalMinor', 'lineTotal', 'unitPrice', 'total'].some((k) => head.includes(k)))
  )
    return bad('The file has missing or duplicate invoice columns.');
  if (rows.length < 1 || rows.length > 5000)
    return bad('An invoice import accepts 1 through 5,000 data rows.');
  const groups = new Map<string, ImportGroup>();
  const errors: CsvIssue[] = [];
  function readRow(index: number, values: string[]) {
    if (values.length !== head.length) return bad('Row ' + (index + 2) + ' has the wrong number of columns.');
    const val = (key: string) => values[head.indexOf(key)]?.trim() ?? '';
    const currency = (val('currency') || (native ? '' : defaultCurrency)).toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) return bad('Invalid currency.');
    const digits = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits;
    const major = (field: string) =>
      val(field) ? csvField(field, () => currencyMinor(val(field), digits)) : undefined;
    const header: ImportHeader = {
      invoiceNumber: val('invoiceNumber'),
      clientId: val('clientId'),
      clientEmail: val('clientEmail').toLowerCase(),
      clientName: val('clientName'),
      propertyId: val('propertyId'),
      issuedOn: csvField('issuedOn', () => day(csvDate(val('issuedOn')))),
      dueOn: csvField('dueOn', () => day(csvDate(val('dueOn') || (native ? '' : val('issuedOn'))))),
      currency,
      status: val('status').toLowerCase().replaceAll('_', ' '),
      paidOn: val('paidOn') ? csvField('paidOn', () => csvDate(val('paidOn'))) : '',
      paidMinor: major('amountPaid'),
      balanceMinor: major('balance'),
      totalMinor: major('total')
    };
    if (
      !header.invoiceNumber ||
      header.invoiceNumber.length > 100 ||
      !header.currency.match(/^[A-Z]{3}$/) ||
      header.dueOn < header.issuedOn ||
      (!header.clientId && !header.clientName && !header.clientEmail)
    )
      return bad('Row ' + (index + 2) + ' has incomplete invoice details.');
    if (header.clientId) id(header.clientId);
    if (header.propertyId) id(header.propertyId);
    const contradiction = paymentContradiction(header);
    if (contradiction) csvField('status', () => bad(contradiction));
    if (today && header.paidOn > today)
      csvField('paidOn', () => bad('Payment date cannot be in the future.'));
    if (header.paidOn && header.paidOn < header.issuedOn) return bad('Paid date precedes the issue date.');
    if (
      header.status &&
      ![
        'paid',
        'partially paid',
        'partial',
        'unpaid',
        'draft',
        'sent',
        'issued',
        'open',
        'past due',
        'overdue',
        'awaiting payment',
        'payment pending'
      ].includes(header.status)
    )
      return bad('Unsupported invoice status: ' + header.status);
    const quantity = val('quantity') || (native ? '' : '1'),
      description = note(val('description') || (native ? '' : 'Invoice ' + header.invoiceNumber), 800);
    if (!/^\d{1,10}(\.\d{1,4})?$/.test(quantity) || !description)
      return bad('Enter a description and positive quantity with at most four decimal places.');
    const [whole, frac = ''] = quantity.split('.'),
      q = BigInt(whole) * 10000n + BigInt(frac.padEnd(4, '0'));
    if (!q) return bad('Quantity must be greater than zero.');
    const unit = major('unitPrice');
    const lineTotal = money(
      val('lineTotalMinor') ||
        major('lineTotal') ||
        (unit !== undefined ? String((BigInt(unit) * q + 5000n) / 10000n) : header.totalMinor || '')
    );
    const price = (lineTotal * 100000000n + q / 2n) / q;
    const taxable = String(csvField('taxable', () => csvBoolean(val('taxable') || 'false'))),
      bps = val('taxRateBps');
    if (
      !['true', 'false'].includes(taxable) ||
      (bps && (!/^\d{1,5}$/.test(bps) || Number(bps) > 10000 || taxable === 'false'))
    )
      return bad('Invalid tax treatment.');
    const line: InvoiceLine = {
      quantity,
      description,
      unitPriceMinor: price / 10000n + '.' + (price % 10000n).toString().padStart(4, '0'),
      importedLineTotalMinor: lineTotal.toString(),
      taxable: taxable === 'true',
      discountMinor: money(val('discountMinor') || '0').toString(),
      ...(bps ? { taxRateBps: Number(bps) } : {})
    };
    let g = groups.get(header.invoiceNumber);
    if (!g) {
      g = { header, lines: [], sourceRows: [] };
      groups.set(header.invoiceNumber, g);
    }
    if (JSON.stringify(header) !== JSON.stringify(g.header))
      return bad(
        'Rows for invoice ' + header.invoiceNumber + ' must share customer, property, date and currency.'
      );
    if (g.lines.length === 100) return bad('An invoice may contain at most 100 imported line items.');
    g.lines.push(line);
    g.sourceRows.push({ number: index + 2, values });
  }
  for (const [index, values] of rows.entries()) {
    try {
      readRow(index, values);
    } catch (error) {
      errors.push(csvIssue(index + 2, values, error));
    }
  }
  if (errors.length) throw invoiceRowError(errors);
  return { groups, rows: rows.length };
}
export function invoiceRowError(errors: CsvIssue[], code: 'INVALID_INPUT' | 'CONFLICT' = 'INVALID_INPUT') {
  return Object.assign(new WorkError(code, 'Row ' + errors[0].rowNumber + ': ' + errors[0].error), {
    errors,
    errorReportCsv: errorReportCsv(errors)
  });
}
const selectSummary = `SELECT i.id,i.state,i.created_at AS "createdAt",s.row_count AS "rowCount",s.document_count AS "documentCount",a.display_name AS filename
 FROM invoice_imports i JOIN invoice_import_sources s ON (s.tenant_id,s.import_id)=(i.tenant_id,i.id)
 JOIN media_assets a ON(a.tenant_id,a.id)=(i.tenant_id,i.file_asset_id) WHERE i.tenant_id=$1`;
export async function importHistory(db: PoolClient, c: WorkContext) {
  allowed(c, false);
  return (
    await db.query(selectSummary + ' ORDER BY i.created_at DESC,i.id DESC LIMIT 100', [c.actor.tenantId])
  ).rows;
}
async function lockImportWorkspace(db: PoolClient, t: string) {
  // The normal API and worker already own this transaction lock and have then
  // authorized the member. Keep the same acquisition order at the domain boundary.
  await lockInvoiceImportSlot(db, t);
  const row = (
    await db.query<{ today: string; currency: string }>(
      "SELECT currency,to_char(statement_timestamp() AT TIME ZONE timezone,'YYYY-MM-DD') AS today FROM tenants WHERE id=$1 AND id=fsm.tenant_id() AND access_state='open' FOR KEY SHARE",
      [t]
    )
  ).rows[0];
  if (!row) return lost('Billing workspace unavailable.');
  return row;
}
export async function importInvoiceFile(
  db: PoolClient,
  c: WorkContext,
  input: { commandId: string; filename: string; csv: string }
) {
  allowed(c, true);
  const t = c.actor.tenantId,
    key = id(input.commandId),
    filename = note(input.filename, 180);
  if (!filename || /[\\/\x00-\x1f]/.test(filename)) return bad('Choose a CSV filename.');
  const workspace = await lockImportWorkspace(db, t);
  if (typeof input.csv !== 'string') return bad('Choose a CSV file.');
  const bytes = Buffer.from(input.csv),
    hash = createHash('sha256').update(bytes).digest(),
    asset = randomUUID();
  const old = (
    await db.query('SELECT submitted_by,file_sha256 FROM invoice_imports WHERE tenant_id=$1 AND id=$2', [
      t,
      key
    ])
  ).rows[0];
  if (old) {
    if (old.submitted_by !== c.actor.memberId || old.file_sha256 !== hash.toString('hex'))
      return conflict('This import command was already used.');
    return (await db.query(selectSummary + ' AND i.id=$2', [t, key])).rows[0];
  }
  const parsed = parseInvoiceFile(input.csv, workspace.currency, workspace.today);
  const numbers = [...parsed.groups.keys()];
  const duplicates = await db.query(
    'SELECT number FROM invoices WHERE tenant_id=$1 AND number=ANY($2::text[])',
    [t, numbers]
  );
  if (duplicates.rowCount)
    throw invoiceRowError(
      duplicates.rows.flatMap((r) =>
        parsed.groups
          .get(r.number)!
          .sourceRows.map((row) =>
            csvIssue(row.number, row.values, 'Invoice number already exists.', 'invoiceNumber')
          )
      ),
      'CONFLICT'
    );
  await db.query(
    `INSERT INTO media_assets(tenant_id,id,created_by,storage_key,byte_length,mime_type,display_name,sha256,scan_state) VALUES($1,$2,$3,$4,$5,'text/csv',$6,$7,'ready')`,
    [t, asset, c.actor.memberId, 'invoice-import/' + key, bytes.length, filename, hash]
  );
  await db.query(
    `INSERT INTO invoice_imports(tenant_id,id,file_asset_id,submitted_by,file_sha256,state) VALUES($1,$2,$3,$4,$5,'validating')`,
    [t, key, asset, c.actor.memberId, hash.toString('hex')]
  );
  await db.query(
    'INSERT INTO invoice_import_sources(tenant_id,import_id,source,row_count,document_count) VALUES($1,$2,$3,$4,$5)',
    [t, key, bytes, parsed.rows, parsed.groups.size]
  );
  await issueImportedGroups(db, c.actor.tenantId, c.actor.memberId, key, [...parsed.groups.values()], workspace.today);
  await db.query("UPDATE invoice_imports SET state='committed' WHERE tenant_id=$1 AND id=$2", [t, key]);
  await audit(db, c, key, 'invoices.imported', { documents: parsed.groups.size, rows: parsed.rows });
  return (await db.query(selectSummary + ' AND i.id=$2', [t, key])).rows[0];
}
async function audit(db: PoolClient, c: WorkContext, key: string, event: string, diff: object) {
  await db.query(
    "INSERT INTO audit_events(tenant_id,actor_id,actor_type,event_type,object_type,object_id,safe_diff,request_id) VALUES($1,$2,'member',$3,'invoice_import',$4,$5,gen_random_uuid())",
    [c.actor.tenantId, c.actor.memberId, event, key, diff]
  );
}
export async function revertInvoiceFile(db: PoolClient, c: WorkContext, batch: string) {
  allowed(c, true);
  const t = c.actor.tenantId,
    key = id(batch),
    account = await lockImportWorkspace(db, t);
  const summary = (await db.query(selectSummary + ' AND i.id=$2 FOR UPDATE OF i', [t, key])).rows[0];
  if (!summary) return lost('Import unavailable.');
  if (summary.state === 'reverted') return summary;
  const docs = (
    await db.query<{
      id: string;
      revision: number;
      state: string;
      issue_entry_id: string;
      currency: string;
    }>(
      `SELECT id,revision,state,issue_entry_id,currency FROM invoices WHERE tenant_id=$1 AND import_id=$2
     ORDER BY id FOR UPDATE`,
      [t, key]
    )
  ).rows;
  const refusal = 'A document in this import has been changed, delivered or used for payment.';
  if (
    docs.length !== summary.documentCount ||
    docs.some((d) => d.state !== 'issued' || d.revision !== 1 || !d.issue_entry_id)
  )
    return conflict(refusal);
  // An FK writer may have obtained KEY SHARE on an invoice before our FOR UPDATE.
  // At READ COMMITTED the next statement sees any delivery or allocation it committed while we waited.
  const touched = await db.query(
    `SELECT FROM (
    SELECT invoice_id FROM payment_attempts WHERE tenant_id=$1 AND invoice_id=ANY($2::uuid[])
    UNION ALL SELECT invoice_id FROM invoice_deliveries WHERE tenant_id=$1 AND invoice_id=ANY($2::uuid[])
    UNION ALL SELECT invoice_id FROM payment_allocations WHERE tenant_id=$1 AND invoice_id=ANY($2::uuid[])
    UNION ALL SELECT invoice_id FROM credit_applications WHERE tenant_id=$1 AND invoice_id=ANY($2::uuid[])
    UNION ALL SELECT invoice_id FROM referral_redemptions WHERE tenant_id=$1 AND invoice_id=ANY($2::uuid[])
  ) used LIMIT 1`,
    [t, docs.map((d) => d.id)]
  );
  if (touched.rowCount) return conflict(refusal);
  await reverseImportedGroups(db, t, c.actor.memberId, account.today, docs);
  await db.query(
    "UPDATE invoice_imports SET state='reverted',reverted_at=now() WHERE tenant_id=$1 AND id=$2",
    [t, key]
  );
  await audit(db, c, key, 'invoices.import_reverted', { documents: docs.length });
  return (await db.query(selectSummary + ' AND i.id=$2', [t, key])).rows[0];
}
