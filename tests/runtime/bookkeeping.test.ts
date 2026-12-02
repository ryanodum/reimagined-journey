import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as uuid, createHash } from 'node:crypto';
import { Pool } from 'pg';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { assignBookkeeper } from '../../packages/domains/src/bookkeeping-access.ts';
import { drainManagedBooks } from '../../services/worker/src/bookkeeping.ts';
import { buildServer } from '../../services/api/src/server.ts';
test('Managed bookkeeping | Assigned human, read-only feeds, escalation, exact close, case reports and isolated subscription', async () => {
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    app = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const worker = new Pool({
    connectionString: process.env.FSM_TEST_DATABASE_URL,
    options: '-c role=fsm_worker_runtime',
  });
  const tenant = uuid(),
    foreign = uuid(),
    owner = uuid(),
    who = uuid(),
    clerk = uuid(),
    other = uuid(),
    pass = uuid() + uuid(),
    mail = who + '@test.local',
    q = (s: string, v: unknown[]) => admin.query(s, v);
  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    await q(
      "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Harbor Plumbing','US','USD','America/New_York'),($2,'West Plumbing','US','USD','UTC')",
      [tenant, foreign]
    );
    const hashed = await hashPassword(pass);
    await q('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$7),($3,$4,$7),($5,$6,$7)', [
      who,
      mail,
      clerk,
      clerk + '@test.local',
      other,
      other + '@test.local',
      hashed,
    ]);
    await q(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at) VALUES($1,$2,$3,'Subscriber','owner','active',now())",
      [tenant, owner, who]
    );
    for (const t of [tenant, foreign]) {
      await q(
        "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Core',1,'paid','month_to_month',tstzrange(now()-interval '1 day',null,'[)'),6900)",
        [t]
      );
      await q(
        "INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount,quote_ref) VALUES($1,'bookkeeping',tstzrange(now()-interval '1 day',null,'[)'),17000,'signed-bk-500')",
        [t]
      );
    }
    await q(
      "INSERT INTO accounting_connections(tenant_id,provider,account_ref,credential_ref,country,profile,sync_on) VALUES($1,'qbo','book-' || $1::uuid::text,'simulator:qbo-payroll','US','current','creation')",
      [tenant]
    );
    await q(
      "INSERT INTO fsm.book_operators(identity_id,display_name) VALUES($1,'Morgan Ledger'),($2,'Parker Hall')",
      [clerk, other]
    );
    const cfg = await admin.connect();
    const assignment = await assignBookkeeper(cfg, tenant, clerk, 'signed-bk-500'),
      separate = await assignBookkeeper(cfg, foreign, other, 'signed-bk-500');
    cfg.release();
    server = await buildServer({ appPool: app, identityPool: identity });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const call = (path: string, token?: string, body?: unknown) =>
      fetch(base + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          ...(token ? { authorization: 'Bearer ' + token } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const json = async (r: Response) => {
      const x = await r.text();
      assert.equal(r.status, 200, x);
      return JSON.parse(x);
    };
    const staff = (
      await json(
        await call('/v1/session/login', undefined, { email: mail, password: pass, tenantId: tenant })
      )
    ).accessToken;
    const operator = (
      await json(
        await call('/v1/bookkeepers/login', undefined, { email: clerk + '@test.local', password: pass })
      )
    ).accessToken;
    const stranger = (
      await json(
        await call('/v1/bookkeepers/login', undefined, { email: other + '@test.local', password: pass })
      )
    ).accessToken;
    const op = (suffix: string, body?: Record<string, unknown>, token = operator) =>
      call(
        '/v1/bookkeepers/cases/' + assignment.id + (suffix ? '/' + suffix : ''),
        token,
        body === undefined ? undefined : body
      );
    const action = (suffix: string, body: Record<string, unknown>) =>
      jsonFrom(op(suffix, { commandId: uuid(), ...body }));
    const jsonFrom = async (p: Promise<Response>) => json(await p);
    const graph = async (name: string, kind: string, input: Record<string, unknown>, wantError = false) => {
      const r = await json(
        await call('/api/graphql/2026-11-01', staff, {
          query: 'mutation($i:' + kind + '!){' + name + '(input:$i)}',
          variables: { i: { commandId: uuid(), ...input } },
        })
      );
      if (wantError) {
        assert(r.errors);
        return;
      }
      assert.equal(r.errors, undefined, JSON.stringify(r.errors));
      return r.data[name];
    };
    const home = () => jsonFrom(op(''));
    const staffHome = async () => {
      const r = await json(await call('/api/graphql/2026-11-01', staff, { query: '{bookWorkspace}' }));
      assert.equal(r.errors, undefined, JSON.stringify(r.errors));
      return r.data.bookWorkspace;
    };
    assert.equal((await json(await call('/v1/bookkeepers/cases', operator))).length, 1);
    assert.equal((await op('', undefined, stranger)).status, 404);
    assert.equal((await call('/v1/bookkeepers/cases/' + separate.id, operator)).status, 404);
    assert.equal(
      (await call('/v1/bookkeepers/login', undefined, { email: mail, password: pass })).status,
      403
    );
    await action('setup', {});
    assert.equal((await home()).engagement.state, 'ready');
    assert.equal((await home()).activeQuickBooksConnections, 1);
    const sourceId = uuid(),
      submission = uuid(),
      asset = uuid(),
      bytes = Buffer.from('Receipt source bytes.', 'utf8');
    await q(
      "INSERT INTO media_assets(tenant_id,id,storage_key,byte_length,mime_type,display_name,sha256,scan_state) VALUES($1,$2,$3,$4,'application/pdf','Supplier copy.pdf',$5,'ready')",
      [tenant, asset, 'expenses/' + asset, bytes.length, createHash('sha256').update(bytes).digest()]
    );
    await q(
      "INSERT INTO ocr_submissions(tenant_id,id,channel,source_key) VALUES($1,$2::uuid,'supplier_upload',$2::uuid::text)",
      [tenant, submission]
    );
    await q(
      "INSERT INTO ocr_documents(tenant_id,id,submission_id,asset_id,ordinal,state) VALUES($1,$2,$3,$4,1,'needs_manual')",
      [tenant, sourceId, submission, asset]
    );
    await q('INSERT INTO expense_file_chunks(tenant_id,asset_id,seq,content) VALUES($1,$2,0,$3)', [
      tenant,
      asset,
      bytes,
    ]);
    const source = 'expense-documents/' + sourceId + '/source';
    const response = await op(source);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/octet-stream');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    assert.equal((await op(source, undefined, stranger)).status, 404);
    await q("UPDATE media_assets SET scan_state='quarantined' WHERE tenant_id=$1 AND id=$2", [tenant, asset]);
    assert.equal((await op(source)).status, 404);
    const auth = await graph('createBookLink', 'BookLinkInput', { mode: 'simulator' });
    await graph(
      'finishBookLink',
      'BookExchangeInput',
      { challengeId: auth.id, publicToken: 'wrong', linkSessionId: 'wrong' },
      true
    );
    const linked = await graph('finishBookLink', 'BookExchangeInput', {
      challengeId: auth.id,
      publicToken: 'local-consent-' + auth.linkToken,
      linkSessionId: auth.linkToken,
    });
    assert.equal(linked.accounts, 2);
    let workspace = await home();
    const cash = workspace.feeds.find((f: { type: string }) => f.type === 'depository'),
      card = workspace.feeds.find((f: { type: string }) => f.type === 'credit');
    const simulated = (feedId: string, ref: string, amt: string, desc: string, kind = 'added') =>
      graph('simulateBookFeed', 'BookSimulationInput', {
        itemId: linked.itemId,
        feedId,
        kind,
        ref,
        date: '2025-05-12',
        memo: desc,
        amountMinor: amt,
      });
    await simulated(cash.id, 'income', '125000', 'Service income from installation');
    await simulated(cash.id, 'supplies', '-25000', 'Hardware supplies');
    await simulated(card.id, 'unknown', '-5000', 'MERCHANT 103');
    await simulated(card.id, 'broken', '0', 'Institution offline', 'error');
    await graph('refreshBookFeed', 'BookItemInput', { itemId: linked.itemId }, true);
    assert.equal((await home()).transactions.length, 0);
    await simulated(card.id, 'broken', '0', 'Institution recovered', 'recover');
    const sync = await graph('refreshBookFeed', 'BookItemInput', { itemId: linked.itemId });
    assert.equal(sync.added, 3);
    assert.equal((await graph('refreshBookFeed', 'BookItemInput', { itemId: linked.itemId })).added, 0);
    workspace = await home();
    const period = await action('months/open', { month: '2025-05' }),
      unknown = workspace.transactions.find((v: { state: string }) => v.state === 'imported');
    const automatic = workspace.transactions.filter((tx: {state:string}) => tx.state === 'posted');
    assert.equal(automatic.length, 2);
    for (const tx of automatic) {
      assert.equal(tx.approvedAccount, tx.suggestedAccount);
      assert.equal(tx.automaticallyCategorized, true);
    }
    const specialist = workspace.tasks.filter((v: {audience:string;transactionId:string;state:string}) =>
      v.audience === 'bookkeeper' && v.transactionId === unknown.id && v.state === 'open');
    assert.equal(specialist.length, 1);
    assert.equal((await staffHome()).tasks.length, 0);
    const task = await action('transactions/escalate', {
      transactionId: unknown.id,
      question: 'What service did this supplier provide?',
    });
    await graph('answerBookTask', 'BookAnswerInput', { taskId: task.id, answer: 'Shop rent.' });
    assert.equal((await op('months/close', { commandId: uuid(), periodId: period.id })).status, 409);
    const rent = workspace.accounts.find((a: { code: string }) => a.code === 'BK-RENT');
    await action('transactions/categorize', { transactionId: unknown.id, accountId: rent.id });
    assert.equal((await staffHome()).tasks[0].state, 'resolved');
    assert.equal(
      (
        await op('months/reconcile', {
          commandId: uuid(),
          periodId: period.id,
          feedId: cash.id,
          statementMinor: '1',
        })
      ).status,
      409
    );
    await action('months/reconcile', { periodId: period.id, feedId: cash.id, statementMinor: '100000' });
    await action('months/reconcile', { periodId: period.id, feedId: card.id, statementMinor: '-5000' });
    await action('months/close', { periodId: period.id });
    assert.equal((await home()).periods[0].state, 'closed');
    const report = (kind: string) =>
      jsonFrom(op('reports/view', { kind, period: 'month', anchor: '2025-05-20' }));
    const pl = await report('profit_loss');
    assert.deepEqual(pl.metrics, { incomeMinor: '125000', expenseMinor: '30000', profitMinor: '95000' });
    const balance = await report('balance_sheet');
    assert.deepEqual(balance.metrics, {
      assetsMinor: '100000',
      liabilitiesMinor: '5000',
      equityMinor: '95000',
    });
    const cf = await report('cash_flow');
    assert.equal(cf.metrics.netCashFlowMinor, '100000');
    assert.equal(cf.metrics.closingCashMinor, '100000');
    const trial = await report('trial_balance');
    assert.equal(trial.metrics.debitsMinor, trial.metrics.creditsMinor);
    const csv = await action('reports/export', {
      report: { kind: 'trial_balance', period: 'quarter', anchor: '2025-05-12', grouping: 'kind' },
      format: 'csv',
    });
    assert.match(Buffer.from(csv.base64, 'base64').toString(), /Credit \(minor units\)/);
    const packet = await graph('exportBookReport', 'BookExportInput', {
      report: { kind: 'profit_loss', period: 'year', anchor: '2025-05-12' },
      format: 'pdf',
      taxPacket: true,
    });
    assert.equal(Buffer.from(packet.base64, 'base64').subarray(0, 5).toString(), '%PDF-');
    const quote = await action('catch-up', {
      action: 'quote',
      firstMonth: '2023-01',
      months: 24,
      quoteRef: 'catchup-separate-24',
    });
    await graph(
      'bookCatchup',
      'BookCatchupInput',
      { id: quote.id, action: 'approve', quoteRef: 'other' },
      true
    );
    await graph('bookCatchup', 'BookCatchupInput', {
      id: quote.id,
      action: 'approve',
      quoteRef: 'catchup-separate-24',
    });
    await action('catch-up', { id: quote.id, action: 'start' });
    assert.equal((await home()).periods.length, 25);
    await action('messages', { body: 'May books are ready for review.' });
    await graph('sendBookMessage', 'BookMessageInput', { body: 'Thank you for the monthly reconciliation.' });
    assert.equal((await staffHome()).messages.length, 2);
    await graph('sendBookMessage', 'BookMessageInput', {
      body: 'Review notice for our assigned bookkeeper.',
      channel: 'email',
    });
    await drainManagedBooks(worker, tenant);
    assert.equal(
      (
        await q(
          "SELECT count(*)::int n FROM book_notice_mailbox WHERE tenant_id=$1 AND recipient=$2 AND body LIKE 'Review notice%'",
          [tenant, clerk + '@test.local']
        )
      ).rows[0].n,
      1
    );
    await graph(
      'sendBookMessage',
      'BookMessageInput',
      { body: 'Text without consent', channel: 'sms' },
      true
    );
    await q(
      "UPDATE fsm.book_operators SET message_phone='+12025550140',phone_consent_at=now() WHERE identity_id=$1",
      [clerk]
    );
    await graph('sendBookMessage', 'BookMessageInput', {
      body: 'Consented text about the review.',
      channel: 'sms',
    });
    await drainManagedBooks(worker, tenant);
    assert.equal(
      (
        await q(
          "SELECT count(*)::int n FROM book_notice_mailbox WHERE tenant_id=$1 AND channel='sms' AND recipient='+12025550140'",
          [tenant]
        )
      ).rows[0].n,
      1
    );
    await simulated(cash.id, 'new-async', '-400', 'Supplies');
    await q('UPDATE book_bank_items SET due_at=now() WHERE tenant_id=$1 AND id=$2', [tenant, linked.itemId]);
    await drainManagedBooks(worker, tenant);
    const deferred = (await home()).transactions.find((tx: { memo: string }) => tx.memo === 'Supplies');
    assert.equal(deferred.state, 'suggested');
    assert.equal(deferred.entryId, null);
    assert.ok((await home()).tasks.some((task: any) => task.transactionId === deferred.id && task.audience === 'bookkeeper' && task.state === 'open'));
    // A bank statement correction and a newly reported transaction arrive after May was closed.
    await simulated(cash.id, 'income', '130000', 'Service income from installation', 'modified');
    await simulated(cash.id, 'late-income', '150', 'Late bank item');
    await graph('refreshBookFeed', 'BookItemInput', { itemId: linked.itemId });
    const amended = await home();
    const correction = amended.transactions.find((x: { needsAmendment: boolean }) => x.needsAmendment);
    const late = amended.transactions.find((x: { memo: string }) => x.memo === 'Late bank item');
    const income = amended.accounts.find((x: { code: string }) => x.code === 'BK-SALES');
    for (const tx of [late, correction]) {
      assert.ok(tx);
      const input = { transactionId: tx.id, accountId: income.id };
      const locked = await op('transactions/categorize', {
        commandId: uuid(),
        ...input,
        amendOn: '2025-05-30',
      });
      assert.equal(locked.status, 409, await locked.text());
      await action('transactions/categorize', { ...input, amendOn: '2025-06-01' });
    }
    assert.deepEqual((await report('profit_loss')).metrics, pl.metrics);
    const june = await json(
      await op('reports/view', { kind: 'profit_loss', period: 'month', anchor: '2025-06-01' })
    );
    assert.equal(june.metrics.incomeMinor, '5150');
    // Review an independent pair of feeds through a complete July close.
    const secondLink = await graph('createBookLink', 'BookLinkInput', { mode: 'simulator' });
    const secondItem = await graph('finishBookLink', 'BookExchangeInput', {
      challengeId: secondLink.id,
      publicToken: 'local-consent-' + secondLink.linkToken,
      linkSessionId: secondLink.linkToken,
    });
    const july = await action('months/open', { month: '2025-07' });
    const julyFeeds = (await home()).feeds.filter((x: any) => x.itemId === secondItem.itemId);
    const checking = julyFeeds.find((x: any) => x.type === 'depository');
    const chargeCard = julyFeeds.find((x: any) => x.type === 'credit');
    const bankChange = (
      feedId: string,
      ref: string,
      amountMinor: string,
      kind = 'added',
      date = '2025-07-05'
    ) =>
      graph('simulateBookFeed', 'BookSimulationInput', {
        itemId: secondItem.itemId,
        feedId,
        ref,
        amountMinor,
        kind,
        date,
        memo: ref,
      });
    const importChanges = () => graph('refreshBookFeed', 'BookItemInput', { itemId: secondItem.itemId });
    const transaction = async (memo: string) => (await home()).transactions.find((x: any) => x.memo === memo);
    const feedBalance = async (feedId: string) =>
      (await home()).reconciliations.find((x: any) => x.periodId === july.id && x.feedId === feedId);

    assert.equal((await feedBalance(checking.id)).status, 'pending');
    await action('months/reconcile', { periodId: july.id, feedId: checking.id, statementMinor: '0' });
    await bankChange(checking.id, 'July receipt', '1000');
    await bankChange(checking.id, 'Unknown July debit', '-100');
    await importChanges();
    const receipt = await transaction('July receipt');
    const originalReceipt = await action('transactions/categorize', {
      transactionId: receipt.id,
      accountId: income.id,
    });
    assert.deepEqual(
      (({ status, statementMinor, ledgerMinor }) => [status, statementMinor, ledgerMinor])(
        await feedBalance(checking.id)
      ),
      ['stale', '0', '1000']
    );
    const inquiry = await action('transactions/escalate', {
      transactionId: (await transaction('Unknown July debit')).id,
      question: 'What was the cancelled debit?',
    });
    await graph('answerBookTask', 'BookAnswerInput', {
      taskId: inquiry.id,
      answer: 'Cancelled by our bank.',
    });
    await bankChange(checking.id, 'Unknown July debit', '-100', 'removed');
    await q('UPDATE book_bank_items SET due_at=now() WHERE tenant_id=$1 AND id=$2', [
      tenant,
      secondItem.itemId,
    ]);
    await drainManagedBooks(worker, tenant);
    assert.equal(await transaction('Unknown July debit'), undefined);
    const resolved = (await home()).tasks.find((x: any) => x.id === inquiry.id);
    assert.equal(resolved.state, 'resolved');
    assert.equal(resolved.answer, 'Cancelled by our bank.');
    assert.match(resolved.resolutionReason, /institution removed/);

    await bankChange(checking.id, 'July receipt', '1000', 'removed');
    await importChanges();
    assert.equal((await transaction('July receipt')).needsAmendment, true);
    await bankChange(checking.id, 'July receipt', '1100');
    await importChanges();
    assert.equal((await transaction('July receipt')).removed, false);
    assert.equal((await transaction('July receipt')).needsAmendment, true);
    await bankChange(checking.id, 'July receipt', '1000', 'modified');
    await importChanges();
    const reinstated = await transaction('July receipt');
    assert.equal(reinstated.needsAmendment, false);
    assert.equal(reinstated.entryId, originalReceipt.entryId);
    assert.equal((await feedBalance(checking.id)).ledgerMinor, '1000');
    assert.ok(
      (await home()).tasks
        .filter((x: any) => x.transactionId === receipt.id)
        .every((x: any) => x.state === 'resolved')
    );
    // Changes for the same reference can share one page.
    await bankChange(checking.id, 'July receipt', '1000', 'removed');
    await bankChange(checking.id, 'July receipt', '1000');
    await importChanges();
    assert.equal((await transaction('July receipt')).needsAmendment, false);
    assert.equal((await transaction('July receipt')).entryId, originalReceipt.entryId);

    await bankChange(checking.id, 'Transfer out', '-5000');
    await bankChange(chargeCard.id, 'Transfer received', '5000');
    await importChanges();
    const sending = await transaction('Transfer out'),
      receiving = await transaction('Transfer received');
    const transfer = await action('transactions/categorize', {
      transactionId: sending.id,
      accountId: chargeCard.accountId,
    });
    await action('transactions/categorize', {
      transactionId: receiving.id,
      accountId: checking.accountId,
      match: { entryId: transfer.entryId, sequence: 2 },
    });
    await bankChange(checking.id, 'Transfer out', '-5100', 'modified');
    await bankChange(chargeCard.id, 'Transfer received', '5100', 'modified');
    await importChanges();
    const replacement = await action('transactions/categorize', {
      transactionId: sending.id,
      accountId: chargeCard.accountId,
      amendOn: '2025-07-06',
    });
    const rematch = {
      commandId: uuid(),
      transactionId: receiving.id,
      accountId: checking.accountId,
      amendOn: '2025-07-06',
      match: { entryId: replacement.entryId, sequence: 2 },
    };
    assert.equal(
      (await op('transactions/categorize', { ...rematch, match: { entryId: transfer.entryId, sequence: 2 } }))
        .status,
      409
    );
    assert.equal((await transaction('Transfer received')).entryId, transfer.entryId);
    const reviewed = await action('transactions/categorize', rematch);
    assert.deepEqual(await action('transactions/categorize', rematch), reviewed);
    const history = async () =>
      (
        await q(
          'SELECT entry_id,released_at,release_reason FROM book_matches WHERE tenant_id=$1 AND transaction_id=$2 ORDER BY released_at NULLS LAST',
          [tenant, receiving.id]
        )
      ).rows;
    const matches = await history();
    assert.equal(matches.length, 2);
    assert.equal(matches[0].entry_id, transfer.entryId);
    assert.ok(matches[0].released_at);
    assert.equal(matches[1].entry_id, replacement.entryId);
    assert.equal(matches[1].released_at, null);

    // Unmatching a removed bank item preserves the external source journal. Its
    // source owner reverses the transfer separately before statement review.
    await bankChange(chargeCard.id, 'Transfer received', '5100', 'removed');
    await importChanges();
    const release = { transactionId: receiving.id, accountId: checking.accountId, amendOn: '2025-07-07' };
    assert.equal((await op('transactions/categorize', { commandId: uuid(), ...release })).status, 400);
    await action('transactions/categorize', {
      ...release,
      removalNote: 'Bank withdrew the duplicate transfer record.',
    });
    assert.equal((await feedBalance(chargeCard.id)).ledgerMinor, '5100');
    assert.equal((await history())[1].release_reason, 'Bank withdrew the duplicate transfer record.');
    await bankChange(checking.id, 'Transfer out', '-5100', 'removed');
    await importChanges();
    await action('transactions/categorize', {
      transactionId: sending.id,
      accountId: chargeCard.accountId,
      amendOn: '2025-07-07',
    });
    assert.equal((await feedBalance(checking.id)).ledgerMinor, '1000');
    assert.equal((await feedBalance(chargeCard.id)).ledgerMinor, '0');
    for (const account of (await home()).reconciliations.filter((x: any) => x.periodId === july.id))
      await action('months/reconcile', {
        periodId: july.id,
        feedId: account.feedId,
        statementMinor: account.ledgerMinor,
      });
    assert.equal((await feedBalance(checking.id)).statementMinor, '1000');
    assert.equal((await feedBalance(checking.id)).status, 'reviewed');
    await action('months/close', { periodId: july.id });
    assert.equal((await home()).periods.find((x: any) => x.id === july.id).state, 'closed');

    // A simultaneous worker and staff refresh should produce one ledger entry.
    await bankChange(checking.id, 'August hardware purchase', '-1200', 'added', '2025-08-01');
    await q('UPDATE book_bank_items SET due_at=now() WHERE tenant_id=$1 AND id=$2', [tenant,secondItem.itemId]);
    await Promise.all([drainManagedBooks(worker,tenant), importChanges()]);
    const august = await transaction('August hardware purchase');
    assert.equal(august.state, 'posted');
    assert.equal(august.automaticallyCategorized, true);
    const ledgerRows = () => q(`SELECT j.event_type,j.posted,j.currency,j.book_operator,
      sum(l.debit_minor)::text debits,sum(l.credit_minor)::text credits
      FROM journal_entries j JOIN journal_lines l ON (l.tenant_id,l.entry_id)=(j.tenant_id,j.id)
      WHERE j.tenant_id=$1 AND j.document_key='bank/'||$2::text GROUP BY j.tenant_id,j.id ORDER BY j.created_at`,[tenant,august.id]);
    assert.deepEqual((await ledgerRows()).rows, [{ event_type:'bank.auto_categorized', posted:true,
      currency:'USD', book_operator:null, debits:'1200', credits:'1200' }]);
    await bankChange(checking.id, 'August hardware purchase', '-1200', 'modified', '2025-08-01');
    await importChanges();
    assert.equal((await ledgerRows()).rowCount,1);
    await bankChange(checking.id, 'August hardware purchase', '-1200', 'modified', '2025-08-01');
    await q("UPDATE book_sim_changes SET payload=jsonb_set(payload,'{memo}',to_jsonb('Bank transfer'::text)) WHERE tenant_id=$1 AND id=(SELECT max(id) FROM book_sim_changes WHERE tenant_id=$1 AND payload->>'ref'='August hardware purchase')",[tenant]);
    await importChanges();
    assert.equal((await transaction('August hardware purchase')).needsAmendment,true);
    assert.equal((await ledgerRows()).rowCount,1);
    await bankChange(checking.id, 'August hardware purchase', '-1200', 'removed', '2025-08-01');
    await importChanges();
    await action('transactions/categorize', {transactionId:august.id,accountId:august.approvedAccount,amendOn:'2025-08-02'});
    assert.equal((await ledgerRows()).rows[1].event_type,'bank.correction_reversal');

    for (const [ref,amount,currency] of [['Foreign supplies','-250','EUR'],['Unspecified supplies','-250',null],['Supplies credit','250','USD'],['Worker rent','-102','USD']]) {
      await bankChange(checking.id,ref!,amount!,'added','2025-08-03');
      await q("UPDATE book_sim_changes SET payload=jsonb_set(payload,'{currency}',$3::jsonb) WHERE tenant_id=$1 AND payload->>'ref'=$2",
        [tenant,ref,JSON.stringify(currency)]);
    }
    await q('UPDATE book_bank_items SET due_at=now() WHERE tenant_id=$1 AND id=$2', [tenant,secondItem.itemId]);
    await drainManagedBooks(worker,tenant);
    const guarded=await home();
    assert.equal(guarded.transactions.find((v:any) => v.memo === 'Worker rent').automaticallyCategorized,true);
    for (const name of ['Foreign supplies','Unspecified supplies','Supplies credit']) {
      const tx=guarded.transactions.find((v:any) => v.memo === name);
      assert.equal(tx.entryId,null);
      assert.equal(guarded.tasks.filter((v:any) => v.transactionId===tx.id && v.audience==='bookkeeper' && v.state==='open').length,1);
      if (name!=='Supplies credit')
        assert.equal((await op('transactions/categorize',{commandId:uuid(),transactionId:tx.id,accountId:tx.suggestedAccount})).status,409);
    }
    // An existing transfer line can resemble income on another feed. Preserve the journal for matching.
    await bankChange(checking.id,'August inter-account transfer','-715','added','2025-08-05');
    await importChanges();
    const sourceTransfer=await action('transactions/categorize',{
      transactionId:(await transaction('August inter-account transfer')).id,accountId:chargeCard.accountId});
    await bankChange(chargeCard.id,'Service income deposit','715','added','2025-08-05');
    await importChanges();
    const ambiguous=await transaction('Service income deposit');
    assert.equal(ambiguous.entryId,null);
    assert.ok((await home()).tasks.some((v:any)=>v.transactionId===ambiguous.id && /possible match/.test(v.description)));
    const matched=await action('transactions/categorize',{transactionId:ambiguous.id,accountId:checking.accountId,
      match:{entryId:sourceTransfer.entryId,sequence:2}});
    assert.equal(matched.state,'matched');
    assert.equal(matched.entryId,sourceTransfer.entryId);
    assert.equal((await q('SELECT count(*)::int n FROM members WHERE identity_id=$1', [clerk])).rows[0].n, 0);
    await q(
      "UPDATE addon_subscriptions SET effective_during=tstzrange(lower(effective_during),now(),'[)') WHERE tenant_id=$1 AND addon='bookkeeping'",
      [tenant]
    );
    assert.equal((await op('')).status, 404);
    const denied = await json(await call('/api/graphql/2026-11-01', staff, { query: '{bookWorkspace}' }));
    assert(denied.errors);
    assert.equal(
      (
        await q(
          "SELECT active FROM accounting_connections WHERE tenant_id=$1 AND account_ref='book-' || $1::uuid::text",
          [tenant]
        )
      ).rows[0].active,
      true
    );
  } finally {
    await server?.close();
    await Promise.all([admin.end(), app.end(), identity.end(), worker.end()]);
  }
});
