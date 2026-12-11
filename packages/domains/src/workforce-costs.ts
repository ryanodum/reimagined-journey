import { randomUUID } from 'node:crypto';
import { authorize, grantedScope } from '../../policy/src/index.ts';
import type { TrustedPolicyContext } from '../../policy/src/types.ts';
import type { PoolClient } from 'pg';
import { ProductionQuoteMessenger } from '../../connectors/src/quote-messenger.ts';
import {
  access,
  bad,
  command,
  config,
  deny,
  conflict,
  day,
  id,
  lost,
  memberTarget,
  note,
  tenantTarget,
  workJob,
  type WorkContext,
} from './workforce-access.ts';
import { dateShift } from './workforce-payroll.ts';
async function chart(db: PoolClient, t: string, role: string, name: string, kind: string, code: string) {
  const existed = (
    await db.query('SELECT id FROM chart_accounts WHERE tenant_id=$1 AND control_role=$2', [t, role])
  ).rows[0];
  if (existed) return existed.id as string;
  return (
    await db.query(
      'INSERT INTO chart_accounts(tenant_id,code,name,kind,control_role) VALUES($1,$2,$3,$4,$5) RETURNING id',
      [t, code, name, kind, role]
    )
  ).rows[0].id as string;
}
export async function expenseCategory(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; code: string; name: string }
) {
  access(c, 'OPS097', tenantTarget(c));
  const code = note(i.code, 60),
    label = note(i.name, 100);
  if (!code || !label) return bad('Choose a unique code and name.');
  return command(db, c, 'expense.category', i, async () => {
    const t = c.actor.tenantId,
      acct = await chart(db, t, 'workforce.expense.' + code, label, 'expense', 'WF-E-' + code);
    const exists = (
      await db.query('SELECT id,name FROM expense_categories WHERE tenant_id=$1 AND code=$2', [t, code])
    ).rows[0];
    if (exists && exists.name !== label) return conflict('This category code is in use.');
    return (
      exists ??
      (
        await db.query(
          'INSERT INTO expense_categories(tenant_id,code,name,account_id) VALUES($1,$2,$3,$4) RETURNING id,name',
          [t, code, label, acct]
        )
      ).rows[0]
    );
  });
}
export interface ExpenseInput {
  commandId: string;
  jobId?: string | null;
  currency?: string;
  ocrDocumentId?: string;
  workerId: string;
  categoryId: string;
  amountMinor: string;
  title: string;
  supplier?: string;
  expenseOn: string;
  receiptReference?: string;
  receiptAssetId?: string;
  reimbursable: boolean;
  requiresReview?: boolean;
}
export async function logExpense(db: PoolClient, c: WorkContext, i: ExpenseInput) {
  const date = day(i.expenseOn),
    m = id(i.workerId),
    bs = await memberTarget(db, c, m),
    j = i.jobId
      ? await workJob(db, c, i.jobId)
      : { row: { currency: (await config(db, c.actor.tenantId)).currency, client_id: null } };
  if (i.currency != null && i.currency !== j.row.currency)
    return bad('Expense currency must match the job currency.');
  access(bs.ctx, 'OPS096', bs.target);
  if (
    !/^-?\d{1,18}$/.test(i.amountMinor) ||
    BigInt(i.amountMinor) === 0n ||
    (i.reimbursable && BigInt(i.amountMinor) < 0n)
  )
    return bad('Invalid expense amount.');
  const title = note(i.title, 300),
    supplier = note(i.supplier, 200),
    ref = note(i.receiptReference, 200);
  if (!title) return bad('An expense requires a title.');
  const submission = {
    ...i,
    workerId: m,
    title,
    supplier,
    receiptReference: ref,
    expenseOn: date,
    currency: j.row.currency,
  };
  const receipt = await command(db, c, 'expense.create', i, async () => {
    const t = c.actor.tenantId;
    const duplicate = (
      await db.query(
        `SELECT e.id FROM expenses e LEFT JOIN media_assets old ON(old.tenant_id,old.id)=(e.tenant_id,e.receipt_asset_id)
 WHERE e.tenant_id=$1 AND ((nullif($2,'') IS NOT NULL AND lower(e.receipt_reference)=lower($2)) OR ($3::uuid IS NOT NULL AND (e.receipt_asset_id=$3 OR old.sha256=(SELECT sha256 FROM media_assets WHERE tenant_id=$1 AND id=$3))))
 UNION ALL
 SELECT w.id FROM workforce_commands w LEFT JOIN media_assets held
   ON (held.tenant_id,held.id)=(w.tenant_id,(w.expense_submission->>'receiptAssetId')::uuid)
 WHERE w.tenant_id=$1 AND w.expense_review_state='pending' AND (
   (nullif($2,'') IS NOT NULL AND lower(w.expense_submission->>'receiptReference')=lower($2))
   OR ($3::uuid IS NOT NULL AND (held.id=$3 OR held.sha256=(SELECT sha256 FROM media_assets WHERE tenant_id=$1 AND id=$3))))
 LIMIT 1`,
        [t, ref, i.receiptAssetId ? id(i.receiptAssetId) : null],
      )
    ).rows[0];
    if (duplicate)
      return conflict('This receipt was already recorded. A second reimbursement was prevented.');
    if (
      (
        await db.query(
          "SELECT FROM pay_periods WHERE tenant_id=$1 AND $2 BETWEEN starts_on AND ends_on AND status<>'open'",
          [t, date],
        )
      ).rowCount &&
      i.reimbursable
    )
      return conflict('This pay period is locked.');
    if (i.receiptAssetId) {
      const permitted = await db.query(
        `SELECT FROM media_assets m WHERE m.tenant_id=$1 AND m.id=$2 AND m.scan_state='ready' AND
 (m.created_by=$3 OR EXISTS(SELECT FROM field_attachments f WHERE f.tenant_id=m.tenant_id AND f.asset_id=m.id AND f.record_kind='job' AND f.record_id=$4)
 OR EXISTS(SELECT FROM ocr_documents d WHERE d.tenant_id=m.tenant_id AND d.id=$5 AND d.asset_id=m.id AND d.reviewer_id=$3 AND d.state='approved'))`,
        [t, i.receiptAssetId, c.actor.memberId, i.jobId ?? null, i.ocrDocumentId ?? null],
      );
      if (!permitted.rowCount) return lost('Receipt unavailable on this job.');
    }
    const account = await expenseAccount(db, t, i.categoryId);
    const expense = i.commandId;
    const pending = i.requiresReview === true || !canReviewExpense(bs);
    const journal = pending ? null : await postExpense(db, c, submission, account, j.row.client_id);
    if (journal && i.reimbursable && permitsExpense(bs, 'OPS099')) {
      await confirmExpense(db, c, expense, true, date);
    }
    const materialMatch = await db.query(
      'SELECT FROM job_lines WHERE tenant_id=$1 AND job_id=$2 AND lower(description)=lower($3) AND round(unit_cost_minor*quantity)=$4 LIMIT 1',
      [t, i.jobId, title, i.amountMinor],
    );
    return {
      id: expense,
      entryId: journal,
      approvalState: pending ? 'pending' : 'approved',
      warning: materialMatch.rowCount ? 'A matching line-item cost is already included in this job.' : null,
    };
  });
  // A replay returns the original receipt even after a reviewer has acted.
  if (receipt.approvalState === 'pending') {
    await db.query(
      `UPDATE workforce_commands SET expense_submission=$3,expense_review_state='pending'
       WHERE tenant_id=$1 AND id=$2 AND expense_review_state IS NULL`,
      [c.actor.tenantId, receipt.id, submission],
    );
  }
  return receipt;
}

