import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { TeamActor } from './team.ts';
import { digest } from './intake-validation.ts';
import { parseTable, currencyMinor, csvDate, csvIssue, errorReportCsv, detectSource, mapHeaders } from './crm-file-formats.ts';
import { pricingAdmin, quoteUuid } from './pricebook.ts';
import { bad, bps, minor,signedMinor, quantityUnits, priceQuote, QuotePricingError } from './quote-pricing.ts';

const columns = [
  'quoteNumber',
  'clientId',
  'clientEmail',
  'clientName',
  'currency',
  'itemName',
  'description',
  'quantity',
  'unitPriceMinor',
  'unitCostMinor',
  'taxBps',
  'discountBps',
  'issuedAt',
  'status',
  'approvedAt'
] as const;

type Column = (typeof columns)[number];
type CsvRow = Partial<Record<Column, string>>;
interface Line {
  position: number;
  name: string;
  description: string | null;
  quantity: string;
  unitPriceMinor: string;
  unitCostMinor: string;
  taxBps: number;
  discountBps: number;
}
interface BatchQuote {
  number: string;
  clientId: string;
  currency: string;
  status: string;
  issuedAt: string | null;
  approvedAt: string | null;
  lines: Line[];
}
export interface ImportResult {
  transferId: string;
  status: string;
  quoteCount: number;
  rowCount: number;
}
function str(v: string | undefined, max: number, label: string) {
  const value = v?.trim();
  if (!value || value.length > max || value.includes('\0')) bad('Invalid ' + label + '.');
  return value;
}
function percentage(value: string | undefined) {
  if (!value) return 0;
  if (!/^\d{1,5}$/.test(value)) bad('Enter percentage rates as integer basis points.');
  return Number(bps(Number(value)));
}
function instant(value: string | undefined) {
  if (!value) return null;
  if (
    !/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2}))?$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    bad('Use an ISO date or date-time with timezone.');
  const iso = new Date(value).toISOString();
  if (value.length === 10 && iso.slice(0, 10) !== value) bad('Use a valid calendar date.');
  return iso;
}
export function parseQuoteCsv(csv: unknown, defaultCurrency = 'USD', raw?: string[][]): CsvRow[] {
  if (typeof csv !== 'string' || !csv.length) bad('Choose a nonempty CSV file.');
  let parsed: string[][];
  try {
    parsed = parseTable(csv.replace(/^\uFEFF/, ''), ',');
  } catch (e) {
    bad((e as Error).message);
  }
  const [headers, ...rows] = parsed;
  if (!headers || !rows.length) bad('Include a header and at least one quote.');
  if (raw) raw.push(...rows);
  const native = detectSource(headers, columns) === 'fieldwork';
  const head = mapHeaders(headers, columns, {
    quoteNumber: ['quote #', 'estimate number', 'estimate #'],
    clientName: ['customer name', 'client', 'customer'],
    clientEmail: ['email', 'customer email'],
    itemName: ['line item', 'product/service', 'service name', 'title'],
    unitPrice: ['price', 'rate'],
    total: ['quote total', 'estimate total', 'amount'],
    unitCost: ['cost'],
    issuedAt: ['issued date', 'quote date', 'estimate date'],
    approvedAt: ['approved date', 'accepted date'],
    quantity: ['qty']
  });
  if (
    new Set(head.filter(Boolean)).size !== head.filter(Boolean).length ||
    !head.includes('quoteNumber') ||
    !['clientId', 'clientName', 'clientEmail'].some((f) => head.includes(f)) ||
    !['total', 'unitPrice', 'unitPriceMinor'].some((f) => head.includes(f)) ||
    (native && !['currency', 'itemName', 'quantity'].every((f) => head.includes(f)))
  )
    bad('Missing, duplicate or unsupported quote, customer, item or price column.');
  return rows.map((values, index) => {
    try {
      if (values.length !== head.length) bad('Wrong number of columns.');
      const row = Object.fromEntries(head.flatMap((k, i) => (k ? [[k, values[i].trim()]] : [])));
      if (!native) row.currency ||= defaultCurrency;
      const digits = new Intl.NumberFormat('en', {
        style: 'currency',
        currency: row.currency
      }).resolvedOptions().maximumFractionDigits;
      if (row.total && !row.unitPrice && !row.unitPriceMinor) {
        if (row.quantity && Number(row.quantity) !== 1)
          bad('Supply a unit price for a quantity other than one.');
        row.unitPrice = row.total;
      }
      delete row.total;
      if ('unitPrice' in row) {
        row.unitPriceMinor = currencyMinor(row.unitPrice, digits);
        delete row.unitPrice;
      }
      if ('unitCost' in row) {
        row.unitCostMinor = currencyMinor(row.unitCost || '0', digits);
        delete row.unitCost;
      }
      if (!native) {
        row.itemName ||= row.description || 'Quote ' + row.quoteNumber;
        row.quantity ||= '1';
      }
      for (const key of ['issuedAt', 'approvedAt'])
        if (row[key] && !row[key].includes('T')) row[key] = csvDate(row[key]);
      if (row.status) {
        const status = row.status.toLowerCase().replaceAll(' ', '_');
        row.status =
          (
            { sent: 'awaiting_response', accepted: 'approved', declined: 'archived' } as Record<
              string,
              string
            >
          )[status] || status;
      }
      if (row.clientId) quoteUuid(row.clientId);
      return row as CsvRow;
    } catch (error) {
      const issue = csvIssue(index + 2, values, error);
      throw Object.assign(
        new QuotePricingError('INVALID_INPUT', 'Row ' + issue.rowNumber + ': ' + issue.error),
        { errors: [issue], errorReportCsv: errorReportCsv([issue]) }
      );
    }
  });
}
async function prepare(db: PoolClient, t: string, rows: CsvRow[], raw?: string[][]) {
  const identifiers = new Map<string, Set<string>>();
  function record(key: string, id: string) {
    const v = identifiers.get(key) ?? new Set<string>();
    v.add(id);
    identifiers.set(key, v);
  }
  const ids = new Set<string>(),
    names = new Set<string>(),
    emails = new Set<string>();
  for (const row of rows) {
    if (row.clientId) ids.add(quoteUuid(row.clientId));
    if (row.clientEmail) emails.add(row.clientEmail.toLowerCase());
    if (row.clientName) names.add(row.clientName.toLowerCase());
  }
  const clients = await db.query(
    `SELECT id,display_name FROM clients WHERE tenant_id=$1 AND archived_at IS NULL AND merged_into IS NULL
  AND (id=ANY($2::uuid[]) OR lower(display_name)=ANY($3::text[]))`,
    [t, [...ids], [...names]]
  );
  for (const c of clients.rows) {
    record('i' + c.id, c.id);
    record('n' + c.display_name.toLowerCase(), c.id);
  }
  const contacts = await db.query(
    `SELECT DISTINCT c.id,m.normalized_value FROM clients c JOIN contacts p ON(p.tenant_id,p.client_id)=(c.tenant_id,c.id)
  JOIN contact_methods m ON(m.tenant_id,m.contact_id)=(p.tenant_id,p.id) WHERE c.tenant_id=$1 AND c.archived_at IS NULL AND c.merged_into IS NULL
  AND m.kind='email' AND m.normalized_value=ANY($2::text[])`,
    [t, [...emails]]
  );
  for (const c of contacts.rows) record('e' + c.normalized_value, c.id);
  const groups = new Map<string, BatchQuote>(),
    resolved: string[] = [];
  for (const [index, row] of rows.entries()) {
    try {
      const keys = [
        row.clientId && 'i' + row.clientId.toLowerCase(),
        row.clientEmail && 'e' + row.clientEmail.toLowerCase(),
        row.clientName && 'n' + row.clientName.toLowerCase()
      ].filter((v): v is string => !!v);
      if (!keys.length) bad('Missing customer identifier at row ' + (index + 2) + '.');
      const matches = keys.map((k) => identifiers.get(k) ?? new Set<string>());
      const matching = [...matches[0]].filter((cid) => matches.every((set) => set.has(cid)));
      if (matching.length !== 1) bad('Customer match is missing or ambiguous at row ' + (index + 2) + '.');
      const clientId = matching[0],
        number = str(row.quoteNumber, 100, 'quote number'),
        currency = str(row.currency, 3, 'currency');
      if (!/^[A-Z]{3}$/.test(currency)) bad('Use a three-letter currency code.');
      const status = row.status || 'draft',
        issuedAt = instant(row.issuedAt),
        approvedAt = instant(row.approvedAt);
      if (
        !['draft', 'awaiting_response', 'approved', 'archived'].includes(status) ||
        (status === 'approved' && !approvedAt) ||
        (status !== 'approved' && approvedAt)
      )
        bad('Invalid historical quote status or approval date.');
      if (approvedAt && issuedAt && approvedAt < issuedAt) bad('Approval cannot precede issue.');
      const q = groups.get(number) ?? { number, clientId, currency, status, issuedAt, approvedAt, lines: [] };
      if (
        q.clientId !== clientId ||
        q.currency !== currency ||
        q.status !== status ||
        q.issuedAt !== issuedAt ||
        q.approvedAt !== approvedAt
      )
        bad('Rows for a quote must use matching customer, currency, status and dates.');
      if (q.lines.length === 100) bad('A quote supports at most 100 line items.');
      const line = {
        position: q.lines.length + 1,
        name: str(row.itemName, 500, 'line name'),
        description: row.description ? str(row.description, 5000, 'description') : null,
        quantity: row.quantity ?? '',
        unitPriceMinor: row.unitPriceMinor ?? '',
        unitCostMinor: row.unitCostMinor || '0',
        taxBps: percentage(row.taxBps),
        discountBps: percentage(row.discountBps)
      };
      quantityUnits(line.quantity);
      signedMinor(line.unitPriceMinor);
      minor(line.unitCostMinor);
      q.lines.push(line);
      groups.set(number, q);
      resolved.push(clientId);
    } catch (error) {
      if (!(error instanceof QuotePricingError)) throw error;
      const issue = csvIssue(index + 2, raw?.[index] ?? Object.values(row), error);
      throw Object.assign(new QuotePricingError(error.code, 'Row ' + issue.rowNumber + ': ' + issue.error), {
        errors: [issue],
        errorReportCsv: errorReportCsv([issue])
      });
    }
  }
  for (const q of groups.values()) priceQuote(q.lines.map((l) => ({ ...l, id: String(l.position) })));
  const existing = await db.query(
    'SELECT quote_number FROM quotes WHERE tenant_id=$1 AND quote_number=ANY($2::text[]) AND reverted_at IS NULL LIMIT 1',
    [t, [...groups.keys()]]
  );
  if (existing.rowCount)
    throw new QuotePricingError(
      'CONFLICT',
      'A quote already uses business number ' + existing.rows[0].quote_number + '.'
    );
  return { groups, resolved };
}

