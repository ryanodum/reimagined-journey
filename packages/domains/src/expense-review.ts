import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type {
  ExpenseWorkspace,
  ExpenseDraft,
  ExpenseView,
  ExpenseReview,
} from '../../contracts/src/expense-intake.ts';
import {
  access,
  bad,
  deny,
  command,
  conflict,
  day,
  id,
  lost,
  note,
  workJob,
  tenantTarget,
  config,
  memberTarget,
  type WorkContext,
} from './workforce-access.ts';
import { allowedExpense, expenseTarget, forwardDomain } from './expense-upload.ts';
import { canReviewExpense, logExpense, type ExpenseInput } from './workforce-costs.ts';

type ExpenseSubmission = Pick<ExpenseView,'id'|'title'|'date'|'amountMinor'|'currency'|'workerId'> & {
  state: 'pending'|'rejected';
};

export async function expenseWorkspace(
  db: PoolClient,
  c: WorkContext,
  search = '',
  jobId?: string,
  offset = 0,
): Promise<ExpenseWorkspace & {submissions:ExpenseSubmission[]}> {
  access(c, 'OPS098', expenseTarget(c), 'read');
  const t = c.actor.tenantId,
    q = note(search, 200);
  if (!Number.isInteger(offset) || offset < 0 || offset > 10000000) return bad('Invalid expense offset.');
  if (
    !(
      await db.query('SELECT FROM expense_categories WHERE tenant_id=$1 AND retired_at IS NULL LIMIT 1', [
        t,
      ])
    ).rowCount
  ) {
    const a =
      (
        await db.query(
          "SELECT id FROM chart_accounts WHERE tenant_id=$1 AND control_role='expense.intake.general'",
          [t],
        )
      ).rows[0] ??
      (
        await db.query(
          "INSERT INTO chart_accounts(tenant_id,code,name,kind,control_role) VALUES($1,'FW-GENERAL-EXPENSE','General operating expenses','expense','expense.intake.general') RETURNING id",
          [t],
        )
      ).rows[0];
    await db.query(
      "INSERT INTO expense_categories(tenant_id,code,name,account_id) VALUES($1,'fw-general','General expenses',$2) ON CONFLICT(tenant_id,code) DO NOTHING",
      [t, a.id],
    );
  }
  if (jobId) await workJob(db, c, jobId);
  const actorCrews = (
    await db.query<{ crew_id: string }>(
      'SELECT crew_id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND member_id=$2',
      [t, c.actor.memberId],
    )
  ).rows.map((x) => x.crew_id);
  c = { ...c, policy: { ...c.policy, principal: { ...c.policy.principal, crewIds: actorCrews } } };
  const members = (
    await db.query<{ id: string; crew_ids: string[] }>(
      `SELECT m.id,ARRAY(SELECT crew_id FROM fsm.current_crew_memberships cm WHERE cm.tenant_id=m.tenant_id AND cm.member_id=m.id) crew_ids FROM members m WHERE m.tenant_id=$1`,
      [t],
    )
  ).rows;
  const owners: string[] = [],
    ocrReaders = new Set<string>();
  for (const m of members) {
    const target = { tenantId: t, id: m.id, ownerId: m.id, memberIds: [m.id], crewIds: m.crew_ids };
    try {
      access(c, 'OPS098', target, 'read');
      owners.push(m.id);
    } catch (e) {
      if ((e as { code: string }).code !== 'FORBIDDEN') throw e;
      continue;
    }
    try {
      access(c, 'EXT-003', target, 'read');
      ocrReaders.add(m.id);
    } catch (e) {
      if ((e as { code: string }).code !== 'FORBIDDEN') throw e;
    }
  }
  const jobRows = (
    await db.query<{
      id: string;
      number: string;
      title: string;
      client_id: string;
      owner_id: string | null;
      member_ids: string[];
      crew_ids: string[];
    }>(
      `SELECT j.id,j.job_number::text number,j.title,j.client_id,a.owner_id,a.member_ids,a.crew_ids FROM jobs j JOIN fsm.job_access a ON(a.tenant_id,a.id)=(j.tenant_id,j.id) WHERE j.tenant_id=$1 ORDER BY j.job_number`,
      [t],
    )
  ).rows;
  const visibleJobs: ExpenseWorkspace['jobs'] = [];
  for (const job of jobRows) {
    try {
      access(
        c,
        'OPS059',
        {
          id: job.id,
          tenantId: t,
          customerId: job.client_id,
          ownerId: job.owner_id ?? undefined,
          memberIds: job.member_ids,
          crewIds: job.crew_ids,
        },
        'read',
      );
      visibleJobs.push({ id: job.id, number: job.number, title: job.title });
    } catch (e) {
      if ((e as { code: string }).code !== 'FORBIDDEN') throw e;
    }
  }
  const allowedJobs = new Set(visibleJobs.map((j) => j.id));
  const drafts = (
    await db.query<ExpenseDraft & { owner: string; mode: string }>(
      `SELECT d.id,d.revision,s.id "batchId",a.display_name "name",d.state,s.channel,s.member_id owner,s.requested_mode mode,d.supplier,d.invoice_reference "invoiceReference",d.po_reference "poReference",to_char(d.document_date,'YYYY-MM-DD') date,d.total_minor::text "amountMinor",d.currency,d.proposed_job_id "proposedJobId",s.job_hint_id "sourceJobId",d.match_reason "matchReason",d.review_note "reviewNote",
 (SELECT jsonb_agg(jsonb_build_object('id',f.asset_id,'name',f.name,'mime',f.mime) ORDER BY f.ordinal) FROM expense_file_slots f WHERE f.tenant_id=d.tenant_id AND f.batch_id=s.id AND (s.channel IN ('mobile','job') OR f.ordinal=d.ordinal)) files
 FROM ocr_documents d JOIN ocr_submissions s ON(s.tenant_id,s.id)=(d.tenant_id,d.submission_id) JOIN media_assets a ON(a.tenant_id,a.id)=(d.tenant_id,d.asset_id)
 WHERE d.tenant_id=$1 AND s.member_id=ANY($2::uuid[]) AND d.state NOT IN('approved','rejected') AND ($3::uuid IS NULL OR d.proposed_job_id=$3 OR s.job_hint_id=$3)
 AND ($4='' OR strpos(lower(concat_ws(' ',d.supplier,d.invoice_reference,a.display_name)),lower($4))>0)
 ORDER BY s.created_at DESC,d.ordinal LIMIT 100 OFFSET $5`,
      [t, owners, jobId ?? null, q, offset],
    )
  ).rows
    .filter((d) => d.mode === 'manual' || ocrReaders.has(d.owner))
    .map(({ owner, mode, ...d }) => ({
      ...d,
      sourceJobId: d.sourceJobId && allowedJobs.has(d.sourceJobId) ? d.sourceJobId : null,
      proposedJobId: d.proposedJobId && allowedJobs.has(d.proposedJobId) ? d.proposedJobId : null,
      matchReason: d.proposedJobId && !allowedJobs.has(d.proposedJobId) ? null : d.matchReason,
    }));
  const expenses = (
    await db.query<ExpenseView>(
      `SELECT id,revision,title,supplier,to_char(expense_on,'YYYY-MM-DD') date,amount_minor::text "amountMinor",currency,job_id "jobId",worker_id "workerId",category_id "categoryId",reimbursable,paid_period_id IS NOT NULL paid,receipt_reference "receiptReference",receipt_asset_id "receiptAssetId"
 FROM expenses WHERE tenant_id=$1 AND worker_id=ANY($2::uuid[]) AND ($3::uuid IS NULL OR job_id=$3) AND ($4='' OR strpos(lower(concat_ws(' ',supplier,title)),lower($4))>0) ORDER BY expense_on DESC,id LIMIT 100 OFFSET $5`,
      [t, owners, jobId ?? null, q, offset],
    )
  ).rows.map((e) => ({ ...e, jobId: e.jobId && allowedJobs.has(e.jobId) ? e.jobId : null }));
  let canForward = false;
  try {
    access(c, 'EXT-002', tenantTarget(c));
    canForward = true;
  } catch (e) {
    if ((e as { code?: string }).code !== 'FORBIDDEN') throw e;
  }
  const tag = canForward
    ? (await db.query('SELECT address_key FROM expense_dropboxes WHERE tenant_id=$1 AND active', [t]))
        .rows[0]?.address_key
    : null;
  return {
    jobs: visibleJobs,
    ...(await db.query<{currency:string;today:string}>(
      'SELECT currency,(now() AT TIME ZONE timezone)::date::text today FROM tenants WHERE id=$1', [t]
    )).rows[0],
    canScan: allowedExpense(c, 'EXT-005', undefined, undefined, true),
    canForward,
    forwardAddress: tag ? tag + '@' + forwardDomain() : null,
    categories: (
      await db.query(
        'SELECT id,name FROM expense_categories WHERE tenant_id=$1 AND retired_at IS NULL ORDER BY name',
        [t],
      )
    ).rows,
    expenses,
    submissions: (await db.query<ExpenseSubmission>(
      `SELECT id,expense_review_state AS state,expense_submission->>'title' AS title,
         expense_submission->>'expenseOn' AS date,expense_submission->>'amountMinor' AS "amountMinor",
         expense_submission->>'currency' AS currency,expense_submission->>'workerId' AS "workerId"
       FROM workforce_commands WHERE tenant_id=$1 AND expense_review_state IN ('pending','rejected')
         AND (expense_submission->>'workerId')::uuid=ANY($2::uuid[])
         AND ($3::uuid IS NULL OR (expense_submission->>'jobId')::uuid=$3)
         AND ($4='' OR strpos(lower(concat_ws(' ',expense_submission->>'supplier',expense_submission->>'title')),lower($4))>0)
       ORDER BY date DESC,id LIMIT 100 OFFSET $5`, [t, owners, jobId ?? null, q, offset]
    )).rows,
    drafts,
  };
}
export async function reviewReceipt(db: PoolClient, c: WorkContext, docId: string, i: ExpenseReview) {
  const t = c.actor.tenantId,
    r = (
      await db.query(
        `SELECT d.*,d.document_date::text document_day,s.requested_mode,s.member_id,s.job_hint_id FROM ocr_documents d JOIN ocr_submissions s ON(s.tenant_id,s.id)=(d.tenant_id,d.submission_id) WHERE d.tenant_id=$1 AND d.id=$2 FOR UPDATE OF d`,
        [t, id(docId)],
      )
    ).rows[0];
  if (!r) return lost('Receipt draft unavailable.');
  const b = await memberTarget(db, c, r.member_id, r.id);
  access(b.ctx, r.requested_mode === 'manual' ? 'OPS096' : 'EXT-004', b.target);
  return command(db, c, 'expense.review', { ...i, docId } as ExpenseReview, async () => {
    if (!['extracted', 'needs_manual'].includes(r.state) || r.revision !== i.revision)
      return conflict('This draft has changed. Refresh to review.');
    if (!['approve', 'reject', 'save'].includes(i.action)) return bad('Choose a valid review action.');
    const supplier = i.supplier === undefined ? r.supplier : note(i.supplier, 200),
      reference = i.reference === undefined ? r.invoice_reference : note(i.reference, 200);
    const date =
      i.date === undefined
        ? r.document_day
        : day(i.date);
    const amount = i.amountMinor ?? r.total_minor,
      job = i.jobId === undefined ? r.proposed_job_id : i.jobId;
    if (job) await workJob(db, c, job);
    if (amount != null && (!/^-?\d{1,18}$/.test(amount) || BigInt(amount) === 0n))
      return bad('Enter a non-zero expense amount.');
    const currency = (await config(db, t)).currency;
    if (i.action === 'approve' && r.currency && r.currency !== currency)
      return bad('Foreign-currency receipts require an explicit conversion before posting.');
    const state = i.action === 'approve' ? 'approved' : i.action === 'reject' ? 'rejected' : r.state;
    await db.query(
      'UPDATE ocr_documents SET state=$3,supplier=$4,invoice_reference=$5,total_minor=$6,document_date=$7,proposed_job_id=$8,reviewer_id=$9,reviewed_at=now(),revision=revision+1 WHERE tenant_id=$1 AND id=$2',
      [t, docId, state, supplier ?? null, reference || null, amount, date, job, c.actor.memberId],
    );
    let expenseId: null | string = null;
    let approvalState: string | undefined;
    if (i.action === 'approve') {
      if (!i.categoryId || !date || !amount || !note(i.title, 300))
        return bad('Choose a category, date, amount and title to post.');
      const posted = await logExpense(db, c, {
        commandId: randomUUID(),
        jobId: job,
        workerId: r.member_id,
        categoryId: i.categoryId,
        amountMinor: String(amount),
        expenseOn: date,
        title: i.title!,
        supplier,
        receiptReference: reference,
        receiptAssetId: r.asset_id,
        ocrDocumentId: docId,
        reimbursable: i.reimbursable ?? false,
      });
      expenseId = posted.id;
      approvalState = posted.approvalState;
    }
    return { id: docId, state, revision: i.revision + 1, expenseId, approvalState };
  });
}
export async function editExpense(
  db: PoolClient,
  c: WorkContext,
  expenseId: string,
  i: ExpenseInput & { revision: number },
) {
  const t = c.actor.tenantId,
    r = (
      await db.query('SELECT * FROM expenses WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [t, id(expenseId)])
    ).rows[0];
  if (!r) return lost('Expense unavailable.');
  const b = await memberTarget(db, c, r.worker_id, r.id);
  access(b.ctx, 'OPS098', b.target, 'write', 'editFieldExpense');
  if (!canReviewExpense(b)) return deny();
  return command(db, c, 'expense.edit', { ...i, expenseId } as ExpenseInput, async () => {
    if (r.paid_period_id || r.approved_at || r.revision !== i.revision)
      return conflict('This expense is locked or has changed.');
    if (
      i.workerId !== r.worker_id ||
      i.reimbursable !== r.reimbursable ||
      (i.receiptAssetId && i.receiptAssetId !== r.receipt_asset_id)
    )
      return bad('The worker, receipt, and reimbursement basis are fixed for this posted expense.');
    const title = note(i.title, 300),
      supplier = note(i.supplier, 200),
      date = day(i.expenseOn);
    if (
      !title ||
      !/^-?\d{1,18}$/.test(i.amountMinor) ||
      BigInt(i.amountMinor) === 0n ||
      (i.reimbursable && BigInt(i.amountMinor) < 0n)
    )
      return bad('Invalid title or amount.');
    const j = i.jobId ? await workJob(db, c, i.jobId) : null;
    if (j && j.row.currency !== r.currency) return bad('The job currency differs from the expense.');
    if (
      i.reimbursable &&
      (
        await db.query(
          "SELECT FROM pay_periods WHERE tenant_id=$1 AND status<>'open' AND ($2 BETWEEN starts_on AND ends_on OR $3 BETWEEN starts_on AND ends_on)",
          [t, date, r.expense_on],
        )
      ).rowCount
    )
      return conflict('The expense pay period is locked.');
    const cat = (
      await db.query(
        'SELECT account_id FROM expense_categories WHERE tenant_id=$1 AND id=$2 AND retired_at IS NULL',
        [t, id(i.categoryId)],
      )
    ).rows[0];
    if (!cat) return lost('Category unavailable.');
    const ref = note(i.receiptReference, 200) || null;
    if (
      ref &&
      (
        await db.query(
          'SELECT FROM expenses WHERE tenant_id=$1 AND id<>$2 AND lower(receipt_reference)=lower($3)',
          [t, expenseId, ref],
        )
      ).rowCount
    )
      return conflict('This receipt reference is already recorded.');
    const rev = randomUUID(),
      newId = randomUUID();
    await db.query(
      `INSERT INTO journal_entries(tenant_id,id,document_key,event_type,idempotency_key,effective_on,currency,memo,reversal_of,created_by)
 SELECT tenant_id,$3,document_key,'expense.corrected.reversal',$4,effective_on,currency,$5,id,$6 FROM journal_entries WHERE tenant_id=$1 AND id=$2 AND posted`,
      [t, r.entry_id, rev, i.commandId + '.reverse', title, c.actor.memberId],
    );
    await db.query(
      'INSERT INTO journal_lines(tenant_id,entry_id,sequence,account_id,client_id,job_id,debit_minor,credit_minor) SELECT tenant_id,$3,sequence,account_id,client_id,job_id,credit_minor,debit_minor FROM journal_lines WHERE tenant_id=$1 AND entry_id=$2',
      [t, r.entry_id, rev],
    );
    await db.query(
      `INSERT INTO journal_entries(tenant_id,id,document_key,event_type,idempotency_key,effective_on,currency,memo,created_by) VALUES($1,$2,$3,'expense.corrected.replacement',$4,$5,$6,$7,$8)`,
      [
        t,
        newId,
        'expense:' + expenseId,
        i.commandId + '.replace',
        date,
        r.currency,
        title,
        c.actor.memberId,
      ],
    );
    await db.query(
      `INSERT INTO journal_lines(tenant_id,entry_id,sequence,account_id,client_id,job_id,debit_minor,credit_minor) SELECT tenant_id,$3,sequence,CASE WHEN sequence=1 THEN $4 ELSE account_id END,$5,$6,CASE WHEN (sequence=1)=($7::bigint>0) THEN abs($7::bigint) ELSE 0 END,CASE WHEN (sequence=1)<>($7::bigint>0) THEN abs($7::bigint) ELSE 0 END FROM journal_lines WHERE tenant_id=$1 AND entry_id=$2`,
      [t, r.entry_id, newId, cat.account_id, j?.row.client_id ?? null, i.jobId ?? null, i.amountMinor],
    );
    await db.query('UPDATE journal_entries SET posted=true WHERE tenant_id=$1 AND id=ANY($2::uuid[])', [
      t,
      [rev, newId],
    ]);
    await db.query(
      'INSERT INTO expense_edits(tenant_id,command_id,expense_id,reversal_id,replacement_id) VALUES($1,$2,$3,$4,$5)',
      [t, i.commandId, expenseId, rev, newId],
    );
    await db.query(
      'UPDATE expenses SET revision=revision+1,entry_id=$3,title=$4,supplier=$5,expense_on=$6,category_id=$7,job_id=$8,amount_minor=$9,receipt_reference=$10 WHERE tenant_id=$1 AND id=$2',
      [
        t,
        expenseId,
        newId,
        title,
        supplier || null,
        date,
        i.categoryId,
        i.jobId ?? null,
        i.amountMinor,
        ref,
      ],
    );
    return { id: expenseId, revision: i.revision + 1, entryId: newId };
  });
}