function permitsExpense(scope: Awaited<ReturnType<typeof memberTarget>>, feature: 'OPS096' | 'OPS099') {
  try {
    access(scope.ctx, feature, scope.target);
    return true;
  } catch (e) {
    if ((e as { code?: string }).code === 'FORBIDDEN') return false;
    throw e;
  }
}

export function canReviewExpense(scope: Awaited<ReturnType<typeof memberTarget>>) {
  const { ctx } = scope;
  // Bookkeeping-only plans allow direct owner/admin expenses without payroll.
  const direct =
    ['owner', 'admin'].includes(String(ctx.policy.principal.role)) &&
    grantedScope(ctx.policy.grants, 'expense_reimbursements', 'confirm') === 'all';
  return permitsExpense(scope, direct ? 'OPS096' : 'OPS099');
}

async function expenseAccount(db: PoolClient, tenant: string, category: string): Promise<string> {
  const { rows } = await db.query<{ account_id: string }>(
    'SELECT account_id FROM expense_categories WHERE tenant_id=$1 AND id=$2 AND retired_at IS NULL',
    [tenant, id(category)],
  );
  return rows[0]?.account_id ?? lost('Expense category unavailable.');
}

async function postExpense(
  db: PoolClient,
  c: WorkContext,
  i: ExpenseInput & { currency: string },
  account: string,
  client: string | null,
) {
  const t = c.actor.tenantId,
    expense = i.commandId,
    currency = i.currency;
  const offset = await chart(
    db,
    t,
    i.reimbursable ? 'worker_payable' : 'workforce_cash',
    i.reimbursable ? 'Employee reimbursements payable' : 'Operating cash',
    i.reimbursable ? 'liability' : 'asset',
    i.reimbursable ? 'WF-L-REIMBURSE' : 'WF-A-CASH',
  );
  const journal = randomUUID(),
    amount = BigInt(i.amountMinor),
    absolute = (amount < 0n ? -amount : amount).toString(),
    positive = amount > 0n;
  await db.query(
    "INSERT INTO journal_entries(tenant_id,id,document_key,event_type,idempotency_key,effective_on,currency,memo,created_by) VALUES($1,$2,$3,'expense.recorded',$4,$5,$6,$7,$8)",
    [t, journal, 'expense:' + expense, i.commandId, i.expenseOn, currency, i.title, c.actor.memberId],
  );
  await db.query(
    `INSERT INTO journal_lines(tenant_id,entry_id,sequence,account_id,client_id,job_id,debit_minor,credit_minor) VALUES
 ($1,$2,1,$3,$5,$6,$7,$8),($1,$2,2,$4,$5,$6,$8,$7)`,
    [t, journal, account, offset, client, i.jobId, positive ? absolute : '0', positive ? '0' : absolute],
  );
  await db.query('UPDATE journal_entries SET posted=true WHERE tenant_id=$1 AND id=$2', [t, journal]);
  await db.query(
    `INSERT INTO expenses(tenant_id,id,job_id,category_id,worker_id,receipt_asset_id,title,supplier,amount_minor,currency,expense_on,reimbursable,entry_id,receipt_reference,ocr_document_id)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [
      t,
      expense,
      i.jobId,
      i.categoryId,
      i.workerId,
      i.receiptAssetId ?? null,
      i.title,
      i.supplier || null,
      amount.toString(),
      currency,
      i.expenseOn,
      i.reimbursable,
      journal,
      i.receiptReference || null,
      i.ocrDocumentId ?? null,
    ],
  );
  return journal;
}

export async function reviewExpense(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; expenseId: string; decision?: 'approved' | 'rejected' },
) {
  const t = c.actor.tenantId,
    expense = id(i.expenseId),
    decision = i.decision ?? 'approved';
  if (!['approved', 'rejected'].includes(decision)) return bad('Choose an expense review decision.');
  const held = (
    await db.query<{ expense_submission: ExpenseInput & { currency: string }; expense_review_state: string }>(
      'SELECT expense_submission,expense_review_state FROM workforce_commands WHERE tenant_id=$1 AND id=$2 AND expense_submission IS NOT NULL FOR UPDATE',
      [t, expense],
    )
  ).rows[0];
  let r = (await db.query('SELECT * FROM expenses WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [t, expense]))
    .rows[0];
  if (!held && !r) return lost('Expense unavailable.');
  const scope = await memberTarget(db, c, held?.expense_submission.workerId ?? r.worker_id, expense);
  if (held) {
    if (!canReviewExpense(scope)) return deny();
  } else {
    access(scope.ctx, 'OPS099', scope.target);
  }
  return command(db, c, 'expense.approve', i, async () => {
    if (held && held.expense_review_state !== 'pending' && held.expense_review_state !== decision)
      return conflict('This expense has already been reviewed.');
    if (decision === 'rejected') {
      if (!held) return conflict('A posted expense cannot be rejected.');
      await db.query(
        "UPDATE workforce_commands SET expense_review_state='rejected' WHERE tenant_id=$1 AND id=$2 AND expense_review_state='pending'",
        [t, expense],
      );
      return { id: expense, approved: false };
    }
    if (held?.expense_review_state === 'pending') {
      const draft = held.expense_submission;
      const job = draft.jobId ? await workJob(db, c, draft.jobId) : null;
      const account = await expenseAccount(db, t, draft.categoryId);
      await postExpense(db, c, draft, account, job?.row.client_id ?? null);
      await db.query(
        "UPDATE workforce_commands SET expense_review_state='approved' WHERE tenant_id=$1 AND id=$2",
        [t, expense],
      );
      r = { reimbursable: draft.reimbursable, expense_on: draft.expenseOn };
    }
    if (!held && r.paid_period_id) return conflict('Reimbursement is already paid.');
    if (!r.approved_at && (!r.reimbursable || permitsExpense(scope, 'OPS099'))) {
      await confirmExpense(db, c, expense, r.reimbursable, r.expense_on);
    }
    return { id: expense, approved: true };
  });
}

async function confirmExpense(
  db: PoolClient,
  c: WorkContext,
  expense: string,
  reimbursable: boolean,
  date: string | Date,
) {
  const t = c.actor.tenantId;
  if (reimbursable) {
    if (
      (
        await db.query(
          "SELECT FROM pay_periods WHERE tenant_id=$1 AND $2::date BETWEEN starts_on AND ends_on AND status<>'open'",
          [t, date],
        )
      ).rowCount
    )
      return conflict('Pay period is locked.');
    await db.query(
      `INSERT INTO payroll_extras(tenant_id,member_id,kind,source_id,amount_minor,currency,earned_on)
       SELECT tenant_id,worker_id,'expense_reimbursement',id,amount_minor,currency,expense_on FROM expenses WHERE tenant_id=$1 AND id=$2
       ON CONFLICT(tenant_id,source_id) WHERE kind='expense_reimbursement' DO NOTHING`,
      [t, expense],
    );
  }
  await db.query(
    'UPDATE expenses SET approved_by=$3,approved_at=now() WHERE tenant_id=$1 AND id=$2 AND approved_at IS NULL',
    [t, expense, c.actor.memberId],
  );
}
export { reviewExpense as approveExpense };

export async function setThreshold(
  db: PoolClient,
  c: WorkContext,
  i: {
    commandId: string;
    scope: 'account' | 'job_type' | 'job';
    jobId?: string;
    jobType?: string;
    marginBps?: number | null;
  }
) {
  const t = c.actor.tenantId;
  access(c, 'OPS103', tenantTarget(c));
  if (
    !['account', 'job_type', 'job'].includes(i.scope) ||
    (i.scope === 'job') !== !!i.jobId ||
    (i.scope === 'job_type') !== !!i.jobType
  )
    return bad('Threshold scope is inconsistent.');
  if (i.marginBps != null && (!Number.isInteger(i.marginBps) || i.marginBps < -100000 || i.marginBps > 10000))
    return bad('Margin threshold must be between -1000% and 100%.');
  if (i.jobId) await workJob(db, c, i.jobId);
  return command(db, c, 'profit.threshold', i, async () => {
    return (
      await db.query(
        `INSERT INTO profit_thresholds(tenant_id,scope,job_id,job_type,margin_basis_points,enabled)
 VALUES($1,$2,$3,$4,coalesce($5,0),$5::int IS NOT NULL) ON CONFLICT(tenant_id,scope,job_id,job_type) DO UPDATE SET margin_basis_points=excluded.margin_basis_points,enabled=excluded.enabled RETURNING id,enabled`,
        [t, i.scope, i.jobId ?? null, i.jobType ? note(i.jobType, 200) : null, i.marginBps ?? null]
      )
    ).rows[0];
  });
}
async function calculate(
  db: PoolClient,
  t: string,
  jobId: string,
  kind: string,
  jobType: string,
  asOf: string,
  window: 'rolling_30d' | 'lifetime' = 'rolling_30d',
  invoiced = false
) {
  const tz = (await config(db, t)).timezone,
    end = dateShift(day(asOf), 1),
    start = kind === 'one_off' || window === 'lifetime' ? '0001-01-01' : dateShift(asOf, -29);
  const r = kind==='one_off' ? (await db.query(
    'SELECT revenue::text,material::text,labor::text,expenses::text,threshold_bps,threshold_id FROM fsm.one_off_profit($1,$2,$3)',
    [t,jobId,asOf])).rows[0] : (
    await db.query(
      `WITH visit AS(SELECT coalesce(sum(revenue_minor),0)::bigint revenue,coalesce(sum(line_cost_minor),0)::bigint cost FROM job_visit_earnings WHERE tenant_id=$1 AND job_id=$2 AND completed_at>=$3::date::timestamp AT TIME ZONE $5 AND completed_at<$4::date::timestamp AT TIME ZONE $5),
 periodic AS(SELECT coalesce(sum(l.net_minor),0)::bigint revenue FROM invoice_lines l JOIN invoices i ON(i.tenant_id,i.id)=(l.tenant_id,l.invoice_id)
  WHERE l.tenant_id=$1 AND l.job_id=$2 AND i.state IN('issued','paid','written_off') AND i.issued_on>=$3 AND i.issued_on<$4
  AND ((i.billing_schedule_id IS NOT NULL AND i.billing_cycle_on IS NOT NULL)
       OR EXISTS(SELECT FROM recurring_invoice_cycles c WHERE c.tenant_id=i.tenant_id AND c.invoice_id=i.id AND c.job_id=l.job_id AND c.visit_id IS NULL))),
 labor AS(SELECT coalesce(round(sum(extract(epoch from least(e.ended_at,$4::date::timestamp AT TIME ZONE $5)-greatest(e.started_at,$3::date::timestamp AT TIME ZONE $5))*e.frozen_hourly_minor/3600)),0)::bigint cost FROM time_entries e
 WHERE e.tenant_id=$1 AND e.job_id=$2 AND e.ended_at IS NOT NULL AND e.is_payable AND e.started_at<$4::date::timestamp AT TIME ZONE $5 AND e.ended_at>$3::date::timestamp AT TIME ZONE $5),
 expense AS(SELECT coalesce(sum(amount_minor),0)::bigint cost FROM expenses WHERE tenant_id=$1 AND job_id=$2 AND expense_on>=$3 AND expense_on<$4)
 SELECT (visit.revenue+periodic.revenue)::text revenue,
 visit.cost::text material,labor.cost::text labor,expense.cost::text expenses FROM visit,periodic,labor,expense`,
      [t, jobId, start, end, tz]
    )
  ).rows[0];
  // The workforce estimate includes earned visit or contracted revenue. The job record
  // uses posted invoice lines, including progress bills, as its realized revenue basis.
  const invoicedRevenue = invoiced && (await db.query(
    `SELECT count(*)::int billed,coalesce(sum(l.net_minor),0)::text revenue FROM invoice_lines l JOIN invoices i
       ON(i.tenant_id,i.id)=(l.tenant_id,l.invoice_id)
     WHERE l.tenant_id=$1 AND l.job_id=$2 AND i.state IN ('issued','paid','written_off')
       AND i.issued_on >= $3 AND i.issued_on < $4`,[t,jobId,start,end])).rows[0];
  // Count consumed inventory once, using its posted movement or captured job-line cost.
  const postedMaterial = invoicedRevenue && !invoicedRevenue.billed ? (await db.query(
    `SELECT coalesce(sum(round(-m.quantity_delta*coalesce(m.unit_cost_minor,l.unit_cost_minor,0))),0)::text AS amount
       FROM inventory_movements m
       LEFT JOIN job_lines l ON (l.tenant_id,l.inventory_movement_id)=(m.tenant_id,m.id)
       JOIN catalog_items c ON (c.tenant_id,c.id)=(m.tenant_id,m.catalog_item_id)
       JOIN jobs j ON (j.tenant_id,j.id,j.currency)=(m.tenant_id,m.job_id,c.currency)
       WHERE m.tenant_id=$1 AND m.job_id=$2 AND m.kind='deduct'
       AND m.created_at >= $3::date::timestamp AT TIME ZONE $5 AND m.created_at < $4::date::timestamp AT TIME ZONE $5`,
    [t,jobId,start,end,tz])).rows[0].amount : null;
  const revenue = BigInt(invoicedRevenue ? invoicedRevenue.revenue : r.revenue),
    cost = BigInt(r.material) + BigInt(r.labor) + BigInt(r.expenses),
    profit = revenue - cost;
  const threshold = kind==='one_off' ? (r.threshold_id ? {id:r.threshold_id,bps:r.threshold_bps} : null) : (
    await db.query(
      `SELECT id,scope,margin_basis_points AS bps FROM profit_thresholds WHERE tenant_id=$1 AND enabled AND
 (scope='account' OR scope='job_type' AND job_type=$2 OR scope='job' AND job_id=$3) ORDER BY CASE scope WHEN 'job' THEN 1 WHEN 'job_type' THEN 2 ELSE 3 END LIMIT 1`,
      [t, jobType, jobId]
    )
  ).rows[0];
  const margin =
    revenue > 0n
      ? Number(
          (profit < 0n ? -1n : 1n) * (((profit < 0n ? -profit : profit) * 10000n + revenue / 2n) / revenue)
        )
      : null;
  const below = !!threshold && revenue > 0n && profit * 10000n < revenue * BigInt(threshold.bps);
  return {
    jobId,
    asOf,
    postedCostMinor: postedMaterial==null ? null : (BigInt(postedMaterial)+BigInt(r.labor)+BigInt(r.expenses)).toString(),
    estimatedRevenueMinor: kind === 'one_off' && invoicedRevenue && !invoicedRevenue.billed ? (await db.query(
      'SELECT coalesce(sum(gross-discount),0)::text revenue FROM fsm.job_pricing_lines($1,$2)',[t,jobId])).rows[0].revenue : null,
    revenueMinor: revenue.toString(),
    materialMinor: r.material as string,
    laborMinor: r.labor as string,
    expensesMinor: r.expenses as string,
    costMinor: cost.toString(),
    profitMinor: profit.toString(),
    marginBps: margin,
    thresholdBps: threshold?.bps as number | undefined,
    thresholdId: threshold?.id as string | undefined,
    below,
  };
}
export async function jobMargin(db: PoolClient, c: WorkContext, i: { jobId: string; asOf: string; window?: "rolling_30d"|"lifetime"; invoiced?:boolean }) {
  const j = await workJob(db, c, i.jobId);
  access(j.ctx, 'OPS101', j.target, 'read');
  return calculate(db, c.actor.tenantId, i.jobId, j.row.kind, j.row.job_type, i.asOf, i.window,i.invoiced);
}
interface DigestJob {
  id: string;
  title: string;
  kind: string;
  job_type: string;
  owner_id: string;
  member_ids: string[];
  crew_ids: string[];
}
function visible(policy: TrustedPolicyContext, j: DigestJob) {
  const target = {
    tenantId: policy.account.id,
    id: j.id,
    ownerId: j.owner_id,
    memberIds: j.member_ids,
    crewIds: j.crew_ids,
  };
  return ['OPS059', 'OPS104'].every(
    (featureId) => authorize(policy, { featureId, target, surface: 'api', operation: 'read' }).allowed
  );
}
export function readsProfitFlags(p:TrustedPolicyContext) {
  const decision=authorize(p,{featureId:'OPS104',operation:'read',surface:'api',target:{id:p.account.id,tenantId:p.account.id,collection:true}});
  return decision.allowed && grantedScope(p.grants,'pricing','read')==='all' && grantedScope(p.grants,'margin','read')==='all';
}
// PostgreSQL inlines the pricing function, so exclude inaccessible and unconfigured
// records before allowing the planner to join to any line, time or expense history.
export function liveProfitFlagQuery(singleJob: boolean) {
  const jobScope = `SELECT j.id,j.title,j.created_at,a.owner_id,a.member_ids,a.crew_ids
    FROM jobs j JOIN fsm.job_access a ON(a.tenant_id,a.id)=(j.tenant_id,j.id)
    WHERE j.tenant_id=$1 AND j.kind='one_off' AND j.status<>'archived'
      AND ($4='all' OR a.owner_id=$5 OR ($4 IN('assigned','crew') AND $5=ANY(a.member_ids))
        OR ($4='crew' AND a.crew_ids && $6::uuid[]))`;
  const scoped = singleJob
    ? `WITH scoped AS MATERIALIZED (
        ${jobScope} AND j.id=$3 AND EXISTS (
          SELECT FROM profit_thresholds pr WHERE pr.tenant_id=j.tenant_id AND pr.enabled
            AND (pr.scope='account' OR (pr.scope='job' AND pr.job_id=j.id)
              OR (pr.scope='job_type' AND pr.job_type=j.job_type))
        )
      )`
    : `WITH rules AS MATERIALIZED (
        SELECT scope,job_type,job_id FROM profit_thresholds WHERE tenant_id=$1 AND enabled AND $3::uuid IS NULL
      ), matching_ids AS (
        SELECT job_id id FROM rules WHERE scope='job'
        UNION
        SELECT j.id FROM rules r JOIN jobs j ON j.tenant_id=$1 AND j.job_type=r.job_type
          WHERE r.scope='job_type' AND j.kind='one_off' AND j.status<>'archived'
        UNION
        SELECT j.id FROM jobs j WHERE j.tenant_id=$1 AND j.kind='one_off' AND j.status<>'archived'
          AND EXISTS(SELECT FROM rules WHERE scope='account')
      ), scoped AS MATERIALIZED (
        SELECT eligible.* FROM matching_ids m CROSS JOIN LATERAL (
          ${jobScope} AND j.id=m.id
          -- Keep the access-view lookup parameterized by the matching candidate.
          OFFSET 0
        ) eligible
      )`;
  return `${scoped}
    SELECT s.id,s.title,s.owner_id,s.member_ids,s.crew_ids,v.threshold_bps AS "thresholdBps",
      round((v.revenue::numeric-v.material-v.labor-v.expenses)*10000/nullif(v.revenue,0))::double precision AS "marginBps"
    FROM scoped s JOIN tenants t ON t.id=$1
    CROSS JOIN LATERAL fsm.one_off_profit(t.id,s.id,coalesce($2::date,(now() AT TIME ZONE t.timezone)::date)) v
    WHERE v.below ORDER BY s.created_at DESC,s.id DESC LIMIT 5`;
}

export async function liveProfitFlags(db:PoolClient,p:TrustedPolicyContext,asOf?:string,jobId?:string){
  if (!readsProfitFlags(p)) return [];
  const scope=grantedScope(p.grants,'jobs','read');
  if (!scope) return [];
  const job=jobId===undefined ? null : id(jobId);
  const values=[p.account.id,asOf ? day(asOf) : null,job,scope,p.principal.memberId,p.principal.crewIds ?? []];
  const rows=(await db.query(liveProfitFlagQuery(job!==null),values)).rows;
  return rows.filter(r=>visible(p,r as DigestJob));
}
async function eligibleRecipients(db: PoolClient, t: string) {
  // Resolve each recipient's live grants rather than trusting a mailing list or the scheduling actor.
  const rows = (
    await db.query(
      `SELECT m.id,m.role_key,t.access_state,t.country,t.channel,statement_timestamp() stamp,
 jsonb_build_object('plan',s.plan,'status',s.state,'startsAt',lower(s.valid_during),'endsAt',upper(s.valid_during),'customAgreement',CASE WHEN s.plan='Custom' THEN jsonb_build_object('signed',s.signed_contract_ref IS NOT NULL,'basePlan',s.custom_base_plan,'seats',s.included_seats) END) subscription,
 ARRAY(SELECT cm.crew_id FROM fsm.current_crew_memberships cm WHERE (cm.tenant_id,cm.member_id)=(m.tenant_id,m.id)) crews,
 COALESCE((SELECT jsonb_agg(to_jsonb(g)) FROM (SELECT capability resource,action,scope,'allow' effect,'preset' source FROM role_capabilities r WHERE r.role_key=m.role_key
 UNION ALL SELECT capability resource,action,scope,effect,'override' source FROM member_permissions p WHERE (p.tenant_id,p.member_id)=(m.tenant_id,m.id)) g),'[]') grants
 FROM members m JOIN tenants t ON m.tenant_id=t.id JOIN subscriptions s ON s.tenant_id=t.id AND s.valid_during @> statement_timestamp()
 WHERE t.id=$1 AND m.state='active' AND m.role_key IN('owner','admin') AND t.access_state='open' AND s.state IN ('trial','paid')`,
      [t]
    )
  ).rows;
  return rows.map(
    (r): TrustedPolicyContext => ({
      asOf: r.stamp.toISOString(),
      transport: 'authenticated_service',
      principal: {
        kind: 'member',
        role: r.role_key,
        active: true,
        expiresAt: new Date(r.stamp.getTime() + 30000).toISOString(),
        id: r.id,
        memberId: r.id,
        tenantId: t,
        crewIds: r.crews,
      },
      grants: r.grants,
      account: {
        id: t,
        access: r.access_state,
        channel: r.channel,
        country: r.country,
        subscription: r.subscription,
        addons: [],
      },
    })
  );
}
async function digestJobs(db: PoolClient, t: string) {
  return (
    await db.query<DigestJob>(
      `SELECT j.id,j.title,j.kind,j.job_type,a.owner_id,a.member_ids,a.crew_ids FROM jobs j
 JOIN fsm.job_access a ON(a.tenant_id,a.id)=(j.tenant_id,j.id) WHERE j.tenant_id=$1 AND j.kind='one_off' AND j.status<>'archived' ORDER BY j.id`,
      [t]
    )
  ).rows;
}
async function queueDigest(db: PoolClient, t: string, date: string, requester?: TrustedPolicyContext) {
  const recipients = await eligibleRecipients(db, t),
    entries: { job: DigestJob; line: string }[] = [];
  for (const j of await digestJobs(db, t)) {
    if (!recipients.some((p) => visible(p, j))) continue;
    const q = await calculate(db, t, j.id, j.kind, j.job_type, date);
    if (!q.below) continue;
    await db.query(
      `INSERT INTO profit_alerts(tenant_id,job_id,threshold_id,as_of,revenue_minor,cost_minor) VALUES($1,$2,$3,$4,$5,$6)
 ON CONFLICT(tenant_id,job_id,as_of) DO UPDATE SET threshold_id=excluded.threshold_id,revenue_minor=excluded.revenue_minor,cost_minor=excluded.cost_minor`,
      [t, j.id, q.thresholdId, date, q.revenueMinor, q.costMinor]
    );
    entries.push({ job: j, line: j.title + ' — ' + ((q.marginBps ?? 0) / 100).toFixed(2) + '%' });
  }
  for (const recipient of recipients) {
    const list = entries.filter((e) => visible(recipient, e.job));
    if (!list.length) continue;
    const dig = (
      await db.query(
        'INSERT INTO profit_digests(tenant_id,recipient_id,local_date,job_ids) VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,recipient_id,local_date) DO NOTHING RETURNING id',
        [t, recipient.principal.id, date, list.map((e) => e.job.id)]
      )
    ).rows[0];
    if (dig)
      await db.query(
        "INSERT INTO workforce_notifications(tenant_id,member_id,kind,source_id,due_at,subject,body) VALUES($1,$2,'profit_digest',$3,now(),$4,$5)",
        [
          t,
          recipient.principal.id,
          dig.id,
          'Daily job profitability · ' + date,
          list.map((e) => e.line).join('\n'),
        ]
      );
  }
  return {
    asOf: date,
    jobIds: entries.filter((e) => !requester || visible(requester, e.job)).map((e) => e.job.id),
  };
}
export async function digestProfit(db: PoolClient, c: WorkContext, i: { commandId: string; asOf: string }) {
  access(c, 'OPS103', tenantTarget(c));
  const date = day(i.asOf);
  const receipt = await command(db, c, 'profit.digest', i, () =>
    queueDigest(db, c.actor.tenantId, date, c.policy)
  );
  const ids = (await digestJobs(db, c.actor.tenantId)).filter((j) => visible(c.policy, j)).map((j) => j.id);
  return { ...receipt, jobIds: receipt.jobIds.filter((job) => ids.includes(job)) };
}
export async function runScheduledDigest(db: PoolClient, t: string, clock?: Date) {
  const due = (
    await db.query(
      `INSERT INTO workforce_digest_days(tenant_id,local_date)
 SELECT t.id,(coalesce($2::timestamptz,statement_timestamp()) AT TIME ZONE t.timezone)::date FROM tenants t JOIN subscriptions s ON s.tenant_id=t.id
 WHERE t.id=$1 AND t.access_state='open' AND s.valid_during @> statement_timestamp() AND s.state IN('paid','trial')
 AND (s.plan IN('Solo','Crew','Plus') OR s.plan='Custom' AND s.custom_base_plan='Plus') AND (coalesce($2::timestamptz,statement_timestamp()) AT TIME ZONE t.timezone)::time>='18:00'
 AND EXISTS(SELECT FROM profit_thresholds p WHERE p.tenant_id=t.id AND p.enabled) ON CONFLICT DO NOTHING
 RETURNING to_char(local_date,'YYYY-MM-DD') local_date`,
      [t, clock ?? null]
    )
  ).rows[0];
  if (!due) return false;
  await queueDigest(db, t, due.local_date);
  return true;
}
export async function deliverProfitMail(db: PoolClient, t: string) {
  const n = (
    await db.query(
      `SELECT n.id,n.member_id,n.source_id,n.subject,n.body,fsm.workforce_recipient(n.tenant_id,n.member_id) recipient
 FROM workforce_notifications n JOIN subscriptions s ON s.tenant_id=n.tenant_id AND s.valid_during @> statement_timestamp() JOIN tenants a ON a.id=n.tenant_id
 WHERE n.tenant_id=$1 AND a.access_state='open' AND (s.plan IN('Solo','Crew','Plus') OR s.plan='Custom' AND s.custom_base_plan='Plus') AND s.state IN('paid','trial')
 AND n.kind='profit_digest' AND n.delivered_at IS NULL AND n.next_attempt_at<=now() ORDER BY n.due_at,n.id LIMIT 1 FOR UPDATE OF n SKIP LOCKED`,
      [t]
    )
  ).rows[0];
  if (!n) return false;
  const recipient = (await eligibleRecipients(db, t)).find((p) => p.principal.id === n.member_id);
  const snapshot = (
    await db.query('SELECT job_ids FROM profit_digests WHERE tenant_id=$1 AND id=$2', [t, n.source_id])
  ).rows[0]?.job_ids as string[] | undefined;
  const allowedIds = recipient
    ? (await digestJobs(db, t)).filter((j) => visible(recipient, j)).map((j) => j.id)
    : [];
  const permitted = !!n.recipient && !!snapshot?.length && snapshot.every((id) => allowedIds.includes(id));
  if (permitted) {
    if (
      (process.env.FSM_WORKFORCE_MAIL_MODE ??
        (process.env.NODE_ENV === 'production' ? 'production' : 'simulator')) === 'production'
    ) {
      const sent = await new ProductionQuoteMessenger().send(db, {
        tenantId: t,
        id: n.id,
        channel: 'email',
        recipient: n.recipient,
        subject: n.subject,
        body: n.body,
        files: [],
      });
      if (sent.state !== 'sent') {
        await db.query(
          "UPDATE workforce_notifications SET attempts=attempts+1,next_attempt_at=now()+interval '15 minutes' WHERE tenant_id=$1 AND id=$2",
          [t, n.id]
        );
        return false;
      }
    } else
      await db.query(
        'INSERT INTO workforce_mailbox(tenant_id,id,recipient,subject,body) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
        [t, n.id, n.recipient, n.subject, n.body]
      );
  }
  await db.query('UPDATE workforce_notifications SET delivered_at=now() WHERE tenant_id=$1 AND id=$2', [
    t,
    n.id,
  ]);
  if (permitted)
    await db.query('UPDATE profit_digests SET sent_at=now() WHERE tenant_id=$1 AND id=$2', [t, n.source_id]);
  return true;
}
