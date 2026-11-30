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
} from './financial-ledger.ts';

export interface InvoiceLine {
  description: string;
  quantity: string;
  unitPriceMinor: string;
  importedLineTotalMinor?: string;
  taxable: boolean;
  taxRateBps?: number;
  unitCostMinor?: string;
  discountMinor?: string;
}
export interface IssueInput {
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
  discountMinor?: string;
  allowPartial?: boolean;
  allowCard?: boolean;
  allowAch?: boolean;
  billingScheduleId?: string | null;
  cycleOn?: string | null;
  progressStageId?: string | null;
}
export interface InvoiceSummary {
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
const invoiceColumns = `SELECT i.id,i.number,i.client_id AS "clientId",i.property_id AS "propertyId",i.currency,i.total_minor::text AS "totalMinor",bal.due::text AS "outstandingMinor",hold.reserved::text AS "reservedMinor",greatest(0,bal.due-hold.reserved)::text AS "availableMinor",i.state,i.allow_card AS "allowCard",i.allow_ach AS "allowAch",(i.allow_customer_partial AND i.progress_stage_id IS NULL) AS "allowPartial",(i.progress_stage_id IS NOT NULL) AS "isProgress"
 FROM invoices i CROSS JOIN LATERAL(SELECT invoice_unallocated(i.tenant_id,i.id) due) bal CROSS JOIN LATERAL(SELECT coalesce(sum(a.principal_minor),0) reserved FROM payment_attempts a WHERE a.tenant_id=i.tenant_id AND a.invoice_id=i.id AND (a.reservation_kind IS NOT NULL OR a.channel IN('tap','reader')) AND a.state IN('created','requires_action','processing')) hold WHERE i.tenant_id=$1 AND i.id=$2`;
export async function readInvoiceMoney(db: PoolClient, t: string, key: string): Promise<InvoiceSummary> {
  return (await db.query<InvoiceSummary>(invoiceColumns, [t, id(key)])).rows[0] ?? lost('Invoice unavailable.');
}
function scaled(raw: string, places: number, positive = false) {
  if (typeof raw !== 'string' || !new RegExp('^\\d{1,18}(?:\\.\\d{1,' + places + '})?$').test(raw))
    return bad('Invalid decimal quantity or unit amount.');
  const [n, d = ''] = raw.split('.'),
    value = BigInt(n) * 10n ** BigInt(places) + BigInt(d.padEnd(places, '0'));
  if (positive && value <= 0n) return bad('Quantity must be positive.');
  return value;
}
const rounded = (n: bigint, d: bigint) => (n + d / 2n) / d;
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
  const tax = (
    await db.query(
      `SELECT id,discount_order FROM tax_profiles WHERE tenant_id=$1 AND retired_at IS NULL AND
 id=coalesce($2::uuid,(SELECT tax_profile_id FROM property_tax_settings WHERE tenant_id=$1 AND property_id=$3),(SELECT id FROM tax_profiles WHERE tenant_id=$1 AND is_default AND retired_at IS NULL))`,
      [t, i.taxProfileId ?? null, i.propertyId ?? null]
    )
  ).rows[0];
  if (i.taxProfileId && !tax) return lost('Tax profile unavailable.');
  const order = tax?.discount_order ?? 'exempt_first';
  const rates = tax
    ? (
        await db.query<TaxRate>(
          'SELECT r.id,r.name,r.rate::text rate FROM tax_rates r JOIN tax_components c ON(c.tenant_id,c.tax_rate_id)=(r.tenant_id,r.id) WHERE c.tenant_id=$1 AND c.tax_profile_id=$2 AND r.effective_on<=$3 AND (r.retired_on IS NULL OR r.retired_on>$3) ORDER BY r.id',
          [t, tax.id, when]
        )
      ).rows
    : [];
  const lines = i.lines.map((l) => {
    const description = note(l.description, 800);
    if (!description || typeof l.taxable !== 'boolean')
      return bad('Each invoice line needs a description and tax treatment.');
    const qty = scaled(l.quantity, 6, true),
      price = scaled(l.unitPriceMinor, 4);
    if (l.unitCostMinor != null) scaled(l.unitCostMinor, 4);
    const gross = i.importId && l.importedLineTotalMinor !== undefined ? money(l.importedLineTotalMinor) : rounded(qty * price, 10000000000n),
      lineDiscount = money(l.discountMinor ?? '0');
    if (lineDiscount > gross) return bad('Line discount exceeds its gross amount.');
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
  const requested = money(i.discountMinor ?? '0'),
    available = lines.reduce((s, l) => s + l.base, 0n);
  if (requested > available) return bad('Invoice discount exceeds remaining line values.');
  function allocate(selected: typeof lines, target: bigint) {
    const sum = selected.reduce((s, l) => s + l.base, 0n);
    if (!sum) return 0n;
    const part = target < sum ? target : sum;
    const shares = selected.map((l, n) => ({
      l,
      n,
      whole: (part * l.base) / sum,
      remainder: (part * l.base) % sum,
    }));
    let rest = part - shares.reduce((s, x) => s + x.whole, 0n);
    for (const x of shares.sort((a, b) =>
      a.remainder === b.remainder ? a.n - b.n : a.remainder > b.remainder ? -1 : 1
    )) {
      x.l.global = x.whole + (rest > 0n ? 1n : 0n);
      if (rest > 0n) rest--;
    }
    return part;
  }
  if (order === 'exempt_first') {
    const applied = allocate(
      lines.filter((l) => !l.item.taxable),
      requested
    );
    allocate(
      lines.filter((l) => l.item.taxable),
      requested - applied
    );
  } else allocate(lines, requested);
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
        const value = rounded((l.base - l.global) * scaled(r.rate, 7), 10000000n);
        l.taxes.push({ rate: r, amount: value });
        l.tax += value;
      }
    }
  const subtotal = lines.reduce((a, l) => a + l.gross, 0n),
    discount = lines.reduce((a, l) => a + l.lineDiscount + l.global, 0n),
    taxes = lines.reduce((a, l) => a + l.tax, 0n),
    total = subtotal - discount + taxes;
  if (
    (total <= 0n && !i.progressStageId) ||
    [subtotal, discount, taxes, total].some((sum) => sum > 999999999999999999n)
  )
    return bad('Invoice total must be a positive supported amount.');
  return {
    lines,
    subtotal,
    discount,
    tax: taxes,
    total,
    taxProfileId: tax?.id as string | undefined,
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
 AND($5::uuid IS NULL OR NOT EXISTS(SELECT FROM property_contacts pc WHERE(pc.tenant_id,pc.contact_id)=(c.tenant_id,c.id)) OR EXISTS(SELECT FROM property_contacts pc WHERE(pc.tenant_id,pc.contact_id,pc.property_id)=(c.tenant_id,c.id,$5))) ON CONFLICT DO NOTHING`,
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
  if (i.jobId) {
    const j = (
      await db.query('SELECT client_id,property_id,currency FROM jobs WHERE tenant_id=$1 AND id=$2', [
        t,
        id(i.jobId),
      ])
    ).rows[0];
    if (!j || j.client_id !== i.clientId || j.property_id !== i.propertyId || j.currency !== i.currency)
      return conflict('Invoice job or currency does not match its customer and property.');
  }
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
  const priced = await priceInvoice(db, i);
  if (i.progressStageId) {
    const stage = (
      await db.query(
        `SELECT s.amount_minor,s.tax_snapshot,c.tax_profile_id,c.job_id FROM progress_stages s JOIN progress_contracts c ON(c.tenant_id,c.id)=(s.tenant_id,s.contract_id)
   WHERE s.tenant_id=$1 AND s.id=$2 AND s.issued_at IS NULL FOR UPDATE OF s`,
        [t, id(i.progressStageId)]
      )
    ).rows[0];
    if (!stage || stage.job_id !== i.jobId || priced.lines.length !== 1 || priced.discount !== 0n)
      return conflict('Progress stage does not match the invoice.');
    const l = priced.lines[0];
    l.taxes = (stage.tax_snapshot as { id: string | null; name: string; rate: string; minor: string }[]).map(
      (x) => ({ rate: { id: x.id, name: x.name, rate: x.rate }, amount: money(x.minor) })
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
  const number = i.importId && i.importNumber ? note(i.importNumber,100) : 'INV-' + num.padStart(6, '0');
  await db.query(
    `INSERT INTO invoices(tenant_id,id,number,client_id,property_id,progress_stage_id,state,currency,issued_on,due_on,tax_profile_id,discount_order,subtotal_minor,discount_minor,tax_minor,allow_card,allow_ach,allow_customer_partial,financial_source_key,issue_hash,created_by,billing_schedule_id,billing_cycle_on,import_id)
 VALUES($1,$2,$3,$4,$5,$6,'draft',$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)`,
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
    ]
  );
  if (i.jobId)
    await db.query(
      'INSERT INTO invoice_sources(tenant_id,invoice_id,job_id,tax_fingerprint,visit_id) VALUES($1,$2,$3,$4,$5)',
      [t, invoice, i.jobId, priced.fingerprint, i.visitId ?? null]
    );
  for (const [n, line] of priced.lines.entries()) {
    await db.query(
      'INSERT INTO invoice_lines(tenant_id,id,invoice_id,sequence,description,quantity,unit_price_minor,unit_cost_minor,taxable,net_minor,job_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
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
        i.jobId ?? null,
      ]
    );
    for (const [label, q] of [
      ['Line discount', line.lineDiscount],
      ['Invoice discount allocation', line.global],
    ] as const)
      if (q > 0n)
        await db.query(
          'INSERT INTO invoice_discounts(tenant_id,invoice_id,invoice_line_id,description,fixed_minor,applied_minor) VALUES($1,$2,$3,$4,$5,$5)',
          [t, invoice, line.id, label, q.toString()]
        );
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
  const dims = { clientId: i.clientId, jobId: i.jobId },
    entry = await postJournal(db, {
      tenantId: t,
      key: 'invoice/' + invoice,
      document: 'invoice/' + invoice,
      event: 'invoice.issued',
      date: i.issuedOn,
      currency: i.currency,
      memo: number,
      actor: i.memberId,
      lines: [
        { ...dims, account: 'accounts_receivable', amount: priced.total },
        { ...dims, account: 'sales_revenue', amount: -priced.subtotal },
        ...priced.lines.flatMap((line) =>
          [line.lineDiscount, line.global].map((amount) => ({
            ...dims,
            account: 'sales_discounts' as const,
            amount,
          }))
        ),
        ...priced.lines.flatMap((line) =>
          line.taxes.map((part) => ({ ...dims, account: 'sales_tax_payable' as const, amount: -part.amount }))
        ),
      ],
    });
  await db.query("UPDATE invoices SET state='issued',issue_entry_id=$3 WHERE tenant_id=$1 AND id=$2", [
    t,
    invoice,
    entry,
  ]);
  await db.query(
    "INSERT INTO invoice_changes(tenant_id,invoice_id,revision,reason,actor_id,entry_id,previous_state,new_state) VALUES($1,$2,1,'Issued invoice',$3,$4,'draft','issued')",
    [t, invoice, i.memberId ?? null, entry]
  );
  if (i.publish !== false) await publishInvoiceToHub(db, t, invoice);
  await emitMoneyEvent(db, t, 'invoice.issued', 'invoice', invoice, 1, {
    invoiceId: invoice,
    revision: 1,
    journalId: entry,
  });
  return readInvoiceMoney(db, t, invoice);
}