const summarySql = `SELECT id AS "transferId",status,(mapping->>'quoteCount')::int AS "quoteCount",(mapping->>'rowCount')::int AS "rowCount"
 FROM data_transfers WHERE tenant_id=$1 AND kind='quotes' AND direction='import'`;
async function lookup(db: PoolClient, t: string, id: string) {
  const row = (await db.query<ImportResult>(summarySql + ' AND id=$2 FOR UPDATE', [t, quoteUuid(id)]))
    .rows[0];
  if (!row) throw new QuotePricingError('NOT_FOUND', 'Quote import unavailable.');
  return row;
}
export async function quoteImportHistory(db: PoolClient, a: TeamActor) {
  await pricingAdmin(db, a, false);
  return (await db.query(summarySql + ' ORDER BY created_at DESC,id LIMIT 100', [a.tenantId])).rows;
}
export async function stageQuoteCsv(db: PoolClient, a: TeamActor, input: { commandId: string; csv: string }) {
  await pricingAdmin(db, a, true);
  const raw: string[][] = [];
  const id = quoteUuid(input.commandId),
    rows = parseQuoteCsv(input.csv,(await db.query('SELECT currency FROM tenants WHERE id=$1',[a.tenantId])).rows[0].currency,raw),
    hash = digest(input.csv);
  const prior = (
    await db.query(
      "SELECT content_sha256,actor_id FROM data_transfers WHERE tenant_id=$1 AND kind='quotes' AND id=$2",
      [a.tenantId, id]
    )
  ).rows[0];
  if (prior) {
    if (prior.actor_id !== a.memberId || !prior.content_sha256.equals(hash))
      throw new QuotePricingError('CONFLICT', 'Import ID was already used.');
    return lookup(db, a.tenantId, id);
  }
  const { groups, resolved } = await prepare(db, a.tenantId, rows,raw),
    meta = { quoteCount: groups.size, rowCount: rows.length };
  await db.query(
    `INSERT INTO data_transfers(tenant_id,id,actor_id,kind,direction,file_format,status,object_key,content_sha256,mapping,idempotency_key)
  VALUES($1,$2,$3,'quotes','import','csv','validated',$4,$5,$6,$7)`,
    [a.tenantId, id, a.memberId, 'quote-import/' + id, hash, JSON.stringify(meta), 'quote-import/' + id]
  );
  await db.query(
    `INSERT INTO data_transfer_rows(tenant_id,transfer_id,row_number,raw_values,undo_values)
 SELECT $1,$2,k::int,r->'raw',jsonb_build_object('clientId',r->>'clientId')
 FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY x(r,k)`,
    [a.tenantId, id, JSON.stringify(rows.map((raw, i) => ({ raw, clientId: resolved[i] })))]
  );
  return lookup(db, a.tenantId, id);
}
const fingerprint = `encode(sha256(convert_to(jsonb_build_array(to_jsonb(q),
 (SELECT jsonb_agg(CASE WHEN l.uses_document_tax THEN to_jsonb(l) ELSE to_jsonb(l)-'uses_document_tax' END ORDER BY l.position) FROM quote_lines l WHERE l.tenant_id=q.tenant_id AND l.quote_id=q.id))::text,'UTF8')),'hex')`;
