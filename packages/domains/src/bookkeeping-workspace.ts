import { recentPayoutLines, unmatchedPayout } from './bookkeeping-payouts.ts';
import type { PoolClient } from 'pg';
import { id, deny, lost } from './workforce-access.ts';
import { bookCheck, type BookContext } from './bookkeeping-access.ts';
import { bookReport } from './bookkeeping-reports.ts';
export async function periodReconciliations(db: PoolClient, c: BookContext, periodId?: string) {
  return (
    await db.query(
      `SELECT p.id AS "periodId",f.id AS "feedId",f.institution AS name,r.statement_minor::text AS "statementMinor",
      r.reviewed_at AS "reviewedAt",balance.ledger::text AS "ledgerMinor",
      CASE WHEN r.reviewed_at IS NULL THEN 'pending' WHEN r.statement_minor=balance.ledger THEN 'reviewed' ELSE 'stale' END AS status
     FROM book_periods p JOIN bank_feeds f ON f.tenant_id=p.tenant_id AND f.engagement_id=$2
     LEFT JOIN book_reconciliations r ON(r.tenant_id,r.period_id,r.feed_id)=(p.tenant_id,p.id,f.id)
     CROSS JOIN LATERAL (
       SELECT coalesce(sum(l.debit_minor-l.credit_minor),0) ledger FROM journal_lines l
       JOIN journal_entries j ON(j.tenant_id,j.id)=(l.tenant_id,l.entry_id)
       WHERE l.tenant_id=f.tenant_id AND l.account_id=f.account_id AND j.posted AND j.currency=f.currency AND j.effective_on<=p.ends_on
     ) balance
     WHERE p.tenant_id=$1 AND ($3::uuid IS NULL OR p.id=$3)
       AND ((p.state<>'closed' AND f.disconnected_at IS NULL) OR (p.state='closed' AND r.reviewed_at IS NOT NULL))
     ORDER BY p.starts_on DESC,f.institution,f.id LIMIT 200`,
      [c.tenant, c.engagement, periodId ?? null]
    )
  ).rows;
}
export async function bookWorkspace(db: PoolClient, c: BookContext) {
  bookCheck(c, 'BK-05');
  const t = c.tenant,
    e = c.engagement;
  const engagement = (
    await db.query(
      'SELECT b.id,b.setup_state state,b.kickoff_at AS "kickoffAt",b.rate_quote_ref AS "quoteRef",t.display_name AS company,t.currency,to_char(now() AT TIME ZONE t.timezone,\'YYYY-MM-DD\') today FROM bookkeeping_engagements b JOIN tenants t ON t.id=b.tenant_id WHERE b.tenant_id=$1 AND b.id=$2',
      [t, e]
    )
  ).rows[0];
  const accounts = (
    await db.query(
      'SELECT id,code,name,kind,cash_flow_category AS "cashFlow" FROM chart_accounts WHERE tenant_id=$1 AND active ORDER BY kind,code',
      [t]
    )
  ).rows;
  const feeds = (
    await db.query(
      'SELECT f.id,f.bank_item_id AS "itemId",f.institution AS name,f.account_id AS "accountId",f.feed_type AS type,f.currency,f.balance_minor::text AS "balanceMinor",f.disconnected_at AS "disconnectedAt",b.mode,b.sync_error AS "syncError" FROM bank_feeds f LEFT JOIN book_bank_items b ON(b.tenant_id,b.id)=(f.tenant_id,f.bank_item_id) WHERE f.tenant_id=$1 AND f.engagement_id=$2 ORDER BY f.institution,f.id',
      [t, e]
    )
  ).rows;
  const transactions = (
    await db.query(
      `SELECT b.id,b.feed_id AS "feedId",to_char(b.effective_on,'YYYY-MM-DD') date,b.memo,b.amount_minor::text AS "amountMinor",b.state,b.suggested_category_id AS "suggestedAccount",b.approved_category_id AS "approvedAccount",b.confidence,b.entry_id AS "entryId",coalesce(j.event_type='bank.auto_categorized',false) AS "automaticallyCategorized",b.needs_amendment AS "needsAmendment",b.removed_at IS NOT NULL AS removed,b.source_snapshot->>'amountMinor' AS "sourceAmountMinor",b.source_snapshot->>'date' AS "sourceDate",
 CASE WHEN $3 AND (b.state NOT IN ('matched','posted') OR j.event_type='bank.auto_categorized') AND b.removed_at IS NULL THEN
  ARRAY(SELECT jsonb_build_object('entryId',l.entry_id,'sequence',l.sequence,'accountId',a.id,'reference',p.provider_ref,'arrival',p.arrival_on)
        ${recentPayoutLines} ${unmatchedPayout} ORDER BY p.arrival_on DESC,p.id LIMIT 10)
 ELSE ARRAY[]::jsonb[] END AS "payoutMatches"
 FROM bank_transactions b JOIN bank_feeds f ON(f.tenant_id,f.id)=(b.tenant_id,b.feed_id) LEFT JOIN journal_entries j ON (j.tenant_id,j.id)=(b.tenant_id,b.entry_id) WHERE b.tenant_id=$1 AND f.engagement_id=$2 AND (b.removed_at IS NULL OR b.needs_amendment) ORDER BY (b.needs_amendment OR b.state NOT IN ('posted','matched')) DESC,b.effective_on DESC,b.id LIMIT 200`,
      [t, e, Boolean(c.operator)]
    )
  ).rows;
  const tasks = (
    await db.query(
      'SELECT id,transaction_id AS "transactionId",period_id AS "periodId",audience,description,state,answer,resolution_reason AS "resolutionReason",to_char(due_on,\'YYYY-MM-DD\') AS "dueOn" FROM book_tasks WHERE tenant_id=$1 AND engagement_id=$2 AND ($3::boolean OR audience=\'client\') ORDER BY (state=\'resolved\'),due_on,id LIMIT 200',
      [t, e, Boolean(c.operator)]
    )
  ).rows;
  const messages = (
    await db.query(
      "SELECT id,CASE WHEN author_operator IS NULL THEN 'Subscriber' ELSE 'Bookkeeper' END speaker,body,sent_at AS \"sentAt\" FROM (SELECT * FROM book_messages WHERE tenant_id=$1 AND engagement_id=$2 ORDER BY sent_at DESC,id DESC LIMIT 200) recent ORDER BY sent_at,id",
      [t, e]
    )
  ).rows;
  const periods = (
    await db.query(
      'SELECT id,to_char(starts_on,\'YYYY-MM-DD\') AS "from",to_char(ends_on,\'YYYY-MM-DD\') AS "to",state,review_due_at AS "dueAt",closed_at AS "closedAt" FROM book_periods WHERE tenant_id=$1 ORDER BY starts_on DESC LIMIT 120',
      [t]
    )
  ).rows;
  const catchups = (
    await db.query(
      'SELECT id,to_char(first_month,\'YYYY-MM\') AS "firstMonth",months,quote_ref AS "quoteRef",state FROM catchup_assignments WHERE tenant_id=$1 AND engagement_id=$2 ORDER BY first_month DESC,id LIMIT 100',
      [t, e]
    )
  ).rows;
  const qbo = (
    await db.query(
      "SELECT count(*)::int n FROM accounting_connections WHERE tenant_id=$1 AND provider='qbo' AND active",
      [t]
    )
  ).rows[0].n;
  bookCheck(c, 'BK-06');
  const trend = (
    await db.query(
      `SELECT to_char(buckets.month_start,'YYYY-MM') AS "month",coalesce(sum(l.credit_minor-l.debit_minor) FILTER(WHERE a.kind='income'),0)::text AS "incomeMinor",coalesce(sum(l.debit_minor-l.credit_minor) FILTER(WHERE a.kind='expense'),0)::text AS "expenseMinor"
 FROM generate_series(date_trunc('month',current_date)-interval '11 months',date_trunc('month',current_date),interval '1 month') AS buckets(month_start) LEFT JOIN journal_entries j ON j.tenant_id=$1 AND j.posted AND j.effective_on>=buckets.month_start AND j.effective_on<buckets.month_start+interval '1 month' AND j.currency=$2 LEFT JOIN journal_lines l ON(l.tenant_id,l.entry_id)=(j.tenant_id,j.id) LEFT JOIN chart_accounts a ON(a.tenant_id,a.id)=(l.tenant_id,l.account_id) GROUP BY buckets.month_start ORDER BY buckets.month_start`,
      [t, engagement.currency]
    )
  ).rows.map((r) => ({ ...r, profitMinor: (BigInt(r.incomeMinor) - BigInt(r.expenseMinor)).toString() }));
  const summary = await bookReport(db, c, { kind: 'profit_loss', period: 'month', anchor: engagement.today });
  const ocr = c.operator
    ? (
        await db.query(
          'SELECT d.id,d.supplier,d.invoice_reference AS reference,d.total_minor::text AS "totalMinor",d.currency,d.state FROM ocr_documents d WHERE d.tenant_id=$1 ORDER BY d.id LIMIT 200',
          [t]
        )
      ).rows
    : [];
  return {
    simulationAvailable: process.env.NODE_ENV !== 'production',
    engagement,
    viewer: c.operator ? 'bookkeeper' : 'subscriber',
    accounts,
    feeds,
    transactions,
    tasks,
    messages,
    periods,
    catchups,
    reconciliations: await periodReconciliations(db, c),
    activeQuickBooksConnections: qbo,
    trend,
    summary,
    ocr,
  };
}

/** Resolve the source only after the authenticated operator's assignment has been rechecked. */
export async function bookExpenseSource(db: PoolClient, c: BookContext, key: string) {
  if (!c.operator) return deny();
  bookCheck(c, 'BK-05');
  const r = (
    await db.query<{ id: string; name: string; size: number }>(
      `
   SELECT a.id,a.display_name name,a.byte_length::int size FROM ocr_documents d
   JOIN media_assets a ON(a.tenant_id,a.id)=(d.tenant_id,d.asset_id)
   WHERE d.tenant_id=$1 AND d.id=$2 AND a.scan_state='ready'
   AND EXISTS(SELECT FROM expense_file_chunks f WHERE (f.tenant_id,f.asset_id)=(d.tenant_id,d.asset_id) AND seq=0)`,
      [c.tenant, id(key)]
    )
  ).rows[0];
  return r ?? lost('The expense document source is unavailable.');
}
