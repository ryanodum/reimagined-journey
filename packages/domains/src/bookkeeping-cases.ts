import { payoutLines, recentPayoutLines } from './bookkeeping-payouts.ts';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { bookCheck, bookCommand, type BookContext } from './bookkeeping-access.ts';
import { periodReconciliations } from './bookkeeping-workspace.ts';
import { id, day, note, bad, conflict, lost, deny } from './workforce-access.ts';

const seeds = [
  ['BK-SALES', 'Service income', 'income', 'operating'],
  ['BK-SUP', 'Supplies and materials', 'expense', 'operating'],
  ['BK-RENT', 'Rent and occupancy', 'expense', 'operating'],
  ['BK-OPEN', 'Opening equity', 'equity', 'financing'],
];
export async function setupBooks(
  db: PoolClient,
  c: BookContext,
  i: { commandId: string; accounts?: { code: string; name: string; kind: string; cashFlow: string }[] }
) {
  bookCheck(c, 'BK-01', true);
  return bookCommand(db, c, 'engagement.setup', i, async () => {
    const extra = i.accounts ?? [];
    if (extra.length > 100) return bad('Too many chart accounts.');
    for (const a of extra) {
      if (
        !/^[A-Z\d_-]{1,24}$/.test(a.code) ||
        !['asset', 'liability', 'equity', 'income', 'expense'].includes(a.kind) ||
        !['operating', 'investing', 'financing', 'cash'].includes(a.cashFlow) ||
        !note(a.name, 100)
      )
        return bad('Invalid chart account.');
      if (
        (await db.query('SELECT FROM chart_accounts WHERE tenant_id=$1 AND code=$2', [c.tenant, a.code]))
          .rowCount
      )
        return conflict('Chart code already exists.');
      await db.query(
        'INSERT INTO chart_accounts(tenant_id,code,name,kind,cash_flow_category) VALUES($1,$2,$3,$4,$5)',
        [c.tenant, a.code, a.name, a.kind, a.cashFlow]
      );
    }
    for (const a of seeds)
      await db.query(
        'INSERT INTO chart_accounts(tenant_id,code,name,kind,cash_flow_category) VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,code) DO NOTHING',
        [c.tenant, ...a]
      );
    await db.query(
      "UPDATE bookkeeping_engagements SET setup_state='ready',kickoff_at=coalesce(kickoff_at,statement_timestamp()) WHERE tenant_id=$1 AND id=$2",
      [c.tenant, c.engagement]
    );
    return { engagementId: c.engagement, state: 'ready' };
  });
}
async function bookTxn(db: PoolClient, c: BookContext, transactionId: string) {
  const row = (
    await db.query(
      `SELECT b.*,to_char(b.effective_on,'YYYY-MM-DD') AS bank_day,f.account_id AS bank_account,f.currency,posted.event_type AS posting_type,e.id engagement,bi.cursor AS feed_cursor FROM bank_transactions b JOIN bank_feeds f ON(f.tenant_id,f.id)=(b.tenant_id,b.feed_id) LEFT JOIN book_bank_items bi ON(bi.tenant_id,bi.id)=(f.tenant_id,f.bank_item_id)
 LEFT JOIN journal_entries posted ON(posted.tenant_id,posted.id)=(b.tenant_id,b.entry_id)
 JOIN bookkeeping_engagements e ON(e.tenant_id,e.id)=(f.tenant_id,f.engagement_id) WHERE b.tenant_id=$1 AND b.id=$2 AND e.id=$3 FOR UPDATE OF b`,
      [c.tenant, id(transactionId), c.engagement]
    )
  ).rows[0];
  return row ?? lost('Bank transaction unavailable.');
}
async function closedBookDate(db: PoolClient, tenant: string, date: string) {
  const period = await db.query(
    "SELECT FROM book_periods WHERE tenant_id=$1 AND $2::date BETWEEN starts_on AND ends_on AND state='closed'",
    [tenant, date]
  );
  return Boolean(period.rowCount);
}
async function entry(
  db: PoolClient,
  c: Pick<BookContext, 'tenant' | 'member' | 'operator'>,
  args: {
    key: string;
    event: string;
    date: string;
    currency: string;
    memo: string;
    accounts: { id: string; amount: bigint }[];
    ref: string;
    reversal?: string;
  }
) {
  const eid = randomUUID(),
    t = c.tenant;
  if (
    args.accounts.length < 2 ||
    args.accounts.reduce((a, x) => a + x.amount, 0n) !== 0n ||
    args.accounts.every((x) => x.amount === 0n)
  )
    return bad('Book entry must balance.');
  if (await closedBookDate(db, t, day(args.date)))
    return conflict('The bookkeeping month is closed. Choose an open adjustment date.');
  await db.query(
    'INSERT INTO journal_entries(tenant_id,id,document_key,event_type,idempotency_key,effective_on,currency,memo,created_by,book_operator,reversal_of) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
    [
      t,
      eid,
      args.ref,
      args.event,
      args.key,
      day(args.date),
      args.currency,
      note(args.memo, 1000),
      c.member,
      c.operator,
      args.reversal ?? null,
    ]
  );
  for (const [n, a] of args.accounts.entries())
    if (a.amount !== 0n)
      await db.query(
        'INSERT INTO journal_lines(tenant_id,entry_id,sequence,account_id,debit_minor,credit_minor) VALUES($1,$2,$3,$4,$5,$6)',
        [
          t,
          eid,
          n + 1,
          a.id,
          a.amount > 0n ? a.amount.toString() : '0',
          a.amount < 0n ? (-a.amount).toString() : '0',
        ]
      );
  await db.query('UPDATE journal_entries SET posted=true WHERE tenant_id=$1 AND id=$2', [t, eid]);
  return eid;
}
// Called after the complete feed page sequence, under the same tenant lock used by
// manual review and month close. A transient change removed in a later page never posts.
export async function finalizeBankCategories(
  db: PoolClient,
  tenant: string,
  itemId: string,
  engagement: string
) {
  const pending = await db.query(
    `SELECT b.id,b.memo,b.amount_minor,b.state,b.suggested_category_id,b.approved_category_id,
       b.confidence,to_char(b.effective_on,'YYYY-MM-DD') AS bank_day,f.account_id bank_account,f.currency,
       category.kind,bank.active bank_active,p.id period_id,p.state period_state,
       (f.currency=t.currency AND CASE WHEN b.source_snapshot ? 'currency'
          THEN b.source_snapshot->>'currency'=f.currency ELSE bi.mode='simulator' END) currency_verified,
       (EXISTS(SELECT 1 ${recentPayoutLines}) OR EXISTS(SELECT FROM journal_lines l JOIN journal_entries j ON (j.tenant_id,j.id)=(l.tenant_id,l.entry_id)
         WHERE l.tenant_id=b.tenant_id AND l.account_id=f.account_id AND l.debit_minor-l.credit_minor=b.amount_minor
         AND j.effective_on=b.effective_on AND j.currency=f.currency AND j.posted
         AND NOT EXISTS(SELECT FROM journal_entries undo WHERE undo.tenant_id=j.tenant_id AND undo.reversal_of=j.id AND undo.posted)
         AND NOT EXISTS(SELECT FROM bank_transactions booked WHERE booked.tenant_id=b.tenant_id AND booked.feed_id=f.id
                        AND booked.entry_id=j.id AND booked.state IN ('posted','matched')))) possible_match
     FROM bank_transactions b JOIN bank_feeds f ON (f.tenant_id,f.id)=(b.tenant_id,b.feed_id)
     JOIN book_bank_items bi ON (bi.tenant_id,bi.id)=(f.tenant_id,f.bank_item_id)
     JOIN tenants t ON t.id=b.tenant_id
     JOIN chart_accounts bank ON (bank.tenant_id,bank.id)=(f.tenant_id,f.account_id)
     LEFT JOIN chart_accounts category ON (category.tenant_id,category.id)=(b.tenant_id,b.suggested_category_id) AND category.active
     LEFT JOIN book_periods p ON p.tenant_id=b.tenant_id AND b.effective_on BETWEEN p.starts_on AND p.ends_on
     WHERE b.tenant_id=$1 AND f.bank_item_id=$2 AND f.engagement_id=$3 AND f.disconnected_at IS NULL
       AND b.removed_at IS NULL AND b.state IN ('suggested','imported')
       AND (b.state='suggested' OR NOT EXISTS(SELECT FROM book_tasks task WHERE task.tenant_id=b.tenant_id
         AND task.transaction_id=b.id AND task.audience='bookkeeper' AND task.state<>'resolved'))
     ORDER BY b.id FOR UPDATE OF b`,
    [tenant, itemId, engagement]
  );
  for (const row of pending.rows) {
    const amount = BigInt(row.amount_minor);
    const directionFits = (amount > 0n && row.kind === 'income') || (amount < 0n && row.kind === 'expense');
    if (
      row.state === 'suggested' &&
      Number(row.confidence) >= 0.85 &&
      directionFits &&
      row.bank_active &&
      row.currency_verified &&
      row.period_state !== 'closed' &&
      !row.approved_category_id &&
      !row.possible_match
    ) {
      const posted = await entry(
        db,
        { tenant, member: null, operator: null },
        {
          key: 'bank-auto/' + row.id,
          ref: 'bank/' + row.id,
          event: 'bank.auto_categorized',
          date: row.bank_day,
          currency: row.currency,
          memo: row.memo,
          accounts: [
            { id: row.bank_account, amount },
            { id: row.suggested_category_id, amount: -amount },
          ],
        }
      );
      await db.query(
        "UPDATE bank_transactions SET state='posted',approved_category_id=suggested_category_id,entry_id=$3,reviewed_bank_date=effective_on,auto_source_category=source_snapshot->>'category' WHERE tenant_id=$1 AND id=$2",
        [tenant, row.id, posted]
      );
      await db.query(
        "UPDATE book_tasks SET state='resolved',resolved_at=now(),resolution_reason='The updated bank record was categorized automatically.' WHERE tenant_id=$1 AND transaction_id=$2 AND audience='bookkeeper' AND state<>'resolved'",
        [tenant, row.id]
      );
    } else {
      const reason = !row.currency_verified
        ? 'Verify the bank transaction currency before posting.'
        : row.period_state === 'closed'
          ? 'Review the bank transaction and choose an open adjustment date.'
          : row.possible_match
            ? 'Review the bank transaction for a possible match to an existing journal.'
            : 'Review the bank transaction category.';
      await db.query(
        `INSERT INTO book_tasks(tenant_id,engagement_id,period_id,transaction_id,audience,description,state)
         SELECT $1,$2,$3,$4,'bookkeeper',$5,'open' WHERE NOT EXISTS (
           SELECT FROM book_tasks WHERE tenant_id=$1 AND transaction_id=$4 AND audience='bookkeeper' AND state<>'resolved')`,
        [tenant, engagement, row.period_id, row.id, reason]
      );
    }
  }
}
export async function categorizeBankTransaction(
  db: PoolClient,
  c: BookContext,
  i: {
    commandId: string;
    transactionId: string;
    accountId: string;
    match?: { entryId: string; sequence: number };
    amendOn?: string;
    removalNote?: string;
  }
) {
  bookCheck(c, 'BK-03', true);
  if (!c.operator) return deny();
  return bookCommand(db, c, 'transaction.categorize', i, async () => {
    const v = await bookTxn(db, c, i.transactionId),
      acc = (
        await db.query('SELECT id,kind FROM chart_accounts WHERE tenant_id=$1 AND id=$2 AND active', [
          c.tenant,
          id(i.accountId),
        ])
      ).rows[0];
    if (!v.removed_at && 'currency' in v.source_snapshot && v.source_snapshot.currency !== v.currency)
      return conflict('The institution transaction currency does not match the linked bank account.');
    if (!acc || acc.id === v.bank_account) return bad('Choose an active counter-account.');
    let amount = BigInt(v.amount_minor),
      effective = v.bank_day as string;
    const bankDate = day(v.source_snapshot.date ?? v.bank_day);
    // The bank may have reported the deposit before the processor delivered the payout.
    // Reclassify an automatic posting only after validating the actual payout and counter-account.
    const sourceAmount = v.needs_amendment && !v.removed_at ? BigInt(v.source_snapshot.amountMinor) : amount;
    const payout = i.match && !v.removed_at && (await db.query(
      `SELECT candidate.entry_id FROM bank_feeds f
          CROSS JOIN (SELECT $1::uuid tenant_id,$6::bigint amount_minor,$7::date effective_on) b
          CROSS JOIN LATERAL(SELECT l.entry_id ${payoutLines} AND l.entry_id=$3 AND l.sequence=$4 AND a.id=$5) candidate
          WHERE f.tenant_id=$1 AND f.id=$2`,
      [c.tenant, v.feed_id, id(i.match.entryId), i.match.sequence, acc.id, sourceAmount.toString(), bankDate]
    )).rows[0];
    const correctAutomatic = !v.needs_amendment && payout && v.posting_type === 'bank.auto_categorized';
    if ((v.state === 'posted' || v.state === 'matched') && !v.needs_amendment && !correctAutomatic)
      return conflict('This transaction is already posted.');
    const adjustment = i.amendOn ? day(i.amendOn) : correctAutomatic ? bankDate : null;
    if (adjustment && (adjustment < effective || (!v.removed_at && adjustment < bankDate)))
      return bad('The adjustment cannot precede the bank transaction.');
    if (v.needs_amendment || correctAutomatic) {
      if (!adjustment || (await closedBookDate(db, c.tenant, adjustment)))
        return conflict('Choose an open adjustment date for the bank correction.');
      if (v.removed_at && v.feed_cursor === '')
        return conflict(
          'Refresh the bank feed to verify the latest institution record before reviewing this removal.'
        );
      if (v.state === 'matched') {
        const reason = v.removed_at
          ? note(i.removalNote, 500)
          : 'Replaced by a verified corrected journal line.';
        if (!reason) return bad('Document why the removed bank transaction should be unmatched.');
        if (!v.removed_at && !i.match)
          return conflict('Select the corrected source journal and line number.');
        const previous = await db.query(
          'UPDATE book_matches SET released_at=now(),released_by=$3,release_reason=$4 WHERE tenant_id=$1 AND transaction_id=$2 AND released_at IS NULL RETURNING entry_id,sequence',
          [c.tenant, v.id, c.operator, reason]
        );
        if (previous.rowCount !== 1) return conflict('The active bank match has changed.');
        if (
          !v.removed_at &&
          i.match?.entryId === previous.rows[0].entry_id &&
          i.match?.sequence === previous.rows[0].sequence
        )
          return conflict('Choose the replacement journal line for the corrected bank transaction.');
      } else {
        if (
          v.state !== 'posted' ||
          !(
            await db.query(
              `SELECT FROM journal_entries WHERE tenant_id=$1 AND id=$2 AND posted AND currency=$4
               AND document_key='bank/'||$3::text AND event_type IN ('bank.categorized','bank.auto_categorized')`,
              [c.tenant, v.entry_id, v.id, v.currency]
            )
          ).rowCount
        )
          return conflict('Only a bank-posted journal may be reversed here.');
        // A payout transfer is bank-owned. Undo this transfer and release its source
        // line without touching the processor's historical payout journal.
        await db.query(
          "UPDATE book_matches SET released_at=now(),released_by=$3,release_reason=$4 WHERE tenant_id=$1 AND transaction_id=$2 AND released_at IS NULL",
          [c.tenant, v.id, c.operator, v.removed_at ? note(i.removalNote ?? '',500) || 'Institution removed the bank deposit.' : 'Institution corrected the bank deposit.']
        );
        await entry(db, c, {
          key: 'bank-undo/' + i.commandId,
          event: 'bank.correction_reversal',
          ref: 'bank/' + v.id,
          date: adjustment,
          currency: v.currency,
          memo: 'Correct bank transaction ' + v.memo,
          reversal: v.entry_id,
          accounts: [
            { id: v.bank_account, amount: -amount },
            { id: v.approved_category_id, amount },
          ],
        });
      }
      effective = adjustment;
      if (v.removed_at) {
        await db.query(
          "UPDATE bank_transactions SET needs_amendment=false,state='imported',entry_id=NULL,reviewed_bank_date=NULL WHERE tenant_id=$1 AND id=$2",
          [c.tenant, v.id]
        );
        await db.query(
          "UPDATE book_tasks SET state='resolved',resolved_at=now(),resolution_reason='Reviewed institution removal.' WHERE tenant_id=$1 AND transaction_id=$2 AND state<>'resolved'",
          [c.tenant, v.id]
        );
        return { id: v.id, state: 'removed' };
      }
      amount = BigInt(v.source_snapshot.amountMinor);
    } else if (v.removed_at) {
      return conflict('The institution removed this transaction.');
    } else if (adjustment && (await closedBookDate(db, c.tenant, effective))) {
      effective = adjustment;
    }
    let posted: string | undefined, state = 'posted';
    if (i.match) {
      const match = (
        await db.query(
          `SELECT l.entry_id FROM journal_lines l JOIN journal_entries j ON(j.tenant_id,j.id)=(l.tenant_id,l.entry_id)
 WHERE l.tenant_id=$1 AND l.entry_id=$2 AND l.sequence=$3 AND l.account_id=$4 AND l.debit_minor-l.credit_minor=$5 AND j.posted AND j.currency=$6 AND j.effective_on=$7
 AND NOT EXISTS(SELECT FROM journal_entries reversed WHERE reversed.tenant_id=j.tenant_id AND reversed.reversal_of=j.id AND reversed.posted)`,
          [
            c.tenant,
            id(i.match.entryId),
            i.match.sequence,
            v.bank_account,
            amount.toString(),
            v.currency,
            effective,
          ]
        )
      ).rows[0];
      if (!match && !payout) return conflict('The proposed ledger match differs in date, account, currency or amount.');
      const bound = await db.query(
        'INSERT INTO book_matches(tenant_id,transaction_id,entry_id,sequence) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
        [c.tenant, v.id, i.match.entryId, i.match.sequence]
      );
      if (!bound.rowCount)
        return conflict('This journal line is already matched to another bank transaction.');
      if (match) {
        posted = match.entry_id;
        state = 'matched';
      }
    }
    if (state !== 'matched') {
      posted = await entry(db, c, {
        key: 'bank-post/' + i.commandId,
        event: 'bank.categorized',
        ref: 'bank/' + v.id,
        date: effective,
        currency: v.currency,
        memo: v.memo,
        accounts: [
          { id: v.bank_account, amount },
          { id: acc.id, amount: -amount },
        ],
      });
      state = 'posted';
    }
    await db.query(
      'UPDATE bank_transactions SET state=$3,approved_category_id=$4,entry_id=$5,reviewed_operator=$6,amount_minor=$7,reviewed_bank_date=$8,needs_amendment=false WHERE tenant_id=$1 AND id=$2',
      [c.tenant, v.id, state, acc.id, posted, c.operator, amount.toString(), bankDate]
    );
    await db.query(
      "UPDATE book_tasks SET state='resolved',resolved_at=now() WHERE tenant_id=$1 AND transaction_id=$2 AND state<>'resolved'",
      [c.tenant, v.id]
    );
    return { id: v.id, state, entryId: posted };
  });
}
export async function escalateBankTransaction(
  db: PoolClient,
  c: BookContext,
  i: { commandId: string; transactionId: string; question: string; dueOn?: string }
) {
  bookCheck(c, 'BK-03', true);
  if (!c.operator) return deny();
  const question = note(i.question, 1500);
  if (!question) return bad('A customer question is required.');
  return bookCommand(db, c, 'bank.escalate', i, async () => {
    const v = await bookTxn(db, c, i.transactionId);
    if (v.removed_at || ['posted', 'matched'].includes(v.state))
      return conflict('Only an unresolved transaction can be escalated.');
    if (
      (
        await db.query(
          "SELECT FROM book_tasks WHERE tenant_id=$1 AND transaction_id=$2 AND audience='client' AND state<>'resolved'",
          [c.tenant, v.id]
        )
      ).rowCount
    )
      return conflict('A customer task already exists.');
    const r = (
      await db.query(
        "INSERT INTO book_tasks(tenant_id,engagement_id,period_id,transaction_id,audience,description,state,due_on) SELECT $1,$2,(SELECT id FROM book_periods WHERE tenant_id=$1 AND $6::date BETWEEN starts_on AND ends_on),$3,'client',$4,'open',$5 RETURNING id",
        [c.tenant, c.engagement, v.id, question, i.dueOn ? day(i.dueOn) : null, v.effective_on]
      )
    ).rows[0];
    await db.query(
      "UPDATE book_tasks SET state='resolved',resolved_at=now(),resolution_reason='The specialist asked the customer for clarification.' WHERE tenant_id=$1 AND transaction_id=$2 AND audience='bookkeeper' AND state<>'resolved'",
      [c.tenant, v.id]
    );
    await db.query("UPDATE bank_transactions SET state='escalated' WHERE tenant_id=$1 AND id=$2", [
      c.tenant,
      v.id,
    ]);
    return r;
  });
}
export async function answerBookTask(
  db: PoolClient,
  c: BookContext,
  i: { commandId: string; taskId: string; answer: string }
) {
  bookCheck(c, 'BK-03', true);
  const answer = note(i.answer, 3000);
  if (!c.member || !answer) return bad('An authorized customer reply is required.');
  return bookCommand(db, c, 'task.answer', i, async () => {
    const r = (
      await db.query(
        "UPDATE book_tasks SET answer=$4,answered_by=$5,state='answered' WHERE tenant_id=$1 AND engagement_id=$2 AND id=$3 AND audience='client' AND state='open' RETURNING id,state",
        [c.tenant, c.engagement, id(i.taskId), answer, c.member]
      )
    ).rows[0];
    return r ?? conflict('The customer task is closed or has changed.');
  });
}
export async function resolveBookTask(
  db: PoolClient,
  c: BookContext,
  i: { commandId: string; taskId: string; reason: string }
) {
  bookCheck(c, 'BK-03', true);
  if (!c.operator) return deny();
  const reason = note(i.reason, 500);
  if (!reason) return bad('Describe how the task was resolved.');
  return bookCommand(db, c, 'task.resolve', i, async () => {
    const task = await db.query(
      "UPDATE book_tasks SET state='resolved',resolved_at=now(),resolution_reason=$4 WHERE tenant_id=$1 AND engagement_id=$2 AND id=$3 AND transaction_id IS NULL AND state<>'resolved' RETURNING id,state",
      [c.tenant, c.engagement, id(i.taskId), reason]
    );
    return (
      task.rows[0] ??
      conflict('Review linked bank transactions in the bank feed before resolving their tasks.')
    );
  });
}
export async function sendBookMessage(
  db: PoolClient,
  c: BookContext,
  i: { commandId: string; body: string; channel?: 'in_app' | 'email' | 'sms' }
) {
  bookCheck(c, 'BK-09', true);
  const content = note(i.body, 5000),
    channel = i.channel ?? 'in_app';
  if (!content || !['in_app', 'email', 'sms'].includes(channel))
    return bad('Enter a message and select a supported channel.');
  if (channel === 'sms' && content.length > 1600) return bad('Text messages have a 1,600-character maximum.');
  return bookCommand(db, c, 'case.message', i, async () => {
    const msg = (
      await db.query(
        'INSERT INTO book_messages(tenant_id,engagement_id,author_id,author_operator,channel,body,sent_at) VALUES($1,$2,$3,$4,$5,$6,statement_timestamp()) RETURNING id,sent_at AS "sentAt"',
        [c.tenant, c.engagement, c.member, c.operator, channel, content]
      )
    ).rows[0];
    if (channel !== 'in_app') {
      const recipient = (
        await db.query('SELECT fsm.book_destination($1,$2,$3,$4) AS recipient', [
          c.tenant,
          c.engagement,
          !c.operator,
          channel,
        ])
      ).rows[0]?.recipient;
      if (!recipient) return conflict('No verified destination or channel consent exists for this engagement.');
      await db.query(
        'INSERT INTO book_notice_deliveries(tenant_id,id,engagement_id,recipient,channel,to_operator) VALUES($1,$2,$3,$4,$5,$6)',
        [c.tenant, msg.id, c.engagement, recipient, channel, !c.operator]
      );
    }
    return msg;
  });
}
export async function beginBookMonth(db: PoolClient, c: BookContext, i: { commandId: string; month: string }) {
  bookCheck(c, 'BK-04', true);
  const first = day(i.month + '-01');
  return bookCommand(db, c, 'month.open', i, async () => {
    const r = (
      await db.query(
        "INSERT INTO book_periods(tenant_id,starts_on,ends_on,state,review_due_at) VALUES($1,$2,($2::date+interval '1 month - 1 day')::date,'open',($2::date+interval '1 month 5 days')::date) RETURNING id",
        [c.tenant, first]
      )
    ).rows[0];
    return r;
  });
}
export async function reconcileBookFeed(
  db: PoolClient,
  c: BookContext,
  i: { commandId: string; periodId: string; feedId: string; statementMinor: string }
) {
  bookCheck(c, 'BK-04', true);
  if (!/^-?\d{1,18}$/.test(i.statementMinor)) return bad('Enter a signed statement balance in minor units.');
  return bookCommand(db, c, 'feed.reconcile', i, async () => {
    const b = (
      await db.query(
        "SELECT p.id,p.ends_on,f.account_id,f.currency FROM book_periods p JOIN bank_feeds f ON f.tenant_id=p.tenant_id AND f.engagement_id=$4 WHERE p.tenant_id=$1 AND p.id=$2 AND f.id=$3 AND p.state<>'closed' FOR UPDATE OF p",
        [c.tenant, id(i.periodId), id(i.feedId), c.engagement]
      )
    ).rows[0];
    if (!b) return lost('Open bookkeeping period or bank feed unavailable.');
    const bal = (
      await db.query(
        'SELECT coalesce(sum(l.debit_minor-l.credit_minor),0)::text AS balance FROM journal_lines l JOIN journal_entries j ON(j.tenant_id,j.id)=(l.tenant_id,l.entry_id) WHERE l.tenant_id=$1 AND l.account_id=$2 AND j.posted AND j.currency=$3 AND j.effective_on<=$4',
        [c.tenant, b.account_id, b.currency, b.ends_on]
      )
    ).rows[0].balance;
    if (BigInt(bal) !== BigInt(i.statementMinor))
      return conflict('Bank statement does not match the ledger closing balance.');
    await db.query(
      `INSERT INTO book_reconciliations(tenant_id,period_id,feed_id,statement_minor,ledger_minor,reviewed_operator,reviewed_at) VALUES($1,$2,$3,$4,$5,$6,now())
 ON CONFLICT(tenant_id,period_id,feed_id) DO UPDATE SET statement_minor=EXCLUDED.statement_minor,ledger_minor=EXCLUDED.ledger_minor,reviewed_operator=EXCLUDED.reviewed_operator,reviewed_at=now()`,
      [c.tenant, b.id, i.feedId, i.statementMinor, bal, c.operator]
    );
    await db.query("UPDATE book_periods SET state='reconciling' WHERE tenant_id=$1 AND id=$2", [
      c.tenant,
      b.id,
    ]);
    return { periodId: b.id, ledgerMinor: bal };
  });
}
export async function closeBookMonth(
  db: PoolClient,
  c: BookContext,
  i: { commandId: string; periodId: string }
) {
  bookCheck(c, 'BK-04', true);
  return bookCommand(db, c, 'month.close', i, async () => {
    const p = (
      await db.query(
        "SELECT id,starts_on,ends_on FROM book_periods WHERE tenant_id=$1 AND id=$2 AND state<>'closed' AND ends_on<current_date FOR UPDATE",
        [c.tenant, id(i.periodId)]
      )
    ).rows[0];
    if (!p) return conflict('Only a completed calendar month can be closed.');
    const unresolved = await db.query(
      `SELECT FROM bank_transactions b JOIN bank_feeds f ON(f.tenant_id,f.id)=(b.tenant_id,b.feed_id) WHERE b.tenant_id=$1 AND f.engagement_id=$2 AND b.effective_on BETWEEN $3 AND $4 AND ((b.removed_at IS NULL AND b.state NOT IN('posted','matched')) OR b.needs_amendment)
 UNION ALL SELECT FROM book_tasks WHERE tenant_id=$1 AND engagement_id=$2 AND period_id=$5 AND state<>'resolved'`,
      [c.tenant, c.engagement, p.starts_on, p.ends_on, p.id]
    );
    if (unresolved.rowCount)
      return conflict('Resolve open tasks and uncategorized bank entries before closing.');
    const balances = await periodReconciliations(db, c, p.id);
    if (balances.some((balance) => balance.status !== 'reviewed'))
      return conflict('Every connected account needs a current reconciliation.');
    await db.query(
      "UPDATE book_periods SET state='closed',closed_at=now(),closed_operator=$3 WHERE tenant_id=$1 AND id=$2",
      [c.tenant, p.id, c.operator]
    );
    return { id: p.id, state: 'closed' };
  });
}