export async function commitQuoteCsv(db: PoolClient, a: TeamActor, { transferId }: { transferId: string }) {
  await pricingAdmin(db, a, true);
  const t = a.tenantId,
    prior = await lookup(db, t, transferId);
  if (prior.status === 'committed') return prior;
  if (prior.status !== 'validated')
    throw new QuotePricingError('CONFLICT', 'Only validated imports may be committed.');
  const source = (
    await db.query<{ raw_values: CsvRow; cid: string }>(
      "SELECT raw_values,undo_values->>'clientId' cid FROM data_transfer_rows WHERE tenant_id=$1 AND transfer_id=$2 ORDER BY row_number",
      [t, transferId]
    )
  ).rows;
  const { groups, resolved } = await prepare(
    db,
    t,
    source.map((x) => x.raw_values)
  );
  if (resolved.some((v, i) => v !== source[i].cid))
    throw new QuotePricingError('CONFLICT', 'Customer matching changed since validation.');
  const data = [...groups.values()].map((q) => ({ ...q, id: randomUUID() }));
  await db.query(
    `INSERT INTO quotes(tenant_id,id,client_id,quote_number,currency,status,issued_at,approved_at,import_id)
 SELECT $1,v.id,v."clientId",v.number,v.currency,v.status,v."issuedAt",v."approvedAt",$2 FROM jsonb_to_recordset($3) v(id uuid,"clientId" uuid,number text,currency text,status text,"issuedAt" timestamptz,"approvedAt" timestamptz)`,
    [t, transferId, JSON.stringify(data)]
  );
  await db.query(
    `INSERT INTO quote_lines(tenant_id,quote_id,position,name,description,quantity,unit_price_minor,unit_cost_minor,tax_bps,discount_bps,uses_document_tax)
 SELECT $1,v.id,l.position,l.name,l.description,l.quantity,l."unitPriceMinor",l."unitCostMinor",l."taxBps",l."discountBps",false
 FROM jsonb_to_recordset($2) v(id uuid,lines jsonb) CROSS JOIN LATERAL jsonb_to_recordset(v.lines)
 l(position integer,name text,description text,quantity numeric,"unitPriceMinor" bigint,"unitCostMinor" bigint,"taxBps" integer,"discountBps" int)`,
    [t, JSON.stringify(data)]
  );
  await db.query(
    `WITH stamped AS MATERIALIZED (SELECT q.id,q.quote_number,q.revision,${fingerprint} AS hash FROM quotes q WHERE q.tenant_id=$1 AND q.import_id=$2)
 UPDATE data_transfer_rows r SET entity_kind='quote',entity_id=q.id,committed_revision=q.revision,undo_values=r.undo_values||jsonb_build_object('hash',q.hash)
 FROM stamped q WHERE r.tenant_id=$1 AND r.transfer_id=$2 AND q.quote_number=r.raw_values->>'quoteNumber'`,
    [t, transferId]
  );
  await db.query(
    "UPDATE data_transfers SET status='committed',committed_at=now() WHERE tenant_id=$1 AND id=$2",
    [t, transferId]
  );
  return lookup(db, t, transferId);
}
export async function cancelQuoteCsv(db: PoolClient, a: TeamActor, { transferId }: { transferId: string }) {
  await pricingAdmin(db, a, true);
  const prior = await lookup(db, a.tenantId, transferId);
  if (prior.status === 'cancelled') return prior;
  if (prior.status !== 'validated')
    throw new QuotePricingError('CONFLICT', 'Only an uncommitted import may be cancelled.');
  await db.query("UPDATE data_transfers SET status='cancelled' WHERE tenant_id=$1 AND id=$2", [
    a.tenantId,
    transferId
  ]);
  return lookup(db, a.tenantId, transferId);
}
export async function revertQuoteCsv(db: PoolClient, a: TeamActor, { transferId }: { transferId: string }) {
  await pricingAdmin(db, a, true);
  const t = a.tenantId,
    prior = await lookup(db, t, transferId);
  if (prior.status === 'reverted') return prior;
  if (prior.status !== 'committed')
    throw new QuotePricingError('CONFLICT', 'Only a committed import may be reverted.');
  const locked = (
    await db.query('SELECT id FROM quotes WHERE tenant_id=$1 AND import_id=$2 ORDER BY id FOR UPDATE', [
      t,
      transferId
    ])
  ).rowCount;
  if (locked !== prior.quoteCount)
    throw new QuotePricingError('CONFLICT', 'An imported quote has been removed.');
  const changed = await db.query(
    `WITH fingerprinted AS MATERIALIZED (SELECT q.id,q.revision,${fingerprint} AS hash FROM quotes q WHERE q.tenant_id=$1 AND q.import_id=$2)
 SELECT 1 FROM fingerprinted f WHERE NOT EXISTS(SELECT FROM data_transfer_rows r WHERE r.tenant_id=$1 AND r.transfer_id=$2 AND r.entity_id=f.id
     AND r.committed_revision=f.revision AND r.undo_values->>'hash'=f.hash)
 OR EXISTS(SELECT FROM quote_revisions r WHERE r.tenant_id=$1 AND r.quote_id=f.id)
 OR EXISTS(SELECT FROM quote_sections s WHERE s.tenant_id=$1 AND s.quote_id=f.id)
 OR EXISTS(SELECT FROM payment_attempts p WHERE p.tenant_id=$1 AND p.quote_id=f.id)
 OR EXISTS(SELECT FROM jobs j WHERE j.tenant_id=$1 AND j.quote_id=f.id)
 OR EXISTS(SELECT FROM pipeline_opportunities o JOIN pipeline_commands cmd ON cmd.tenant_id=o.tenant_id AND cmd.result->>'id'=o.id::text WHERE o.tenant_id=$1 AND o.quote_id=f.id)
 OR EXISTS(SELECT FROM quote_review_snapshots r WHERE r.tenant_id=$1 AND r.quote_id=f.id)
 OR EXISTS(SELECT FROM quote_payment_options r WHERE r.tenant_id=$1 AND r.quote_id=f.id)
 OR EXISTS(SELECT FROM custom_field_values r WHERE r.tenant_id=$1 AND r.quote_id=f.id)
 OR EXISTS(SELECT FROM custom_field_copies r WHERE r.tenant_id=$1 AND r.quote_id=f.id)
 OR EXISTS(SELECT FROM progress_contracts r WHERE r.tenant_id=$1 AND r.quote_id=f.id)
 OR EXISTS(SELECT FROM client_credits r WHERE r.tenant_id=$1 AND r.quote_id=f.id)
 OR EXISTS(SELECT FROM document_tax_overrides r WHERE r.tenant_id=$1 AND r.quote_id=f.id AND r.explicit_choice)
 OR EXISTS(SELECT FROM communication_messages r WHERE r.tenant_id=$1 AND r.quote_id=f.id)
 OR EXISTS(SELECT FROM automation_executions r WHERE r.tenant_id=$1 AND r.quote_id=f.id)
 OR EXISTS(SELECT FROM ai_draft_proposals r WHERE r.tenant_id=$1 AND r.quote_id=f.id)
 OR EXISTS(SELECT FROM partner_envelopes r WHERE r.tenant_id=$1 AND r.quote_id=f.id)
 OR EXISTS(SELECT FROM quote_asset_links r WHERE r.tenant_id=$1 AND r.quote_id=f.id) LIMIT 1`,
    [t, transferId]
  );
  if (changed.rowCount)
    throw new QuotePricingError(
      'CONFLICT',
      'An imported quote changed or was used. The entire batch was retained.'
    );
  await db.query(
    "UPDATE quotes SET reverted_at=now(),revision=revision+1,status='archived',loss_reason='Import reverted' WHERE tenant_id=$1 AND import_id=$2",
    [t, transferId]
  );
  await db.query("UPDATE data_transfers SET status='reverted' WHERE tenant_id=$1 AND id=$2", [t, transferId]);
  return lookup(db, t, transferId);
}
