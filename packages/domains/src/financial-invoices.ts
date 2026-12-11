import { computeActiveMemberDiscount } from './membership-discounts.ts';
import { memberSavings, commercialDiscounts} from './quote-pricing.ts';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  bad,
  conflict,
  day,
  emitMoneyEvent,
  financeTenant,
  fingerprint,
  id,
  lost,
  money,
  note,
  postJournal,
  type Posting,
} from './financial-ledger.ts';

export interface InvoiceLine {
  catalogItemId?:string | null;
  description: string;
  quantity: string;
  unitPriceMinor: string;
  importedLineTotalMinor?: string;
  taxable: boolean;
  taxRateBps?: number;
  unitCostMinor?: string;
  discountMinor?: string;
  discountBps?: number;
}
export interface IssueInput {
  businessUnitId?: string | null;
  projectBilling?: 'progress' | 'release';
  appliedTerm?: {id:string|null;label:string};
  draftOnly?: boolean;
  consolidatedJobIds?: string[];
  lineJobIds?: string[];
  importId?: string | null;
  importNumber?: string;
  publish?: boolean;
  tenantId: string;
  clientId: string;
  propertyId?: string | null;
  jobId?: string | null;
  memberId?: string | null;
  visitId?: string | null;
  sourceKey: string;
  issuedOn: string;
  dueOn: string;
  currency: string;
  lines: InvoiceLine[];
  taxProfileId?: string | null;
  taxSnapshot?: {id:string|null; discount_order:string; rates:TaxRate[]};
  discountMinor?: string;
  discountBps?: number;
  allowPartial?: boolean;
  allowCard?: boolean;
  allowAch?: boolean;
  billingScheduleId?: string | null;
  cycleOn?: string | null;
  progressStageId?: string | null;
  replacesInvoiceId?: string;
}
export interface InvoiceSummary {
  revision: number;
  dueOn: string;
  pastDue: boolean;
  id: string;
  number: string;
  clientId: string;
  propertyId: string | null;
  currency: string;
  totalMinor: string;
  outstandingMinor: string;
  reservedMinor: string;
  availableMinor: string;
  state: string;
  allowCard: boolean;
  allowAch: boolean;
  allowPartial: boolean;
  isProgress: boolean;
}
const invoiceFields = `i.id,i.number,i.revision,to_char(i.due_on,'YYYY-MM-DD') AS "dueOn",(i.state='issued' AND i.due_on < (SELECT (now() AT TIME ZONE timezone)::date FROM tenants WHERE id=i.tenant_id)) AS "pastDue",i.client_id AS "clientId",i.property_id AS "propertyId",i.currency,i.total_minor::text AS "totalMinor",bal.due::text AS "outstandingMinor",hold.reserved::text AS "reservedMinor",greatest(0,bal.due-hold.reserved)::text AS "availableMinor",i.state,i.allow_card AS "allowCard",i.allow_ach AS "allowAch",(i.allow_customer_partial AND i.progress_stage_id IS NULL) AS "allowPartial",(i.progress_stage_id IS NOT NULL) AS "isProgress"`;
const invoiceColumns = `SELECT ${invoiceFields}
 FROM invoices i CROSS JOIN LATERAL(SELECT CASE WHEN i.state IN('void','written_off','reverted') THEN 0 ELSE invoice_unallocated(i.tenant_id,i.id) END due) bal CROSS JOIN LATERAL(SELECT coalesce(sum(a.principal_minor),0) reserved FROM payment_attempts a WHERE a.tenant_id=i.tenant_id AND a.invoice_id=i.id AND (a.reservation_kind IS NOT NULL OR a.channel IN('tap','reader')) AND a.state IN('created','requires_action','processing')) hold WHERE i.tenant_id=$1 AND i.id=$2`;
