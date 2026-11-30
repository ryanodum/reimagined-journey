import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { authorize, authorizeNamed } from '../../policy/src/index.ts';
import { parseTable } from './crm-file-formats.ts';
import { issueInvoiceDocument, type InvoiceLine } from './financial-invoices.ts';
import { bad, conflict, day, emitMoneyEvent, financeTenant, id, money, note } from './financial-ledger.ts';
import { deny, lost, type WorkContext } from './workforce-access.ts';

type Header = {
  invoiceNumber: string;
  clientId: string;
  clientEmail: string;
  clientName: string;
  propertyId: string;
  issuedOn: string;
  dueOn: string;
  currency: string;
};
type Group = { header: Header; lines: InvoiceLine[] };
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
export function parseInvoiceFile(csv: string) {
  if (typeof csv !== 'string' || Buffer.byteLength(csv) > 16777216 || csv.includes('\0'))
    return bad('Upload a UTF-8 CSV up to 16 MiB.');
  const [head, ...rows] = parseTable(csv.replace(/^\uFEFF/, ''), ',');
  if (
    !head ||
    head.some((k) => !columns.includes(k as (typeof columns)[number])) ||
    new Set(head).size !== head.length ||
    required.some((k) => !head.includes(k))
  )
    return bad('The file has missing, duplicate or unsupported column names.');
  if (rows.length < 1 || rows.length > 5000)
    return bad('An invoice import accepts 1 through 5,000 data rows.');
  const groups = new Map<string, Group>();
  for (const [index, values] of rows.entries()) {
    if (values.length !== head.length) return bad('Row ' + (index + 2) + ' has the wrong number of columns.');
    const val = (key: string) => values[head.indexOf(key)]?.trim() ?? '';
    const header: Header = {
      invoiceNumber: val('invoiceNumber'),
      clientId: val('clientId'),
      clientEmail: val('clientEmail').toLowerCase(),
      clientName: val('clientName'),
      propertyId: val('propertyId'),
      issuedOn: day(val('issuedOn')),
      dueOn: day(val('dueOn')),
      currency: val('currency').toUpperCase()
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
    const quantity = val('quantity'),
      description = note(val('description'), 5000),
      lineTotal = money(val('lineTotalMinor'));
    if (!/^\d{1,10}(\.\d{1,4})?$/.test(quantity) || !description)
      return bad('Enter a description and positive quantity with at most four decimal places.');
    const [whole, frac = ''] = quantity.split('.'),
      q = BigInt(whole) * 10000n + BigInt(frac.padEnd(4, '0'));
    if (!q) return bad('Quantity must be greater than zero.');
    const price = (lineTotal * 100000000n + q / 2n) / q;
    const taxable = val('taxable') || 'false',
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
      g = { header, lines: [] };
      groups.set(header.invoiceNumber, g);
    }
    if (JSON.stringify(header) !== JSON.stringify(g.header))
      return bad(
        'Rows for invoice ' + header.invoiceNumber + ' must share customer, property, date and currency.'
      );
    if (g.lines.length === 100) return bad('An invoice may contain at most 100 imported line items.');
    g.lines.push(line);
  }
  return { groups, rows: rows.length };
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
async function match(db: PoolClient, t: string, h: Header) {
  const rows = (
    await db.query<{ id: string }>(
      `SELECT c.id FROM clients c WHERE c.tenant_id=$1 AND c.merged_into IS NULL AND c.archived_at IS NULL
 AND ($2::uuid IS NULL OR c.id=$2) AND ($3='' OR lower(c.display_name)=lower($3))
 AND ($4='' OR EXISTS(SELECT FROM contacts k JOIN contact_methods m ON (m.tenant_id,m.contact_id)=(k.tenant_id,k.id) WHERE k.tenant_id=c.tenant_id AND k.client_id=c.id AND m.kind='email' AND lower(m.normalized_value)=$4)) LIMIT 2`,
      [t, h.clientId || null, h.clientName, h.clientEmail]
    )
  ).rows;
  if (rows.length !== 1)
    return bad('Invoice ' + h.invoiceNumber + ' must identify exactly one active customer.');
  if (
    h.propertyId &&
    !(
      await db.query(
        'SELECT FROM properties WHERE tenant_id=$1 AND id=$2 AND client_id=$3 AND merged_into IS NULL',
        [t, h.propertyId, rows[0].id]
      )
    ).rowCount
  )
    return bad('Property and customer differ on invoice ' + h.invoiceNumber + '.');
  return rows[0].id;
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
  const parsed = parseInvoiceFile(input.csv),
    bytes = Buffer.from(input.csv),
    hash = createHash('sha256').update(bytes).digest(),
    asset = randomUUID();
  await financeTenant(db, t);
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
  const numbers = [...parsed.groups.keys()];
  if (
    (
      await db.query('SELECT FROM invoices WHERE tenant_id=$1 AND number=ANY($2::text[]) LIMIT 1', [
        t,
        numbers
      ])
    ).rowCount
  )
    return conflict('An invoice number in this file already exists.');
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
  for (const { header: h, lines } of parsed.groups.values()) {
    const client = await match(db, t, h);
    await issueInvoiceDocument(db, {
      tenantId: t,
      clientId: client,
      propertyId: h.propertyId || null,
      memberId: c.actor.memberId,
      importId: key,
      importNumber: h.invoiceNumber,
      publish: false,
      sourceKey: 'import/' + key + '/' + h.invoiceNumber,
      issuedOn: h.issuedOn,
      dueOn: h.dueOn,
      currency: h.currency,
      lines
    });
  }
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
    account = await financeTenant(db, t);
  const summary = (await db.query(selectSummary + ' AND i.id=$2 FOR UPDATE OF i', [t, key])).rows[0];
  if (!summary) return lost('Import unavailable.');
  if (summary.state === 'reverted') return summary;
  const docs = (
    await db.query(
      `SELECT i.id,i.revision,i.issue_entry_id,i.currency, i.state='issued' AND i.revision=1
 AND NOT EXISTS (SELECT FROM payment_attempts p WHERE (p.tenant_id,p.invoice_id)=(i.tenant_id,i.id))
 AND NOT EXISTS (SELECT FROM invoice_deliveries d WHERE (d.tenant_id,d.invoice_id)=(i.tenant_id,i.id))
 AND NOT EXISTS (SELECT FROM payment_allocations a WHERE(a.tenant_id,a.invoice_id)=(i.tenant_id,i.id))
 AND NOT EXISTS (SELECT FROM credit_applications a WHERE(a.tenant_id,a.invoice_id)=(i.tenant_id,i.id))
 AND NOT EXISTS (SELECT FROM referral_redemptions a WHERE(a.tenant_id,a.invoice_id)=(i.tenant_id,i.id)) AS untouched
 FROM invoices i WHERE i.tenant_id=$1 AND import_id=$2 ORDER BY i.id FOR UPDATE OF i`,
      [t, key]
    )
  ).rows;
  if (docs.length !== summary.documentCount || docs.some((d) => !d.untouched || !d.issue_entry_id))
    return conflict('A document in this import has been changed, delivered or used for payment.');
  for (const doc of docs) {
    const reversal = randomUUID();
    await db.query(
      `INSERT INTO journal_entries(tenant_id,id,document_key,event_type,idempotency_key,effective_on,currency,memo,created_by,reversal_of)
   VALUES($1,$2,$3,'invoice_import_reverted',$4,$5,$6,'Revert historical invoice import',$7,$8)`,
      [
        t,
        reversal,
        'invoice/' + doc.id,
        'import-revert/' + doc.id,
        account.today,
        doc.currency,
        c.actor.memberId,
        doc.issue_entry_id
      ]
    );
    await db.query(
      `INSERT INTO journal_lines(tenant_id,entry_id,sequence,account_id,client_id,job_id,debit_minor,credit_minor)
   SELECT tenant_id,$2,sequence,account_id,client_id,job_id,credit_minor,debit_minor FROM journal_lines WHERE tenant_id=$1 AND entry_id=$3`,
      [t, reversal, doc.issue_entry_id]
    );
    await db.query('UPDATE journal_entries SET posted=true WHERE tenant_id=$1 AND id=$2', [t, reversal]);
    await db.query("UPDATE invoices SET state='reverted',revision=revision+1 WHERE tenant_id=$1 AND id=$2", [
      t,
      doc.id
    ]);
    await db.query(
      `INSERT INTO invoice_changes(tenant_id,invoice_id,revision,reason,actor_id,entry_id,previous_state,new_state)
  VALUES($1,$2,$3,'Revert original CSV import',$4,$5,'issued','reverted')`,
      [t, doc.id, doc.revision + 1, c.actor.memberId, reversal]
    );
    await emitMoneyEvent(db, t, 'invoice.voided', 'invoice', doc.id, doc.revision + 1, {
      invoiceId: doc.id,
      journalId: reversal
    });
  }
  await db.query(
    "UPDATE invoice_imports SET state='reverted',reverted_at=now() WHERE tenant_id=$1 AND id=$2",
    [t, key]
  );
  await audit(db, c, key, 'invoices.import_reverted', { documents: docs.length });
  return (await db.query(selectSummary + ' AND i.id=$2', [t, key])).rows[0];
}
