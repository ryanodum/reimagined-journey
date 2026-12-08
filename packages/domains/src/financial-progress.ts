import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { bad, conflict, day, id, lost, money, note } from './financial-ledger.ts';
import {
  priceInvoice,
  issueInvoiceDocument,
  readInvoiceMoney,
  type InvoiceLine,
} from './financial-invoices.ts';
import { applyDeposit } from './financial-payments.ts';
export interface StageSpec {
  label: string;
  kind: 'fixed' | 'percentage' | 'remainder';
  amountMinor?: string;
  basisPoints?: number;
  dueOn?: string | null;
}
interface TaxPart {
  id: string | null;
  name: string;
  rate: string;
  minor: string;
}
type Stage = {
  id: string;
  sequence: number;
  label: string;
  kind: string;
  amount: bigint;
  percent: number | null;
  due: string | null;
  credit: string | null;
  taxes: TaxPart[];
};
const split = (amount: bigint, weights: bigint[]) => {
  const base = weights.reduce((s, w) => s + w, 0n);
  if (base === 0n) return weights.map(() => 0n);
  const shares = weights.map((w, n) => ({ n, value: (amount * w) / base, fract: (amount * w) % base }));
  let remainder = amount - shares.reduce((s, w) => s + w.value, 0n);
  for (const w of [...shares].sort((a, b) => (a.fract === b.fract ? a.n - b.n : a.fract > b.fract ? -1 : 1)))
    if (remainder > 0n) {
      w.value++;
      remainder--;
    }
  return shares.map((w) => w.value);
};
function allocateStageTax(stages: Stage[], parts: TaxPart[]) {
  const total = parts.reduce((sum, part) => sum + BigInt(part.minor), 0n);
  if (!stages.length) {
    if (parts.some((part) => BigInt(part.minor) !== 0n)) return conflict('Previously issued tax exceeds the revised scope.');
    return;
  }
  const weights = stages.map((stage) => stage.amount);
  if (total > weights.reduce((sum, amount) => sum + amount, 0n))
    return conflict('Unissued tax exceeds the remaining scope.');
  const creditGroups = parts.filter((part) => BigInt(part.minor) < 0n);
  const chargeGroups = parts.filter((part) => BigInt(part.minor) >= 0n);
  // Spread offsetting jurisdictions across gross stage amounts. The larger side
  // then fills the remaining signed capacity, reconciling both sets to the cent.
  const larger = total >= 0n ? chargeGroups : creditGroups;
  const offsets = total >= 0n ? creditGroups : chargeGroups;
  const capacity = split(total >= 0n ? total : -total, weights);
  for (const part of offsets) {
    const signed = BigInt(part.minor);
    const shares = split(signed < 0n ? -signed : signed, weights);
    for (const [index, stage] of stages.entries()) {
      const share = shares[index]!;
      capacity[index] += share;
      stage.taxes.push({ ...part, minor: (signed < 0n ? -share : share).toString() });
    }
  }
  for (const part of larger) {
    const signed = BigInt(part.minor);
    const shares = split(signed < 0n ? -signed : signed, capacity);
    for (const [index, stage] of stages.entries()) {
      const share = shares[index]!;
      capacity[index] -= share;
      stage.taxes.push({ ...part, minor: (signed < 0n ? -share : share).toString() });
    }
  }
}
function plan(total: bigint, locked: bigint, specs: StageSpec[], offset: number): Stage[] {
  if (!Array.isArray(specs) || !specs.length || specs.length > 100) return bad('Use 1–100 installments.');
  const staged = specs.map((s, n) => {
    if (!['fixed', 'percentage', 'remainder'].includes(s.kind) || !note(s.label, 160))
      return bad('Invalid installment.');
    const pct = s.kind === 'percentage' ? s.basisPoints : null;
    if (s.kind === 'percentage' && (!Number.isInteger(pct) || !pct || pct < 1 || pct > 10000))
      return bad('Installment percent must be between 0.01 and 100.');
    const value =
      s.kind === 'fixed' ? money(s.amountMinor ?? '', true) : pct ? (total * BigInt(pct) + 5000n) / 10000n : 0n;
    return {
      id: randomUUID(),
      sequence: offset + n,
      label: s.label.trim(),
      kind: s.kind,
      amount: value,
      percent: pct ?? null,
      due: s.dueOn ? day(s.dueOn) : null,
      credit: null,
      taxes: [],
    } as Stage;
  });
  const residual = staged.filter((s) => s.kind === 'remainder');
  if (residual.length > 1 || (residual.length && residual[0] !== staged.at(-1)))
    return bad('Use at most one final remaining-balance stage.');
  const sum = staged.reduce((s, p) => s + p.amount, locked),
    balance = total - sum;
  if (residual.length) residual[0].amount = balance;
  else if (balance !== 0n) {
    if (
      locked === 0n &&
      staged.every((p) => p.kind === 'percentage') &&
      staged.reduce((a, p) => a + (p.percent ?? 0), 0) === 10000
    )
      staged.at(-1)!.amount += balance;
    else return bad('Installments must add to the project total.');
  }
  if (staged.some((s) => s.amount <= 0n)) return bad('Every installment must have a positive amount.');
  return staged;
}
export function validateQuoteInstallments(total: string, deposit: string, terms: StageSpec[]) {
  if (terms.length) plan(BigInt(total), BigInt(deposit), terms, 0);
}
async function saveStages(db: PoolClient, t: string, contract: string, version: number, stages: Stage[]) {
  for (const s of stages)
    await db.query(
      'INSERT INTO progress_stages(tenant_id,id,contract_id,sequence,label,schedule_version,due_on,percent_basis,amount_minor,is_deposit,calculation,target_credit_id,tax_snapshot) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)',
      [
        t,
        s.id,
        contract,
        s.sequence,
        s.label,
        version,
        s.due,
        s.percent,
        s.amount.toString(),
        s.kind === 'deposit',
        s.kind,
        s.credit,
        JSON.stringify(s.taxes),
      ]
    );
}
export async function projectLines(db: PoolClient, t: string, job: string): Promise<InvoiceLine[]> {
  const rows = (
    await db.query(
      `SELECT l.catalog_item_id,l.description,l.quantity::text quantity,l.unit_price_minor::text price,l.unit_cost_minor::text cost,l.quote_line_tax_bps rate,
 (l.tax_code IS NOT NULL AND lower(l.tax_code) NOT IN('exempt','nontaxable','none')) taxable,
 v.discount::text discount
 FROM job_lines l JOIN fsm.job_pricing_lines($1,$2) v ON v.id=l.id WHERE l.tenant_id=$1 AND l.job_id=$2 ORDER BY l.position`,
      [t, job]
    )
  ).rows;
  return rows.map((l) => ({
    catalogItemId:l.catalog_item_id, description: l.description,
    quantity: l.quantity,
    unitPriceMinor: l.price,
    unitCostMinor: l.cost,
    taxable: l.rate != null ? l.rate > 0 : l.taxable,
    taxRateBps: l.rate ?? undefined,
    discountMinor: l.discount,
  }));
}
async function project(db: PoolClient, t: string, job: string) {
  const r = (
    await db.query(
      'SELECT id,client_id,property_id,quote_id,currency,kind,title,status FROM jobs WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
      [t, id(job)]
    )
  ).rows[0];
  if (!r) return lost('Project unavailable.');
  if (r.kind !== 'one_off' || r.status === 'archived')
    return conflict('Installments require an active one-off job.');
  return r;
}
async function contract(db: PoolClient, t: string, job: string) {
  const r = (
    await db.query('SELECT * FROM progress_contracts WHERE tenant_id=$1 AND job_id=$2 FOR UPDATE', [t, job])
  ).rows[0];
  return r ?? lost('Progress schedule unavailable.');
}
export async function progressSchedule(db: PoolClient, t: string, job: string) {
  const r = (
    await db.query(
      'SELECT id,currency,version,scope_total_minor::text AS "totalMinor" FROM progress_contracts WHERE tenant_id=$1 AND job_id=$2',
      [t, id(job)]
    )
  ).rows[0];
  if (!r) return null;
  const stages = (
    await db.query(
      `SELECT s.id,s.label,s.sequence,s.calculation kind,s.percent_basis AS "basisPoints",s.amount_minor::text AS "amountMinor",to_char(s.due_on,'YYYY-MM-DD') AS "dueOn",
 CASE WHEN i.id IS NOT NULL THEN s.issued_at END AS "issuedAt",s.target_credit_id AS "creditId",i.id AS "invoiceId",i.number,coalesce(i.state,CASE WHEN s.issued_at IS NOT NULL THEN 'replacement ready' ELSE 'scheduled' END) status,
 CASE WHEN i.id IS NOT NULL THEN invoice_unallocated(i.tenant_id,i.id)::text END AS "outstandingMinor" FROM progress_stages s LEFT JOIN invoices i ON(i.tenant_id,i.progress_stage_id)=(s.tenant_id,s.id) AND i.state<>'void'
 WHERE s.tenant_id=$1 AND s.contract_id=$2 ORDER BY s.sequence`,
      [t, r.id]
    )
  ).rows;
  const history = (
    await db.query(
      'SELECT version,reason,scope_total_minor::text AS "totalMinor",approved_at AS "approvedAt" FROM progress_scope_history WHERE tenant_id=$1 AND contract_id=$2 ORDER BY version',
      [t, r.id]
    )
  ).rows;
  return { ...r, jobId: job, stages, history };
}
export async function issueStage(
  db: PoolClient,
  t: string,
  actor: string,
  job: string,
  stageId: string,
  when: string
) {
  const j = await project(db, t, job),
    r = await contract(db, t, job),
    s = (
      await db.query(
        'SELECT *,due_on::text AS due_day FROM progress_stages WHERE tenant_id=$1 AND contract_id=$2 AND id=$3 FOR UPDATE',
        [t, r.id, id(stageId)]
      )
    ).rows[0];
  if (!s) return lost('Installment unavailable.');
  let replacesInvoiceId: string | undefined;
  if (s.issued_at) {
    const previous = (await db.query(
      `SELECT i.id,i.state FROM invoices i WHERE i.tenant_id=$1 AND i.progress_stage_id=$2
       AND NOT EXISTS(SELECT FROM invoices next WHERE next.tenant_id=i.tenant_id AND next.replaces_invoice_id=i.id)`, [t,s.id]
    )).rows[0];
    if (!previous) return conflict('Issued installment lacks an invoice.');
    if (previous.state !== 'void') return readInvoiceMoney(db,t,previous.id);
    replacesInvoiceId = previous.id;
  }
  if (
    (
      await db.query(
        `SELECT FROM progress_stages p WHERE p.tenant_id=$1 AND p.contract_id=$2 AND sequence<$3
         AND NOT EXISTS(SELECT FROM invoices i WHERE i.tenant_id=$1 AND i.progress_stage_id=p.id AND i.state<>'void')`,
        [t, r.id, s.sequence]
      )
    ).rowCount
  )
    return conflict('Issue preceding installments first.');
  const tax = (s.tax_snapshot as TaxPart[]).reduce((a, x) => a + BigInt(x.minor), 0n),
    net = money(s.amount_minor) - tax;
  const d = day(when),
    due = s.due_day ?? d;
  // Earlier invoices retain their snapshots. The final net installment absorbs
  // the rounding residual, including adjustments to the underlying job cost.
  const allocation = (await db.query(`SELECT p.material::text,
      coalesce(sum(round(l.quantity*l.unit_cost_minor)),0)::text used_cost,
      coalesce(sum(l.net_minor),0)::text used_net
    FROM fsm.one_off_profit($1,$2,$3) p
    LEFT JOIN progress_stages earlier ON earlier.tenant_id=$1 AND earlier.contract_id=$4 AND earlier.id<>$5
    LEFT JOIN invoices i ON i.tenant_id=$1 AND i.progress_stage_id=earlier.id AND i.state<>'void'
    LEFT JOIN invoice_lines l ON l.tenant_id=$1 AND l.invoice_id=i.id GROUP BY p.material`,
    [t,job,d,r.id,s.id])).rows[0];
  const contractTax = (r.tax_snapshot as TaxPart[]).reduce((sum, part) => sum + BigInt(part.minor), 0n);
  const contractNet = BigInt(r.scope_total_minor) - contractTax;
  const remainingNet = contractNet - BigInt(allocation.used_net);
  const remainingCost = BigInt(allocation.material) - BigInt(allocation.used_cost);
  const proportionalCost = contractNet > 0n ? (BigInt(allocation.material) * net + contractNet / 2n) / contractNet : 0n;
  const stageCost = remainingCost <= 0n ? 0n :
    remainingNet === net || proportionalCost > remainingCost ? remainingCost : proportionalCost;
  const inv = await issueInvoiceDocument(db, {
    tenantId: t,
    clientId: j.client_id,
    propertyId: j.property_id,
    jobId: j.id,
    memberId: actor,
    sourceKey: 'stage/' + s.id + (replacesInvoiceId ? '/after/' + replacesInvoiceId : ''),
    ...(replacesInvoiceId ? {replacesInvoiceId} : {}),
    issuedOn: d,
    dueOn: due > d ? due : d,
    currency: j.currency,
    progressStageId: s.id,
    taxProfileId: r.tax_profile_id,
    allowPartial: false,
    lines: [{ description: s.label, quantity: '1', unitPriceMinor: net.toString(), unitCostMinor: stageCost.toString(), taxable: tax !== 0n }],
  });
  if (s.target_credit_id) await applyDeposit(db, t, inv, s.target_credit_id, job, actor, d);
  if (!s.issued_at) await db.query('UPDATE progress_stages SET issued_at=now() WHERE tenant_id=$1 AND id=$2', [t, s.id]);
  return readInvoiceMoney(db, t, inv.id);
}
export async function newProgress(
  db: PoolClient,
  t: string,
  actor: string,
  i: { jobId: string; issuedOn: string; depositCreditId?: string; depositMinor?: string; stages: StageSpec[]; expectedTotalMinor?: string }
) {
  const j = await project(db, t, i.jobId),
    d = day(i.issuedOn);
  if ((await db.query('SELECT FROM progress_contracts WHERE tenant_id=$1 AND job_id=$2', [t, j.id])).rowCount)
    return conflict('Project already has a progress schedule.');
  const valuation = await priceInvoice(db, {
    tenantId: t,
    clientId: j.client_id,
    propertyId: j.property_id,
    jobId: j.id,
    sourceKey: 'plan',
    issuedOn: d,
    dueOn: d,
    currency: j.currency,
    lines: await projectLines(db, t, j.id),
  });
  if (i.expectedTotalMinor !== undefined && valuation.total !== BigInt(i.expectedTotalMinor))
    return conflict('Project pricing differs from the accepted installment agreement. Review the approved pricing before conversion.');
  const taxa = new Map<string, TaxPart>();
  for (const l of valuation.lines)
    for (const part of l.taxes) {
      const ident = part.rate.id ?? part.rate.name,
        old = taxa.get(ident);
      taxa.set(ident, { ...part.rate, minor: (part.amount + BigInt(old?.minor ?? '0')).toString() });
    }
  const taxes = [...taxa.values()],
    all: Stage[] = [];
  let deposit = 0n;
  if (i.depositCreditId) {
    const c = (
      await db.query(
        `SELECT c.id,c.client_id,c.quote_id,c.currency,c.original_minor-coalesce((SELECT sum(a.amount_minor) FROM credit_applications a WHERE a.tenant_id=c.tenant_id AND a.credit_id=c.id AND a.release_entry_id IS NULL),0)-coalesce((SELECT sum(x.principal_minor) FROM refunds x WHERE x.tenant_id=c.tenant_id AND x.credit_id=c.id AND x.state NOT IN('paused','failed')),0) available
 FROM client_credits c WHERE c.tenant_id=$1 AND c.id=$2 AND c.kind='deposit' FOR UPDATE OF c`,
        [t, id(i.depositCreditId)]
      )
    ).rows[0];
    if (
      !c ||
      c.client_id !== j.client_id ||
      c.currency !== j.currency ||
      (c.quote_id && c.quote_id !== j.quote_id)
    )
      return lost('No eligible deposit for this project.');
    deposit = i.depositMinor ? money(i.depositMinor, true) : BigInt(c.available);
    if (deposit <= 0n || deposit > BigInt(c.available) || deposit >= valuation.total)
      return conflict('Deposit must be available and below total project value.');
    all.push({
      id: randomUUID(),
      sequence: 0,
      label: 'Collected deposit',
      kind: 'deposit',
      amount: deposit,
      percent: null,
      due: d,
      credit: c.id,
      taxes: [],
    });
  }
  all.push(...plan(valuation.total, deposit, i.stages, all.length));
  allocateStageTax(all, taxes);
  const key = randomUUID();
  await db.query(
    'INSERT INTO progress_contracts(tenant_id,id,job_id,quote_id,currency,scope_total_minor,tax_snapshot,tax_profile_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
    [
      t,
      key,
      j.id,
      j.quote_id,
      j.currency,
      valuation.total.toString(),
      JSON.stringify(taxes),
      valuation.taxProfileId ?? null,
    ]
  );
  await saveStages(db, t, key, 1, all);
  await db.query(
    "INSERT INTO progress_scope_history(tenant_id,contract_id,version,scope_total_minor,reason,approved_by,tax_snapshot) VALUES($1,$2,1,$3,'Original approved project',$4,$5)",
    [t, key, valuation.total.toString(), actor, JSON.stringify(taxes)]
  );
  if (all[0].credit) await issueStage(db, t, actor, j.id, all[0].id, d);
  return progressSchedule(db, t, j.id);
}
export async function reviseProgress(
  db: PoolClient,
  t: string,
  actor: string,
  i: {
    jobId: string;
    expectedVersion: number;
    changeMinor: string;
    taxable: boolean;
    reason: string;
    approvedOn: string;
    futureStages?: StageSpec[];
  },
  // Native change orders already changed the job lines and priced each tax component.
  appliedScope?: { taxDeltas: TaxPart[] }
) {
  const j = await project(db, t, i.jobId),
    r = await contract(db, t, j.id),
    why = note(i.reason, 400);
  if (!why || !/^[-]?\d{1,18}$/.test(i.changeMinor))
    return bad('An approved scope change requires a signed price adjustment and reason.');
  if (r.version !== i.expectedVersion) return conflict('The schedule was revised. Refresh before editing.');
  const gross = BigInt(i.changeMinor),
    d = day(i.approvedOn);
  const current = (
    await db.query(
      'SELECT *,due_on::text AS due_day FROM progress_stages WHERE tenant_id=$1 AND contract_id=$2 ORDER BY sequence FOR UPDATE',
      [t, r.id]
    )
  ).rows;
  const locked = current.filter((x) => x.issued_at),
    pending = current.filter((x) => !x.issued_at);
  if (!pending.length) return conflict('Every installment is already issued.');
  let taxChange = 0n;
  const taxes = (r.tax_snapshot as TaxPart[]).map((x) => ({ ...x }));
  for (const delta of appliedScope?.taxDeltas ?? []) {
    const part = taxes.find(x=>x.id===delta.id && x.rate===delta.rate && x.name===delta.name);
    taxChange += BigInt(delta.minor);
    if (part) part.minor = (BigInt(part.minor)+BigInt(delta.minor)).toString();
    else taxes.push({...delta});
  }
  if (!appliedScope && i.taxable && gross !== 0n) {
    const p = await priceInvoice(db, {
      tenantId: t,
      clientId: j.client_id,
      propertyId: j.property_id,
      sourceKey: 'scope-tax',
      issuedOn: d,
      dueOn: d,
      currency: j.currency,
      taxProfileId: r.tax_profile_id,
      lines: [
        {
          description: why,
          quantity: '1',
          unitPriceMinor: (gross < 0n ? -gross : gross).toString(),
          taxable: true,
        },
      ],
    });
    for (const x of p.lines[0].taxes) {
      const delta = gross < 0n ? -x.amount : x.amount,
        old = taxes.find((e) => e.id === x.rate.id && e.rate === x.rate.rate);
      taxChange += delta;
      if (old) old.minor = (BigInt(old.minor) + delta).toString();
      else taxes.push({ ...x.rate, minor: delta.toString() });
    }
  }
  const revised = money(r.scope_total_minor) + gross + taxChange;
  if (revised <= 0n) return conflict('Revised project total must remain positive.');
  const previous = locked.reduce((s, x) => s + money(x.amount_minor), 0n);
  const projected = plan(
    revised,
    previous,
    i.futureStages ??
      pending.map((s) => ({
        label: s.label,
        kind: s.calculation,
        amountMinor: s.amount_minor,
        basisPoints: s.percent_basis,
        dueOn: s.due_day,
      })),
    locked.length
  );
  const remaining = taxes.map((p) => ({
    ...p,
    minor: (
      BigInt(p.minor) -
      locked.reduce(
        (sum, s) =>
          sum +
          BigInt((s.tax_snapshot as TaxPart[]).find((x) => x.id === p.id && x.rate === p.rate)?.minor ?? '0'),
        0n
      )
    ).toString(),
  }));
  if (remaining.some((part, index) => {
    const unissued = BigInt(part.minor), issued = BigInt(taxes[index]!.minor) - unissued;
    return (issued > 0n && unissued < 0n) || (issued < 0n && unissued > 0n);
  }))
    return conflict('Revised tax cannot be less than amounts already issued.');
  allocateStageTax(projected, remaining);
  if (!appliedScope && gross !== 0n)
    await db.query(
      'INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor,tax_code) SELECT $1,$2,coalesce(max(position),-1)+1,$3,1,$4,0,$5 FROM job_lines WHERE tenant_id=$1 AND job_id=$2',
      [t, j.id, why, gross.toString(), i.taxable ? 'taxable' : null]
    );
  await db.query('DELETE FROM progress_stages WHERE tenant_id=$1 AND contract_id=$2 AND issued_at IS NULL', [
    t,
    r.id,
  ]);
  await saveStages(db, t, r.id, r.version + 1, projected);
  await db.query(
    'UPDATE progress_contracts SET version=version+1,scope_total_minor=$3,tax_snapshot=$4,updated_at=now() WHERE tenant_id=$1 AND id=$2',
    [t, r.id, revised.toString(), JSON.stringify(taxes)]
  );
  await db.query(
    'INSERT INTO progress_scope_history(tenant_id,contract_id,version,scope_total_minor,reason,approved_by,tax_snapshot) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [t, r.id, r.version + 1, revised.toString(), why, actor, JSON.stringify(taxes)]
  );
  return progressSchedule(db, t, j.id);
}