export async function readInvoiceMoney(db: PoolClient, t: string, key: string): Promise<InvoiceSummary> {
  return (await db.query<InvoiceSummary>(invoiceColumns, [t, id(key)])).rows[0] ?? lost('Invoice unavailable.');
}
/** The caller supplies only invoice IDs that passed record scope and pricing policy. */
export async function readInvoiceMoneyBatch(db: PoolClient, tenantId: string, invoiceIds: string[]) {
  const byId = new Map<string, InvoiceSummary>();
  if (!invoiceIds.length) return byId;
  const { rows } = await db.query<InvoiceSummary>(
    `
    WITH reservations AS (
      SELECT invoice_id, sum(principal_minor) AS amount FROM payment_attempts
      WHERE tenant_id=$1 AND invoice_id=ANY($2::uuid[]) AND state IN ('created','requires_action','processing')
        AND (reservation_kind IS NOT NULL OR channel IN ('tap','reader')) GROUP BY invoice_id
    )
    SELECT ${invoiceFields} FROM fsm.invoice_balance_projection($1,NULL,NULL,NULL,NULL,$2::uuid[]) p
    JOIN invoices i ON i.tenant_id=$1 AND i.id=p.invoice_id
    LEFT JOIN reservations r ON r.invoice_id=i.id
    CROSS JOIN LATERAL (SELECT p.outstanding_minor AS due) bal
    CROSS JOIN LATERAL (SELECT coalesce(r.amount,0) AS reserved) hold`,
    [tenantId, invoiceIds],
  );
  for (const row of rows) byId.set(row.id, row);
  if (byId.size !== invoiceIds.length) return lost('Invoice unavailable.');
  return byId;
}
function scaled(raw: string, places: number, positive = false) {
  if (typeof raw !== 'string' || !new RegExp('^\\d{1,18}(?:\\.\\d{1,' + places + '})?$').test(raw))
    return bad('Invalid decimal quantity or unit amount.');
  const [n, d = ''] = raw.split('.'),
    value = BigInt(n) * 10n ** BigInt(places) + BigInt(d.padEnd(places, '0'));
  if (positive && value <= 0n) return bad('Quantity must be positive.');
  return value;
}
const rounded = (n: bigint, d: bigint) => n<0n ? -((-n+d/2n)/d) : (n+d/2n)/d;
interface TaxRate {
  id: string | null;
  name: string;
  rate: string;
}
export async function priceInvoice(db: PoolClient, i: IssueInput) {
  if (!Array.isArray(i.lines) || !i.lines.length || i.lines.length > 1000)
    return bad('An invoice requires 1–1,000 lines.');
  const t = i.tenantId,
    when = day(i.issuedOn);
  day(i.dueOn);
  if (i.dueOn < when) return bad('Due date precedes invoice date.');
  const frozen = i.taxSnapshot ?? (!i.taxProfileId && i.jobId ? (await db.query(
    `SELECT o.tax_profile_id AS id,o.discount_order,
       CASE WHEN j.quote_id IS NULL AND o.tax_profile_id IS NOT NULL THEN fsm.tax_rates_on(o.tenant_id,o.tax_profile_id,$3::date)
            ELSE o.effective_rates END AS rates
     FROM document_tax_overrides o JOIN jobs j ON(j.tenant_id,j.id)=(o.tenant_id,o.job_id)
     WHERE o.tenant_id=$1 AND o.job_id=$2`,
    [t,i.jobId,when]
  )).rows[0] : undefined);
  const tax = frozen ?? (
    await db.query(
      `SELECT id,discount_order FROM tax_profiles WHERE tenant_id=$1 AND retired_at IS NULL AND
 id=coalesce($2::uuid,(SELECT tax_profile_id FROM property_tax_settings WHERE tenant_id=$1 AND property_id=$3),(SELECT id FROM tax_profiles WHERE tenant_id=$1 AND is_default AND retired_at IS NULL))`,
      [t, i.taxProfileId ?? null, i.propertyId ?? null]
    )
  ).rows[0];
  if (i.taxProfileId && !tax) return lost('Tax profile unavailable.');
  const rates: TaxRate[] = frozen ? frozen.rates : tax
    ? (
        await db.query<TaxRate>(
          'SELECT r.id,r.name,r.rate::text rate FROM tax_rates r JOIN tax_components c ON(c.tenant_id,c.tax_rate_id)=(r.tenant_id,r.id) WHERE c.tenant_id=$1 AND c.tax_profile_id=$2 AND r.effective_on<=$3 AND (r.retired_on IS NULL OR r.retired_on>$3) ORDER BY r.id',
          [t, tax.id, when]
        )
      ).rows
    : [];
  return priceInvoiceSnapshot(i, { id: tax?.id ?? null, discount_order: tax?.discount_order ?? 'proportional', rates });
}

