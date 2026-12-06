import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import type { Pool } from 'pg';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { assignBookkeeper } from '../../packages/domains/src/bookkeeping-access.ts';
import { drainSimulatedSettlement } from '../../packages/domains/src/processor-settlement.ts';

export async function verifyPayoutBookClose(input: {
  fixture: Pool;
  worker: Pool;
  tenant: string;
  origin: string;
  day: string;
  invoiceId: string;
  clientId: string;
  mutation: (op: string, type: string, input: unknown) => Promise<any>;
}) {
  const { fixture, worker, tenant, origin, day, invoiceId, mutation } = input;
  const identity = id(),
    email = identity + '@test.local',
    pass = id() + id();
  await fixture.query(
    "INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount,quote_ref) VALUES($1,'bookkeeping',tstzrange(now()-interval '1 day',null,'[)'),17000,'signed-payout-case')",
    [tenant],
  );
  await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
    identity,
    email,
    await hashPassword(pass),
  ]);
  await fixture.query(
    "INSERT INTO fsm.book_operators(identity_id,display_name) VALUES($1,'Payout specialist')",
    [identity],
  );
  const cfg = await fixture.connect();
  let assignment;
  try {
    assignment = await assignBookkeeper(cfg, tenant, identity, 'signed-payout-case');
  } finally {
    cfg.release();
  }
  async function http(path: string, body?: object, token?: string, status = 200) {
    const r = await fetch(origin + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    assert.equal(r.status, status, text);
    return JSON.parse(text);
  }
  const op = (await http('/v1/bookkeepers/login', { email, password: pass })).accessToken;
  const root = '/v1/bookkeepers/cases/' + assignment.id;
  const action = (path: string, body: object, status = 200) =>
    http(root + '/' + path, { commandId: id(), ...body }, op, status);
  const graph = (name: string, kind: string, body: object) =>
    mutation(name, kind, { commandId: id(), ...body });
  const home = () => http(root, undefined, op);
  await action('setup', {});
  const auth = await graph('createBookLink', 'BookLinkInput', { mode: 'simulator' });
  const link = await graph('finishBookLink', 'BookExchangeInput', {
    challengeId: auth.id,
    publicToken: 'local-consent-' + auth.linkToken,
    linkSessionId: auth.linkToken,
  });
  const initial = await home();
  const checking = initial.feeds.find((v: { type: string }) => v.type === 'depository'),
    card = initial.feeds.find((v: { type: string }) => v.type === 'credit');
  const period = await action('months/open', { month: day.slice(0, 7) });
  const report = (kind: string) => http(root + '/reports/view', { kind, period: 'month', anchor: day }, op);
  const before = (await report('profit_loss')).metrics;
  const snapshot = async () =>
    (
      await fixture.query(
        `SELECT a.control_role role,
    SUM(l.debit_minor-l.credit_minor)::text net FROM chart_accounts a
    JOIN journal_lines l ON (l.tenant_id,l.account_id)=(a.tenant_id,a.id)
    JOIN journal_entries j ON (j.tenant_id,j.id)=(l.tenant_id,l.entry_id)
    WHERE a.tenant_id=$1 AND j.posted AND a.control_role IS NOT NULL GROUP BY a.control_role`,
        [tenant],
      )
    ).rows;
  const balances = Object.fromEntries((await snapshot()).map((v) => [v.role, v.net]));
  assert.equal(balances.settlement_bank, '8700');
  assert.equal(balances.accounts_receivable, '2000');
  assert.equal(balances.sales_revenue, '-10000');
  assert.equal(balances.processor_fees, '300');
  assert.equal(balances.tips_payable, '-1000');
  const refresh = () => graph('refreshBookFeed', 'BookItemInput', { itemId: link.itemId });
  for (const [ref, amount] of [
    ['weekly', '6700'],
    ['deposit', '2000'],
  ]) {
    // A high-confidence sales description should still flag the matching existing payout.
    await graph('simulateBookFeed', 'BookSimulationInput', {
      itemId: link.itemId,
      feedId: checking.id,
      kind: 'added',
      ref,
      date: day,
      memo: 'Service income deposit ' + ref,
      amountMinor: amount,
    });
  }
  await refresh();
  await refresh();
  const imported = (await home()).transactions;
  assert.equal(imported.length, 2);
  for (const tx of imported) {
    assert.equal(tx.state, 'suggested');
    assert.equal(tx.entryId, null);
    assert.equal(tx.payoutMatches.length, 1);
    const candidate = tx.payoutMatches[0];
    const command = {
      commandId: id(),
      transactionId: tx.id,
      accountId: candidate.accountId,
      match: { entryId: candidate.entryId, sequence: candidate.sequence },
    };
    if (tx.amountMinor === '6700') {
      const wrong = imported.find((v: { amountMinor: string }) => v.amountMinor === '2000').payoutMatches[0];
      await action(
        'transactions/categorize',
        { ...command, commandId: id(), match: { entryId: wrong.entryId, sequence: wrong.sequence } },
        409,
      );
    }
    const accepted = await action('transactions/categorize', command);
    assert.equal(accepted.state, 'posted');
    assert.notEqual(accepted.entryId, candidate.entryId);
    assert.deepEqual(await action('transactions/categorize', command), accepted);
  }
  const settled = Object.fromEntries((await snapshot()).map((v) => [v.role, v.net]));
  assert.deepEqual(settled, { ...balances, settlement_bank: '0' });
  assert.equal(
    (await fixture.query('SELECT invoice_unallocated($1,$2)::text due', [tenant, invoiceId])).rows[0].due,
    '2000',
  );
  assert.deepEqual((await report('profit_loss')).metrics, before);
  assert.equal((await report('cash_flow')).metrics.closingCashMinor, '8700');
  await action('months/reconcile', { periodId: period.id, feedId: checking.id, statementMinor: '6700' }, 409);
  await action('months/reconcile', { periodId: period.id, feedId: checking.id, statementMinor: '8700' });
  await action('months/reconcile', { periodId: period.id, feedId: card.id, statementMinor: '0' });
  const close = { commandId: id(), periodId: period.id };
  assert.equal((await action('months/close', close)).state, 'closed');
  assert.equal((await action('months/close', close)).state, 'closed');
  const jcount = async () =>
    (
      await fixture.query('SELECT count(*)::int n FROM journal_entries WHERE tenant_id=$1 AND posted', [
        tenant,
      ])
    ).rows[0].n;
  const count = await jcount();
  // Lose both delivery acknowledgments after close, then deliver the original signed events again.
  await fixture.query(
    "UPDATE processor_sim_settlements SET delivered_at=NULL WHERE tenant_id=$1 AND kind='payout'",
    [tenant],
  );
  assert(await drainSimulatedSettlement(worker, tenant, origin));
  assert(await drainSimulatedSettlement(worker, tenant, origin));
  assert.equal(await drainSimulatedSettlement(worker, tenant, origin), false);
  await refresh();
  assert.equal(await jcount(), count);
  const state = await home();
  assert(state.reconciliations.every((r: { status: string }) => r.status === 'reviewed'));
  assert.equal(state.transactions.length, 2);
  assert.equal(
    (
      await fixture.query(
        'SELECT count(*)::int n FROM book_matches WHERE tenant_id=$1 AND released_at IS NULL',
        [tenant],
      )
    ).rows[0].n,
    2,
  );
  const tb = (await report('trial_balance')).metrics;
  assert.equal(tb.debitsMinor, tb.creditsMinor);
  // A subsequent institution correction releases the source payout in the open period.
  const weekly = state.transactions.find((tx: { amountMinor: string }) => tx.amountMinor === '6700');
  const nextDay = new Date(day + 'T12:00:00Z');
  nextDay.setUTCDate(nextDay.getUTCDate() + 1);
  const corrected = nextDay.toISOString().slice(0, 10);
  await graph('simulateBookFeed', 'BookSimulationInput', {
    itemId: link.itemId,
    feedId: checking.id,
    kind: 'removed',
    ref: 'weekly',
    date: day,
    memo: 'Institution removed the deposit',
    amountMinor: '6700',
  });
  await refresh();
  const removed = await action('transactions/categorize', {
    transactionId: weekly.id,
    accountId: weekly.approvedAccount,
    amendOn: corrected,
    removalNote: 'Institution replaced the deposit reference.',
  });
  assert.equal(removed.state, 'removed');
  await graph('simulateBookFeed', 'BookSimulationInput', {
    itemId: link.itemId,
    feedId: checking.id,
    kind: 'added',
    ref: 'replacement',
    date: corrected,
    memo: 'Service income replacement deposit',
    amountMinor: '6700',
  });
  await refresh();
  const replacement = (await home()).transactions.find(
    (v: { memo: string }) => v.memo === 'Service income replacement deposit',
  );
  assert.equal(replacement.payoutMatches.length, 1);
  const source = replacement.payoutMatches[0];
  await action('transactions/categorize', {
    transactionId: replacement.id,
    accountId: source.accountId,
    match: { entryId: source.entryId, sequence: source.sequence },
  });
  const links = (
    await fixture.query(
      'SELECT transaction_id,released_at IS NULL active FROM book_matches WHERE tenant_id=$1 AND entry_id=$2 ORDER BY active',
      [tenant, source.entryId],
    )
  ).rows;
  assert.deepEqual(links, [
    { transaction_id: weekly.id, active: false },
    { transaction_id: replacement.id, active: true },
  ]);
  assert.deepEqual(
    await snapshot().then((rows) => Object.fromEntries(rows.map((v) => [v.role, v.net]))),
    settled,
  );
  assert.deepEqual((await report('trial_balance')).metrics, tb);
  const nextMonthProfit = () =>
    http(root + '/reports/view', { kind: 'profit_loss', period: 'month', anchor: corrected }, op).then(
      (r) => r.metrics,
    );
  const incomeBeforeLatePayout = await nextMonthProfit();
  // When the deposit arrives first, the bank classifier can have posted revenue already.
  // The late processor record makes it eligible for an auditable reclassification.
  await graph('simulateBookFeed', 'BookSimulationInput', {
    itemId: link.itemId,
    feedId: checking.id,
    kind: 'added',
    ref: 'bank-first',
    date: corrected,
    memo: 'Service income bank-first',
    amountMinor: '700',
  });
  await refresh();
  const early = (await home()).transactions.find(
    (tx: { memo: string }) => tx.memo === 'Service income bank-first',
  );
  assert.equal(early.automaticallyCategorized, true);
  assert.deepEqual(early.payoutMatches, []);
  const bankFirst = await graph('prepareProcessorDeposit', 'ProcessorDepositInput', {
    clientId: input.clientId,
    amountMinor: '700',
    currency: 'USD',
  });
  await graph('simulateProcessorSettlement', 'SimSettlementInput', {
    kind: 'deposit',
    orderId: bankFirst.orderId,
    day: corrected,
  });
  assert(await drainSimulatedSettlement(worker, tenant, origin));
  const deposit = (
    await fixture.query('SELECT payment_id FROM processor_deposit_orders WHERE tenant_id=$1 AND id=$2', [
      tenant,
      bankFirst.orderId,
    ])
  ).rows[0];
  await graph('simulateProcessorSettlement', 'SimSettlementInput', {
    kind: 'payout',
    paymentIds: [deposit.payment_id],
    day: corrected,
  });
  assert(await drainSimulatedSettlement(worker, tenant, origin));
  const late = (await home()).transactions.find((tx: { id: string }) => tx.id === early.id);
  assert.equal(late.payoutMatches.length, 1);
  const found = late.payoutMatches[0];
  const correction = {
    commandId: id(),
    transactionId: late.id,
    accountId: found.accountId,
    match: { entryId: found.entryId, sequence: found.sequence },
  };
  const fixed = await action('transactions/categorize', correction);
  assert.deepEqual(await action('transactions/categorize', correction), fixed);
  assert.equal(
    (
      await fixture.query(
        'SELECT count(*)::int n FROM journal_entries WHERE tenant_id=$1 AND reversal_of=$2 AND posted',
        [tenant, early.entryId],
      )
    ).rows[0].n,
    1,
  );
  const end = Object.fromEntries((await snapshot()).map((v) => [v.role, v.net]));
  assert.equal(end.settlement_bank, '0');
  assert.equal(end.sales_revenue, settled.sales_revenue);
  assert.deepEqual(await nextMonthProfit(), incomeBeforeLatePayout);
  const ending = await http(
    root + '/reports/view',
    { kind: 'cash_flow', period: 'month', anchor: corrected },
    op,
  );
  assert.equal(ending.metrics.closingCashMinor, '9400');
}