/** Price an invoice against the resolved, dated tax configuration in its posting transaction. */
export function priceInvoiceSnapshot(i: IssueInput, tax: NonNullable<IssueInput['taxSnapshot']>) {
  const order = tax.discount_order, rates = tax.rates;
  const lines = i.lines.map((l) => {
    const description = note(l.description, 800);
    if (!description || typeof l.taxable !== 'boolean')
      return bad('Each invoice line needs a description and tax treatment.');
    const qty = scaled(l.quantity, 6, true),
      price = l.unitPriceMinor?.startsWith('-') ? -scaled(l.unitPriceMinor.slice(1),4) : scaled(l.unitPriceMinor, 4);
    if (l.unitCostMinor != null) scaled(l.unitCostMinor, 4);
    const gross =
        i.importId && l.importedLineTotalMinor !== undefined
          ? money(l.importedLineTotalMinor)
          : rounded(qty * price, 10000000000n),
      lineDiscount = money(l.discountMinor ?? '0');

    return {
      item: l,
      id: randomUUID(),
      description,
      gross,
      lineDiscount,
      base: gross - lineDiscount,
      global: 0n,
      tax: 0n,
      taxes: [] as { rate: TaxRate; amount: bigint }[],
    };
  });
  const documentTaxable = rates.some((r) => scaled(r.rate, 7) > 0n);
  const discounts=commercialDiscounts(lines.map(l=>({gross:l.gross,selected:true,
    exempt:!l.item.taxable || (l.item.taxRateBps == null ? !documentTaxable : l.item.taxRateBps === 0),
    lineBps:l.item.discountBps??0,fixed:l.lineDiscount})),
    {bps:i.discountBps??0,fixed:money(i.discountMinor??'0'),order:order==='proportional'?'proportional':'exempt_first'},bad);
  for (const [index,l] of lines.entries()) {
    l.lineDiscount=discounts[index]!.line; l.global=discounts[index]!.global;
    l.base=l.gross-l.lineDiscount;
  }
  const denominator = 10000000n;
  const jurisdictions = new Map<string, { line: typeof lines[number]; tax: {rate: TaxRate; amount: bigint}; remainder: bigint }[]>();
  for (const l of lines)
    if (l.item.taxable) {
      if (
        l.item.taxRateBps != null &&
        (!Number.isInteger(l.item.taxRateBps) || l.item.taxRateBps < 0 || l.item.taxRateBps > 10000)
      )
        return bad('Invalid line tax rate.');
      const exact =
        l.item.taxRateBps != null
          ? [
              {
                id: null,
                name: 'Line tax ' + l.item.taxRateBps / 100 + '%',
                rate: (l.item.taxRateBps / 10000).toFixed(4),
              },
            ]
          : rates;
      for (const r of exact) {
        const rate = scaled(r.rate, 7);
        const numerator = (l.base - l.global) * rate;
        // Floor even negative adjustments so all remainders are in [0, denominator).
        const remainder = ((numerator % denominator) + denominator) % denominator;
        const tax = {rate: r, amount: (numerator - remainder) / denominator};
        l.taxes.push(tax);
        const key = JSON.stringify([r.id, r.name, String(rate)]);
        const group = jurisdictions.get(key) ?? [];
        group.push({line: l, tax, remainder});
        jurisdictions.set(key, group);
      }
    }
  for (const group of jurisdictions.values()) {
    const floors = group.reduce((sum, row) => sum + row.tax.amount, 0n);
    const remainder = group.reduce((sum, row) => sum + row.remainder, 0n);
    const extra = rounded(floors * denominator + remainder, denominator) - floors;
    // Stable sort breaks ties in invoice line order.
    group.sort((a, b) => Number(b.remainder - a.remainder));
    for (const [index, row] of group.entries()) {
      if (BigInt(index) < extra) row.tax.amount++;
      row.line.tax += row.tax.amount;
    }
  }
  const subtotal = lines.reduce((a, l) => a + l.gross, 0n),
    discount = lines.reduce((a, l) => a + l.lineDiscount + l.global, 0n),
    taxes = lines.reduce((a, l) => a + l.tax, 0n),
    total = subtotal - discount + taxes;
  if (
    (total <= 0n && !i.progressStageId && !(i.projectBilling === 'progress' && total === 0n)) ||
    [subtotal, discount, taxes, total].some((sum) => sum > 999999999999999999n)
  )
    return bad('Invoice total must be a positive supported amount.');
  return {
    lines,
    subtotal,
    discount,
    tax: taxes,
    total,
    taxProfileId: tax.id ?? undefined,
    taxSnapshot: {id:tax?.id ?? null, discount_order:order, rates},
    order,
    fingerprint: fingerprint({ order, rates }).toString('hex'),
  };
}
export async function publishInvoiceToHub(db: PoolClient, t: string, invoiceId: string) {
  const row = (
    await db.query(
      `SELECT i.*,to_char(i.due_on,'YYYY-MM-DD') due,to_char(i.issued_on,'YYYY-MM-DD') issued FROM invoices i WHERE tenant_id=$1 AND id=$2`,
      [t, invoiceId]
    )
  ).rows[0];
  const lines = (
    await db.query(
      'SELECT description,quantity::text AS quantity,net_minor::text AS "totalMinor" FROM invoice_lines WHERE tenant_id=$1 AND invoice_id=$2 ORDER BY sequence',
      [t, invoiceId]
    )
  ).rows;
  const copy = {
    number: row.number,
    currency: row.currency,
    totalMinor: row.total_minor,
    subtotalMinor: row.subtotal_minor,
    discountMinor: row.discount_minor,
    taxMinor: row.tax_minor,
    issuedOn: row.issued,
    dueOn: row.due,
    lines,
  };
  await db.query(
    'INSERT INTO portal_invoice_presentations(tenant_id,invoice_id,revision,customer_copy) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
    [t, invoiceId, row.revision, JSON.stringify(copy)]
  );
  await db.query(
    `INSERT INTO invoice_deliveries(tenant_id,invoice_id,channel,recipient_ref,document_revision,kind,due_at,state,attempt_key)
 SELECT $1,$2,'portal',c.id::text,$4,'delivery',now(),'sent','hub/'||$2::uuid||'/'||c.id||'/'||$4::int FROM contacts c
 WHERE c.tenant_id=$1 AND c.client_id=$3 AND c.hub_access AND(c.billing_contact OR EXISTS(SELECT FROM property_contacts pc WHERE(pc.tenant_id,pc.contact_id,pc.property_id)=(c.tenant_id,c.id,$5) AND pc.billing_contact))
 AND fsm.invoice_property_scope($1,$2,c.id) ON CONFLICT DO NOTHING`,
    [t, invoiceId, row.client_id, row.revision, row.property_id]
  );
}
export async function issueInvoiceDocument(db: PoolClient, i: IssueInput): Promise<InvoiceSummary> {
  const t = i.tenantId,
    account = await financeTenant(db, t),
    hash = fingerprint(i),
    key = note(i.sourceKey, 240);
  if (!key) return bad('Missing invoice source key.');
  const prior = (
    await db.query('SELECT id,issue_hash FROM invoices WHERE tenant_id=$1 AND financial_source_key=$2', [
      t,
      key,
    ])
  ).rows[0];
  if (prior) {
    if (!prior.issue_hash.equals(hash)) return conflict('Invoice source was reused with different terms.');
    return readInvoiceMoney(db, t, prior.id);
  }
  if (!/^[A-Z]{3}$/.test(i.currency)) return bad('Invalid invoice currency.');
  if (
    !(
      await db.query(
        'SELECT FROM clients WHERE tenant_id=$1 AND id=$2 AND archived_at IS NULL AND merged_into IS NULL',
        [t, id(i.clientId)]
      )
    ).rowCount
  )
    return lost('Customer unavailable.');
  let standalonePricing=!i.jobId;
  if (i.jobId) {
    const j = (
      await db.query('SELECT quote_id,client_id,property_id,currency FROM jobs WHERE tenant_id=$1 AND id=$2', [
        t,
        id(i.jobId),
      ])
    ).rows[0];
    if (!j || j.client_id !== i.clientId || j.property_id !== i.propertyId || j.currency !== i.currency)
      return conflict('Invoice job or currency does not match its customer and property.');
    standalonePricing=!j.quote_id && i.sourceKey.startsWith('staff/');
  }
  if (i.consolidatedJobIds) {
    const all = i.consolidatedJobIds;
    if (
      i.jobId ||
      i.visitId ||
      i.progressStageId ||
      all.length < 2 ||
      all.length > 100 ||
      new Set(all).size !== all.length ||
      i.lineJobIds?.length !== i.lines.length ||
      i.lineJobIds.some((j) => !all.includes(j))
    )
      return bad('Invalid consolidated invoice sources.');
    const jobs = (
      await db.query(
        'SELECT id,client_id,currency FROM jobs WHERE tenant_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE',
        [t, all]
      )
    ).rows;
    if (jobs.length !== all.length || jobs.some((j) => j.client_id !== i.clientId || j.currency !== i.currency))
      return conflict('Consolidated jobs require the same customer and currency.');
  } else if (i.lineJobIds) return bad('Unknown invoice line source.');
  if (
    i.visitId &&
    !(
      await db.query('SELECT FROM visits WHERE tenant_id=$1 AND id=$2 AND job_id=$3', [
        t,
        id(i.visitId),
        i.jobId,
      ])
    ).rowCount
  )
    return lost('Invoice visit unavailable.');
  if (
    i.billingScheduleId &&
    !(
      await db.query('SELECT FROM billing_schedules WHERE tenant_id=$1 AND id=$2 AND job_id=$3', [
        t,
        i.billingScheduleId,
        i.jobId,
      ])
    ).rowCount
  )
    return lost('Billing schedule unavailable.');
  if (i.progressStageId && i.allowPartial)
    return bad('A progress invoice requires its full outstanding balance.');
  let priced = await priceInvoice(db, i);
  let appliedMembership: {membershipId:string;name:string|null;amountMinor:string} | null=null;
  // These other sources already carry the accepted, imported or previously issued terms.
  if (standalonePricing && !i.projectBilling && !i.progressStageId && !i.importId && !i.consolidatedJobIds && !i.replacesInvoiceId &&
      !i.sourceKey.startsWith('membership/') && !i.discountBps && !money(i.discountMinor ?? '0')) {
    const lines=i.lines.map((l,n)=>({...l,id:String(n)}));
    const rules=await computeActiveMemberDiscount(db,t,i.clientId,lines,i.currency);
    const saving=memberSavings(priced.lines.map((l,n)=>({id:String(n),gross:l.gross,eligible:!l.item.discountBps && !l.lineDiscount})),rules);
    if(saving.membershipId) {
      appliedMembership={membershipId:saving.membershipId,name:saving.memberName,amountMinor:saving.memberTotal.toString()};
      i={...i,lines:i.lines.map((l,n)=>saving.memberAmounts[n] ? {...l,discountMinor:saving.memberAmounts[n].toString()} : l)};
      priced=priceInvoiceSnapshot(i,priced.taxSnapshot);
    }
  }
  if (i.progressStageId) {
    const stage = (
      await db.query(
        `SELECT s.amount_minor,s.tax_snapshot,c.tax_profile_id,c.job_id FROM progress_stages s JOIN progress_contracts c ON(c.tenant_id,c.id)=(s.tenant_id,s.contract_id)
   WHERE s.tenant_id=$1 AND s.id=$2 AND (
     s.issued_at IS NULL AND $3::uuid IS NULL OR EXISTS(SELECT FROM invoices old
       WHERE old.tenant_id=s.tenant_id AND old.progress_stage_id=s.id AND old.id=$3 AND old.state='void')
   ) FOR UPDATE OF s`,
        [t, id(i.progressStageId), i.replacesInvoiceId ?? null]
      )
    ).rows[0];
    if (!stage || stage.job_id !== i.jobId || priced.lines.length !== 1 || priced.discount !== 0n)
      return conflict('Progress stage does not match the invoice.');
    const l = priced.lines[0];
    l.taxes = (stage.tax_snapshot as { id: string | null; name: string; rate: string; minor: string }[]).map(
      (x) => ({ rate: { id: x.id, name: x.name, rate: x.rate }, amount: BigInt(x.minor) })
    );
    l.tax = l.taxes.reduce((s, x) => s + x.amount, 0n);
    priced.tax = l.tax;
    priced.total = priced.subtotal + priced.tax;
    priced.taxProfileId = stage.tax_profile_id;
    if (priced.total.toString() !== stage.amount_minor)
      return conflict('Progress stage tax or amount changed.');
  }
  const invoice = randomUUID(),
    num = String(
      (
        await db.query(
          `INSERT INTO financial_document_sequences(tenant_id,last_invoice)
 SELECT $1,coalesce(max(substr(number,5)::bigint),0)+1 FROM invoices WHERE tenant_id=$1 AND number ~ '^INV-[0-9]{1,18}$'
 ON CONFLICT(tenant_id) DO UPDATE SET last_invoice=greatest(financial_document_sequences.last_invoice+1,excluded.last_invoice)
 RETURNING last_invoice AS number`,
          [t]
        )
      ).rows[0].number
    );
  const number = i.importId && i.importNumber ? note(i.importNumber, 100) : 'INV-' + num.padStart(6, '0');
  await db.query(
    `INSERT INTO invoices(tenant_id,id,number,client_id,property_id,progress_stage_id,state,currency,issued_on,due_on,tax_profile_id,discount_order,subtotal_minor,discount_minor,tax_minor,allow_card,allow_ach,allow_customer_partial,member_discount,financial_source_key,issue_hash,created_by,billing_schedule_id,billing_cycle_on,import_id,billing_terms_id,applied_term_label,replaces_invoice_id,business_unit_id)
 VALUES($1,$2,$3,$4,$5,$6,'draft',$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$27,$18,$19,$20,$21,$22,$23,$24,$25,$26,
   coalesce($29::uuid,(SELECT (array_agg(DISTINCT j.business_unit_id))[1] FROM jobs j WHERE j.tenant_id=$1 AND j.id=ANY($28::uuid[])
    HAVING count(DISTINCT j.business_unit_id)=1 AND count(j.business_unit_id)=count(*))))`,
    [
      t,
      invoice,
      number,
      i.clientId,
      i.propertyId ?? null,
      i.progressStageId ?? null,
      i.currency,
      i.issuedOn,
      i.dueOn,
      priced.taxProfileId ?? null,
      priced.order,
      priced.subtotal.toString(),
      priced.discount.toString(),
      priced.tax.toString(),
      i.allowCard ?? true,
      i.allowAch ?? false,
      i.allowPartial ?? false,
      key,
      hash,
      i.memberId ?? null,
      i.billingScheduleId ?? null,
      i.cycleOn ?? null,
      i.importId ?? null,
      i.appliedTerm?.id ?? null, i.appliedTerm?.label ?? null, i.replacesInvoiceId ?? null, appliedMembership ? JSON.stringify(appliedMembership) : null,
      i.consolidatedJobIds ?? (i.jobId ? [i.jobId] : []),
      i.businessUnitId ?? null,
    ]
  );
  for (const source of i.consolidatedJobIds ?? (i.jobId ? [i.jobId] : []))
    await db.query(
      'INSERT INTO invoice_sources(tenant_id,invoice_id,job_id,tax_fingerprint,visit_id) VALUES($1,$2,$3,$4,$5)',
      [t, invoice, source, priced.fingerprint, i.visitId ?? null]
    );
  for (const [n, line] of priced.lines.entries()) {
    await db.query(
      'INSERT INTO invoice_lines(tenant_id,id,invoice_id,sequence,description,quantity,unit_price_minor,unit_cost_minor,taxable,net_minor,job_id,fixed_tax_bps,catalog_item_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)',
      [
        t,
        line.id,
        invoice,
        n + 1,
        line.description,
        line.item.quantity,
        line.item.unitPriceMinor,
        line.item.unitCostMinor ?? null,
        line.item.taxable,
        (line.base - line.global).toString(),
        i.lineJobIds?.[n] ?? i.jobId ?? null,
        line.item.taxRateBps ?? null,
        line.item.catalogItemId ?? null,
      ]
    );
    for (const [label, q] of [
      ['Line discount', line.lineDiscount],
      ['Invoice discount allocation', line.global],
    ] as const)
      if (q > 0n) {
        const rate = label === 'Line discount' ? line.item.discountBps : i.discountBps;
        await db.query(
          'INSERT INTO invoice_discounts(tenant_id,invoice_id,invoice_line_id,description,fixed_minor,basis_points,applied_minor) VALUES($1,$2,$3,$4,$5,$6,$7)',
          [t,invoice,line.id,label,rate?null:q.toString(),rate||null,q.toString()]
        );
      }
    for (const x of line.taxes)
      await db.query(
        'INSERT INTO invoice_tax_lines(tenant_id,invoice_id,invoice_line_id,rate_id,label,rate_snapshot,tax_base_minor,tax_minor) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
        [
          t,
          invoice,
          line.id,
          x.rate.id,
          x.rate.name,
          x.rate.rate,
          (line.base - line.global).toString(),
          x.amount.toString(),
        ]
      );
  }
  if (i.draftOnly) return readInvoiceMoney(db, t, invoice);
  return postInvoiceDraft(db, t, invoice, i.memberId ?? null, i.publish !== false, i.projectBilling);
}
export function invoiceSalePostings(net: bigint, gross: bigint, discounts: bigint[], taxes: bigint[]) {
  return [
    { account: 'accounts_receivable' as const, amount: net + taxes.reduce((a, b) => a + b, 0n) },
    { account: 'sales_revenue' as const, amount: -gross },
    ...discounts.map(amount => ({ account: 'sales_discounts' as const, amount })),
    ...taxes.map(amount => ({ account: 'sales_tax_payable' as const, amount: -amount }))
  ];
}
/** Issuance always uses the saved commercial, tax and job snapshots, including a batch-created draft. */
export async function postInvoiceDraft(
  db: PoolClient,
  t: string,
  invoice: string,
  member: string | null,
  publish = true,
  projectBilling?: IssueInput['projectBilling']
) {
  await financeTenant(db, t);
  const row = (
    await db.query(
      "SELECT i.client_id,i.number,i.state,i.currency,i.financial_source_key,to_char(i.issued_on,'YYYY-MM-DD') AS issued,EXISTS(SELECT FROM progress_stages s WHERE(s.tenant_id,s.id)=(i.tenant_id,i.progress_stage_id) AND s.target_credit_id IS NOT NULL) AS collected_deposit FROM invoices i WHERE i.tenant_id=$1 AND i.id=$2 FOR UPDATE OF i",
      [t, invoice]
    )
  ).rows[0];
  if (!row) return lost('Invoice unavailable.');
  if (row.state === 'issued' || row.state === 'paid') return readInvoiceMoney(db, t, invoice);
  if (row.state !== 'draft') return conflict('Only a draft can be issued.');
  const items = (
    await db.query(
      `SELECT l.job_id,round(l.quantity*l.unit_price_minor)::text gross,l.net_minor::text net,
  COALESCE((SELECT jsonb_agg(d.applied_minor::text ORDER BY d.id) FROM invoice_discounts d WHERE(d.tenant_id,d.invoice_line_id)=(l.tenant_id,l.id)),'[]'::jsonb) discounts,
  COALESCE((SELECT jsonb_agg(tax.tax_minor::text ORDER BY tax.id) FROM invoice_tax_lines tax WHERE(tax.tenant_id,tax.invoice_line_id)=(l.tenant_id,l.id)),'[]'::jsonb) taxes
  FROM invoice_lines l WHERE l.tenant_id=$1 AND l.invoice_id=$2 ORDER BY l.sequence`,
      [t, invoice]
    )
  ).rows;
  const entry = await postJournal(db, {
    tenantId: t,
    key: 'invoice/' + invoice,
    document: 'invoice/' + invoice,
    event: 'invoice.issued',
    date: row.issued,
    currency: row.currency,
    memo: row.number,
    actor: member,
    lines: items.flatMap<Posting>((l) => {
      const dims = { clientId: row.client_id, jobId: l.job_id },
        taxes: bigint[] = l.taxes.map(BigInt),
        discounts: bigint[] = l.discounts.map(BigInt);
      // The draw's negative holdback line is posted separately against retainage AR.
      if (projectBilling === 'progress' && BigInt(l.net) < 0n) return [];
      if (projectBilling === 'release') return [
        { ...dims, account: 'accounts_receivable' as const, amount: BigInt(l.net) },
        { ...dims, account: 'retainage_receivable' as const, amount: -BigInt(l.net) },
      ];
      return invoiceSalePostings(BigInt(l.net), BigInt(l.gross), discounts, taxes)
        .map(posting => ({ ...dims, ...posting }));
    }),
  });
  await db.query("UPDATE invoices SET state='issued',issue_entry_id=$3 WHERE tenant_id=$1 AND id=$2", [
    t,
    invoice,
    entry,
  ]);
  await db.query(
    "INSERT INTO invoice_changes(tenant_id,invoice_id,revision,reason,actor_id,entry_id,previous_state,new_state) VALUES($1,$2,1,'Issued invoice',$3,$4,'draft','issued')",
    [t, invoice, member, entry]
  );
  if (publish) await publishInvoiceToHub(db, t, invoice);
  await emitMoneyEvent(db, t, 'invoice.issued', 'invoice', invoice, 1, {
    invoiceId: invoice,
    revision: 1,
    journalId: entry,
  });
  if (!row.collected_deposit) {
    const { applyAutomaticReferral } = await import('./retention-rewards.ts');
    await applyAutomaticReferral(db, {
      tenantId: t,
      invoiceId: invoice,
      clientId: row.client_id,
      memberId: member,
      eligibleManualReferral: member !== null && /^(staff|stage)\//.test(row.financial_source_key ?? ''),
      issuedOn: row.issued,
      currency: row.currency,
    });
  }
  return readInvoiceMoney(db, t, invoice);
}
