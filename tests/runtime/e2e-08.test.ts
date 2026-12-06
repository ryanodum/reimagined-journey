import { verifyPayoutBookClose } from '../fixtures/payout-book-close.ts';
import { verifyLegacyXeroRefund, verifyXeroRefundRecovery } from '../fixtures/xero-refund-recovery.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID as uuid } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { bookRail, type BookRail } from '../../packages/connectors/src/accounting.ts';
import { drainAccounting, drainBookCallback } from '../../packages/domains/src/accounting-sync.ts';
import { drainSimulatedSettlement } from '../../packages/domains/src/processor-settlement.ts';
import { drainInvoiceCallback } from '../../services/worker/src/invoice-callbacks.ts';

test('E2E-08 | Two independent one-way accounting books reconcile a deposit, sale, tip, fee, partial refund and final payout', async (t) => {
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const worker = new Pool({
    connectionString: process.env.FSM_TEST_DATABASE_URL,
    options: '-c role=fsm_worker_runtime',
  });
  const app = await buildServer({ appPool, identityPool }),
    origin = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await app.close();
    await Promise.all([fixture.end(), appPool.end(), identityPool.end(), worker.end()]);
  });
  async function http(path: string, body: unknown, token?: string, status = 200) {
    const r = await fetch(origin + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(body),
    });
    const content = await r.text();
    assert.equal(r.status, status, content);
    return JSON.parse(content);
  }
  const day = '2026-11-30',
    q = (text: string, v: unknown[]) => fixture.query(text, v);
  const connectionIds: string[] = [];
  for (const scenario of ['qbo', 'xero', 'bookkeeping'] as const) {
    const provider = scenario === 'bookkeeping' ? 'qbo' : scenario;
    const tid = uuid(),
      client = uuid(),
      prop = uuid(),
      contact = uuid(),
      owner = uuid(),
      ident = uuid(),
      email = ident + '@example.test',
      mail = contact + '@example.test',
      pw = uuid() + uuid();
    await q(
      "INSERT INTO tenants(id,display_name,currency,country,timezone) VALUES($1,'Accounting fixture','USD','US','UTC')",
      [tid],
    );
    await q(
      "INSERT INTO subscriptions(tenant_id,plan,state,commitment,included_seats,valid_during,regular_monthly_equivalent) VALUES($1,'Connect','paid','month_to_month',5,tstzrange(now()-interval '1 day',NULL,'[)'),19900)",
      [tid],
    );
    await q('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      ident,
      email,
      await hashPassword(pw),
    ]);
    await q(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at) VALUES($1,$2,$3,'Accounting owner','owner','active',now())",
      [tid, owner, ident],
    );
    await q(
      "INSERT INTO clients(tenant_id,id,kind,display_name,lifecycle,converted_at,created_by) VALUES($1,$2,'company','Maple Services','client',now(),$3)",
      [tid, client, owner],
    );
    await q(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'22 Main Street','Boston','US')",
      [tid, prop, client],
    );
    await q(
      "INSERT INTO contacts(tenant_id,id,client_id,display_name,billing_contact,hub_access) VALUES($1,$2,$3,'Billing',true,true)",
      [tid, contact, client],
    );
    await q(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)",
      [tid, contact, mail],
    );
    await q(
      "INSERT INTO payment_gateways(tenant_id,provider,country,credential_ref,merchant_ref,enabled) VALUES($1,'stripe_connect','US','simulator:invoice',$2,true)",
      [tid, 'acct_' + tid],
    );
    const user = (await http('/v1/session/login', { email, password: pw, tenantId: tid })).accessToken;
    async function graph(query: string, variables = {}, error?: RegExp) {
      const r = await http('/api/graphql/2026-11-01', { query, variables }, user);
      if (error) {
        assert.match(JSON.stringify(r.errors ?? []), error);
        return;
      }
      assert.equal(r.errors, undefined, JSON.stringify({ query, errors: r.errors }));
      return Object.values(r.data)[0] as any;
    }
    const mutation = (op: string, type: string, input: unknown) =>
      graph('mutation($i:' + type + '!){' + op + '(input:$i)}', { i: input });
    const issue = (amount: string) =>
      mutation('issueFinancialInvoice', 'FinancialIssue', {
        commandId: uuid(),
        clientId: client,
        propertyId: prop,
        issuedOn: day,
        dueOn: '2026-12-30',
        currency: 'USD',
        allowCard: true,
        lines: [
          { description: 'Monthly maintenance', quantity: '1', unitPriceMinor: amount, taxable: false },
        ],
      });
    const historical = scenario === 'bookkeeping' ? null : (await issue('4000')).id;
    const login = await graph(
      'mutation{' + (provider === 'qbo' ? 'connectQuickBooks' : 'connectXero') + '(mode:"simulator")}',
    );
    const consent = await graph('mutation($s:String!){authorizeAccountingSimulator(state:$s)}', {
      s: login.state,
    });
    const conn = (
      await mutation('completeAccountingConnection', 'AccountingFinishInput', {
        ...consent,
        syncOn: 'creation',
      })
    ).id;
    connectionIds.push(conn);
    const view = () => graph('{accountingWorkspace}'),
      remote = () => graph('query($c:ID!){accountingRemoteBook(connectionId:$c)}', { c: conn }),
      summary = () => graph('{paymentReconciliation}');
    async function pump() {
      for (let ticks = 0; ticks < 60; ticks++)
        if (!(await drainAccounting(worker, tid))) {
          while (await drainBookCallback(worker, tid, origin)) {}
          return;
        }
      assert.fail('Accounting sync did not stop at the end of the queue.');
    }
    const seedRemote = (externalId: string, name: string, validationError?: string) =>
      mutation('changeSimulatorAccountingRecord', 'SimBookInput', {
        connectionId: conn,
        kind: 'customer',
        externalId,
        name,
        validationError,
      });
    const importDirectory = 'mutation($c:ID!){importQuickBooksDirectory(connectionId:$c)}',
      backfill = 'mutation($c:ID!){backfillQuickBooks(connectionId:$c,from:"2025-01-01")}';
    if (scenario === 'qbo') {
      const migrate = 'mutation($id:ID!){migrateLegacyQuickBooks(connectionId:$id)}';
      await graph(migrate, {id:conn}, /existing legacy/);
      await seedRemote('legacy-maple', 'Maple Services');
      assert.equal((await graph(importDirectory, { c: conn })).count, 1);
      const candidate = (await view()).candidates[0];
      assert.deepEqual(candidate.matches, [client]);
      assert.equal(
        await graph('mutation($i:ID!,$c:ID!){resolveAccountingDuplicate(candidateId:$i,localId:$c)}', {
          i: candidate.id,
          c: client,
        }),
        client,
      );
      assert.equal(await graph(backfill, { c: conn }), 1);
      assert.equal(await graph(backfill, { c: conn }), 0);
      // Simulate an installed pre-cutover connection from an older database.
      await q("UPDATE accounting_connections SET profile='legacy' WHERE tenant_id=$1 AND id=$2",[tid,conn]);
      await pump();
      const before = (await q('SELECT entity_type,local_id,external_id FROM accounting_mappings WHERE tenant_id=$1 AND connection_id=$2 ORDER BY entity_type,local_id',[tid,conn])).rows;
      assert.ok(before.some(row=>row.entity_type==='invoice'), 'legacy worker published the historical invoice');
      await q('UPDATE accounting_mappings SET last_sequence=0 WHERE tenant_id=$1 AND connection_id=$2',[tid,conn]);
      await q("UPDATE accounting_connections SET country='GB' WHERE tenant_id=$1 AND id=$2",[tid,conn]);
      await graph(migrate,{id:conn},/United States and Canada/);
      await q("UPDATE accounting_connections SET country='US' WHERE tenant_id=$1 AND id=$2",[tid,conn]);
      assert.deepEqual(await Promise.all([graph(migrate,{id:conn}),graph(migrate,{id:conn})]),[true,true]);
      const cutover = (await view()).connections.filter((row:any)=>row.id===conn);
      assert.equal(cutover.length,1); assert.equal(cutover[0].profile,'current'); assert.ok(cutover[0].legacyMigratedAt);
      assert.deepEqual((await q('SELECT entity_type,local_id,external_id FROM accounting_mappings WHERE tenant_id=$1 AND connection_id=$2 ORDER BY entity_type,local_id',[tid,conn])).rows,before);
      assert.ok((await q("SELECT FROM accounting_mappings WHERE tenant_id=$1 AND connection_id=$2 AND entity_type='invoice' AND last_sequence>0",[tid,conn])).rowCount);

    } else if (scenario === 'xero') {
      await graph(importDirectory, { c: conn }, /does not support initial import/);
      await graph(backfill, { c: conn }, /does not support historical backfill/);
      assert.deepEqual(await remote(), []);
      await graph(
        'query($id:ID!){accountingRemoteBook(connectionId:$id)}',
        { id: connectionIds[0] },
        /unavailable/i,
      );
    }
    const settle = async (input: Record<string, unknown>) => {
      await mutation('simulateProcessorSettlement', 'SimSettlementInput', {
        commandId: uuid(),
        day,
        ...input,
      });
      assert.equal(await drainSimulatedSettlement(worker, tid, origin), true);
    };
    const deposit = (
      await mutation('prepareProcessorDeposit', 'ProcessorDepositInput', {
        commandId: uuid(),
        clientId: client,
        amountMinor: '2000',
        currency: 'USD',
      })
    ).orderId;
    await settle({ kind: 'deposit', orderId: deposit });
    const dep = (await summary()).deposits.find((r: any) => r.id === deposit);
    assert.ok(dep.paymentId && dep.creditId);
    await settle({ kind: 'payout', paymentIds: [dep.paymentId] });
    assert.equal((await summary()).payouts[0].net, '2000');
    const invoice = (await issue('10000')).id;
    await mutation('applyFinancialCredit', 'FinancialCredit', {
      commandId: uuid(),
      invoiceId: invoice,
      creditId: dep.creditId,
      amountMinor: '2000',
      appliedOn: day,
    });
    await http('/hub/access/request', { tenantId: tid, email: mail }, undefined, 202);
    const message = (
      await q(
        'SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2 ORDER BY delivered_at DESC LIMIT 1',
        [tid, mail],
      )
    ).rows[0].body_text;
    const session = await http('/hub/access/exchange', { token: /#verify=([^\s]+)/.exec(message)![1] });
    const hub = session.token ?? session.sessionToken;
    const b = '/hub/invoices/' + invoice,
      start = await http(b + '/checkout', { commandId: uuid(), amountMinor: '8000', tipMinor: '1000' }, hub);
    await http(b + '/simulate', { attemptId: start.attemptId, choice: 'approve' }, hub);
    await drainInvoiceCallback(worker, tid, origin);
    assert.equal((await http(b + '/refresh', { attemptId: start.attemptId }, hub)).status, 'succeeded');
    const payment = (await summary()).payments.find((x: any) => x.tip === '1000');
    assert.equal(payment.principal, '8000');
    assert.equal(payment.allocations.length, 1);
    await settle({ kind: 'fee', paymentId: payment.id, amountMinor: '300' });
    const refundArgs = {
      commandId: uuid(),
      paymentId: payment.id,
      principalMinor: '2000',
      tipMinor: '0',
      allocationId: payment.allocations[0],
    };
    const refund = await mutation('requestRefund', 'RefundRequestInput', refundArgs);
    assert.equal(refund.state, 'submitted');
    assert.equal(await drainSimulatedSettlement(worker, tid, origin), true);
    assert.equal((await mutation('requestRefund', 'RefundRequestInput', refundArgs)).id, refund.id);
    await settle({ kind: 'payout', paymentIds: [payment.id], refundIds: [refund.id] });
    const reconciled = await summary(),
      payout = reconciled.payouts.find((x: any) => x.net === '6700');
    assert.ok(payout, JSON.stringify(reconciled));
    assert.equal(reconciled.payouts.length, 2);
    assert.equal(
      payout.parts.reduce((s: number, x: any) => s + Number(x.amount), 0),
      6700,
    );
    assert.equal(
      (await q('SELECT invoice_unallocated($1,$2)::text AS balance', [tid, invoice])).rows[0].balance,
      '2000',
    );
    const refundProof = (
      await q(
        'SELECT octet_length(pdf) AS bytes FROM financial_receipt_files WHERE tenant_id=$1 AND refund_id=$2',
        [tid, refund.id],
      )
    ).rows[0];
    assert.ok(refundProof?.bytes > 100);
    const receipt = reconciled.payments.find((x: any) => x.id === payment.id);
    assert.deepEqual(
      [receipt.principal, receipt.tip, receipt.fee, receipt.refunded],
      ['8000', '1000', '300', '2000'],
    );
    if (scenario === 'bookkeeping') {
      await t.test('Posted payout matches the linked bank once and closes on a reconciled statement', () =>
        verifyPayoutBookClose({
          fixture,
          worker,
          tenant: tid,
          origin,
          day,
          invoiceId: invoice,
          clientId: client,
          mutation,
        }),
      );
      continue;
    }
    if (provider === 'xero') {
      await t.test('An unresolved production refund from before the Xero cutover is parked for reconciliation',()=>verifyLegacyXeroRefund(
        fixture,tid,conn,refund.id,itemId=>graph('mutation($i:ID!){syncAccountingRecord(itemId:$i)}',{i:itemId},/pre-upgrade refund directly in Xero/)));
      await t.test(
        'Xero refund survives failed cash write and lost acknowledgment after remote commit',
        async (ctx) => verifyXeroRefundRecovery(ctx, fixture, tid, conn, refund.id, pump,
          itemId => graph('mutation($i:ID!){syncAccountingRecord(itemId:$i)}', {i:itemId})),
      );
    } else await pump();
    const status = await view();
    const scoped = await graph(provider === 'qbo' ? '{quickBooksReconciliation}' : '{xeroSyncStatus}');
    assert.equal((provider === 'qbo' ? scoped.sync : scoped).connections[0].id, conn);
    assert.deepEqual(
      status.queue.filter((r: any) => r.state === 'dead_letter' || r.state === 'retry'),
      [],
      JSON.stringify(status.queue),
    );
    const objects = await remote();
    const chosen = objects.filter((x: any) => x.kind === 'invoice');
    assert.equal(chosen.length, provider === 'qbo' ? 2 : 1, JSON.stringify(objects));
    assert.equal(chosen.filter((x: any) => x.data.id === historical).length, provider === 'qbo' ? 1 : 0);
    assert.equal(chosen.find((x: any) => x.data.id === invoice).data.totalMinor, '10000');
    assert.equal(objects.find((x: any) => x.kind === 'payment').data.principalMinor, '8000');
    if (provider === 'qbo') {
      assert.equal(objects.find((x: any) => x.kind === 'refund').data.principalMinor, '2000');
      for (const k of ['tip', 'fee', 'payout', 'deposit', 'deposit_application'])
        assert.ok(
          objects.some((x: any) => x.kind === k),
          k,
        );
      assert.equal(objects.find((x: any) => x.kind === 'fee').data.totalMinor, '300');
      assert.ok(objects.some((x: any) => x.kind === 'payout' && x.data.totalMinor === '6700'));
    } else {
      assert.ok(status.queue.some((x: any) => x.message?.includes('Tip 1000') && x.state === 'warning'));
      assert.ok(status.queue.some((x: any) => x.message?.includes('Reconcile the applied prepayment')));
      assert.ok(!objects.some((x: any) => x.kind === 'tip'));
    }
    const customer = objects.filter((x: any) => x.kind === 'customer');
    assert.equal(customer.length, 1);
    const ext = customer[0].id;
    await seedRemote(ext, 'Remote only');
    const detail = () =>
      graph('query($id:ID!){clientDetail(clientId:$id){displayName revision}}', { id: client });
    assert.equal((await detail()).displayName, 'Maple Services');
    const edit = (displayName: string, expectedRevision: number) =>
      graph('mutation($i:EditClientInput!){editClient(input:$i){id revision}}', {
        i: { requestId: uuid(), clientId: client, kind: 'company', displayName, expectedRevision },
      });
    await edit('Maple Local First', (await detail()).revision);
    await pump();
    const old = (await view()).queue.find((x: any) => x.kind === 'customer' && x.state === 'sent');
    assert.ok(old, JSON.stringify((await view()).queue));
    await seedRemote(ext, 'Remote second edit', 'Invalid customer mapping');
    await edit('Maple Local Final', (await detail()).revision);
    await pump();
    const failed = (await view()).queue.find((x: any) => x.kind === 'customer' && x.state === 'dead_letter');
    assert.match(failed.message, /Invalid customer mapping/);
    await seedRemote(ext, 'Remote second edit');
    assert.equal(await graph('mutation($i:ID!){syncAccountingRecord(itemId:$i)}', { i: failed.id }), true);
    await pump();
    const after = (await remote()).filter((x: any) => x.kind === 'customer');
    assert.equal(after.length, 1);
    assert.equal(after[0].id, ext);
    assert.equal(after[0].data.title, 'Maple Local Final');
    const record = (
      await q(
        'SELECT s.sequence::text,c.callback_key FROM accounting_sync_items s JOIN accounting_connections c ON(c.tenant_id,c.id)=(s.tenant_id,s.connection_id) WHERE s.tenant_id=$1 AND s.id=$2',
        [tid, old.id],
      )
    ).rows[0];
    const raw = JSON.stringify({ eventId: uuid(), itemId: old.id, sequence: record.sequence }),
      signature = createHmac('sha256', record.callback_key).update(raw).digest('base64');
    const callback = await fetch(origin + '/v1/accounting/' + tid + '/' + conn + '/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-fsm-books-signature': signature },
      body: raw,
    });
    assert.equal(callback.status, 200);
    assert.equal((await callback.json()).applied, false);
    // A different, late event above is stale. Replay of the original acknowledgment
    // after the mapping advanced must still return its original accepted decision.
    const firstAck = (await q('SELECT applied FROM accounting_callbacks WHERE tenant_id=$1 AND connection_id=$2 AND event_ref=$3',
      [tid, conn, 'sim-' + old.id])).rows[0];
    assert.equal(firstAck?.applied, true);
    const replayBody = JSON.stringify({eventId:'sim-' + old.id, itemId:old.id, sequence:record.sequence});
    const replay = await fetch(origin + '/v1/accounting/' + tid + '/' + conn + '/webhook', {
      method:'POST',headers:{'content-type':'application/json',
        'x-fsm-books-signature':createHmac('sha256',record.callback_key).update(replayBody).digest('base64')},
      body:replayBody,
    });
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).applied, firstAck.applied);
    assert.equal((await detail()).displayName, 'Maple Local Final');
    assert.equal((await view()).queue.find((x: any) => x.id === failed.id).state, 'sent');
    const later = (await q("SELECT to_char(current_date+3,'YYYY-MM-DD') AS day", [])).rows[0].day;
    await settle({ kind: 'dispute', paymentId: payment.id, day: later, amountMinor: '500' });
    const dispute = (await summary()).disputes[0],
      proof = {
        commandId: uuid(),
        disputeId: dispute.id,
        description: 'Monthly scheduled maintenance',
        customerName: 'Maple Services',
        serviceDate: day,
      };
    assert.equal(dispute.state, 'needs_response');
    assert.equal(await mutation('submitDisputeEvidence', 'DisputeEvidenceInput', proof), true);
    assert.equal(await mutation('submitDisputeEvidence', 'DisputeEvidenceInput', proof), true);
    assert.equal((await summary()).disputes[0].state, 'submitted');
    const sameDispute = {
      kind: 'dispute',
      paymentId: payment.id,
      disputeId: dispute.id,
      day: later,
      amountMinor: '500',
    };
    await settle({ ...sameDispute, disputeState: 'needs_response' });
    assert.equal(
      (await summary()).disputes[0].state,
      'submitted',
      'A delayed notice cannot erase submitted evidence',
    );
    await settle({ ...sameDispute, disputeState: 'won' });
    await settle({ ...sameDispute, disputeState: 'submitted' });
    await settle({ ...sameDispute, disputeState: 'won' });
    assert.equal((await summary()).disputes[0].state, 'won');
    const disputePostings = (
      await q(
        "SELECT event_type,count(*)::int n FROM journal_entries WHERE tenant_id=$1 AND document_key=$2 AND event_type LIKE 'dispute.%' GROUP BY event_type ORDER BY event_type",
        [tid, 'payment/' + payment.id],
      )
    ).rows;
    assert.deepEqual(disputePostings, [
      { event_type: 'dispute.opened', n: 1 },
      { event_type: 'dispute.won', n: 1 },
    ]);

    assert.equal(
      (
        await q(
          'SELECT count(*)::int AS n FROM processor_dispute_submissions WHERE tenant_id=$1 AND dispute_id=$2',
          [tid, dispute.id],
        )
      ).rows[0].n,
      1,
    );
    if (provider === 'qbo') {
      const journalCount = async () =>
        (await q('SELECT count(*)::int AS n FROM journal_entries WHERE tenant_id=$1', [tid])).rows[0].n;
      const beforeInquiry = await journalCount();
      const caseInput = { kind: 'dispute', paymentId: payment.id, amountMinor: '375', day: later };
      await settle({ ...caseInput, disputeState: 'inquiry_needs_response', disputeMovements: [] });
      const inquiry = (await summary()).disputes.find(
        (x: { state: string }) => x.state === 'inquiry_needs_response',
      );
      assert.ok(inquiry);
      const status = async () => (await summary()).disputes.find((x: { id: string }) => x.id === inquiry.id);
      const update = (disputeState: string, disputeMovements: object[]) =>
        settle({ ...caseInput, disputeId: inquiry.id, disputeState, disputeMovements });
      const ask = { ...proof, disputeId: inquiry.id, commandId: uuid() };
      await mutation('submitDisputeEvidence', 'DisputeEvidenceInput', ask);
      await update('inquiry_needs_response', []);
      assert.equal((await status()).state, 'inquiry_submitted');
      await update('inquiry_closed', []);
      await update('inquiry_submitted', []);
      assert.equal((await status()).state, 'inquiry_closed');
      assert.equal(await journalCount(), beforeInquiry);

      await update('needs_response', []);
      await mutation('submitDisputeEvidence', 'DisputeEvidenceInput', { ...ask, commandId: uuid() });
      assert.equal((await status()).state, 'submitted');
      assert.equal(await journalCount(), beforeInquiry);
      const hold = { ref: 'txn_hold_finance_test', amount: '-375', fee: '25', day: later };
      const release = { ref: 'txn_release_finance_test', amount: '375', fee: '-25', day: later };
      await update('submitted', [hold]);
      await update('won', [hold]);
      assert.deepEqual(
        [(await status()).state, (await status()).withheldMinor, (await status()).fee],
        ['won', '375', '25'],
      );
      await update('won', [hold, release]);
      await update('won', [release, hold]);
      await update('inquiry_needs_response', []);
      assert.deepEqual(
        [(await status()).state, (await status()).withheldMinor, (await status()).fee],
        ['won', '0', '0'],
      );
      assert.equal(await journalCount(), beforeInquiry + 2);
      assert.deepEqual(
        (
          await q(
            'SELECT stage FROM processor_dispute_submissions WHERE tenant_id=$1 AND dispute_id=$2 ORDER BY stage',
            [tid, inquiry.id],
          )
        ).rows,
        [{ stage: 'dispute' }, { stage: 'inquiry' }],
      );
      const history = (
        await q(
          'SELECT DISTINCT observed_dispute_state AS state FROM processor_events WHERE tenant_id=$1 AND object_ref=$2',
          [tid, inquiry.reference],
        )
      ).rows.map((r) => r.state);
      assert.ok(history.includes('inquiry_closed') && history.includes('won'));

      const lossCase = { ...caseInput, amountMinor: '225', disputeState: 'lost' };
      await settle({ ...lossCase, disputeMovements: [] });
      const loss = (await summary()).disputes.find((x: { state: string }) => x.state === 'lost');
      const paidLoss = { ...lossCase, disputeId: loss.id };
      const actualDebit = { ref: 'txn_loss_cash_test', amount: '-225', fee: '0', day: later };
      await settle({ ...paidLoss, disputeMovements: [actualDebit] });
      await settle({ ...paidLoss, disputeMovements: [actualDebit] });
      assert.equal((await summary()).disputes.find((x: { id: string }) => x.id === loss.id).lossMinor, '225');
      // A late win and authenticated full return release the recognized loss exactly once.
      const recovered = {
        ...paidLoss,
        disputeState: 'won',
        disputeMovements: [
          actualDebit,
          { ref: 'txn_loss_recovery_test', amount: '225', fee: '0', day: later },
        ],
      };
      await settle(recovered);
      await settle(recovered);
      const resolved = (await summary()).disputes.find((x: { id: string }) => x.id === loss.id);
      assert.deepEqual([resolved.state, resolved.lossMinor, resolved.withheldMinor], ['won', '0', '0']);
      const withdrawn = { ...caseInput, amountMinor: '50', disputeState: 'withdrawn', disputeMovements: [] };
      const beforeWithdrawal = await journalCount();
      await settle(withdrawn);
      assert.equal(await journalCount(), beforeWithdrawal);
      assert.ok((await summary()).disputes.find((x: { state: string }) => x.state === 'withdrawn'));

      // Existing installations may have an immutable status-inferred hold for a warning.
      const legacyId = uuid(),
        legacyRef = 'dp_sim_legacy_' + legacyId;
      const seeded = await fixture.connect();
      try {
        await seeded.query('BEGIN');
        await seeded.query("SELECT set_config('fsm.tenant_id',$1,true)", [tid]);
        const { postJournal } = await import('../../packages/domains/src/financial-ledger.ts');
        const pgid = (await seeded.query('SELECT id FROM payment_gateways WHERE tenant_id=$1', [tid])).rows[0]
          .id;
        const oldEntry = await postJournal(seeded, {
          tenantId: tid,
          key: 'processor/' + pgid + '/dispute.opened/' + legacyRef,
          document: 'payment/' + payment.id,
          event: 'dispute.opened',
          date: later,
          currency: 'USD',
          memo: 'Legacy assumed dispute',
          lines: [
            { account: 'disputed_funds', amount: 375n },
            { account: 'processor_clearing', amount: -375n },
          ],
        });
        await seeded.query(
          "INSERT INTO payment_disputes(tenant_id,id,payment_id,provider_ref,state,amount_minor,fee_minor,evidence_due_at,entry_id,ledger_basis) VALUES($1,$2,$3,$4,'needs_response',375,0,$5,$6,'legacy')",
          [tid, legacyId, payment.id, legacyRef, later, oldEntry],
        );
        await seeded.query('COMMIT');
      } catch (error) {
        await seeded.query('ROLLBACK');
        throw error;
      } finally {
        seeded.release();
      }
      const awaiting = (await summary()).disputes.find((x:{id:string})=>x.id===legacyId);
      assert.equal(awaiting.ledgerBasis,'legacy');
      const replay = await mutation('simulateProcessorSettlement','SimSettlementInput',{
        ...caseInput,commandId:uuid(),disputeId:legacyId,disputeState:'inquiry_closed',disputeMovements:[],
      });
      // An earlier release already acknowledged this event ID after assuming a full cash withdrawal.
      await q(
        "INSERT INTO processor_events(tenant_id,gateway_id,provider_event,kind,object_ref) VALUES($1,$2,$3,'charge.dispute.closed',$4)",
        [tid,replay.gatewayId,replay.eventId,legacyRef],
      );
      assert.equal(await drainSimulatedSettlement(worker,tid,origin),true);
      const refresh = {commandId:uuid(),disputeId:legacyId};
      assert.equal(await mutation('refreshProcessorDispute','RefreshDisputeInput',refresh),true);
      assert.equal(await mutation('refreshProcessorDispute','RefreshDisputeInput',refresh),true);
      const correction = (
        await q(
          `SELECT j.posted AS original_posted,r.posted AS correction_posted,d.ledger_basis AS basis,d.state
       FROM payment_disputes d JOIN journal_entries j ON(j.tenant_id,j.id)=(d.tenant_id,d.entry_id)
       JOIN journal_entries r ON(r.tenant_id,r.reversal_of)=(j.tenant_id,j.id)
       WHERE d.tenant_id=$1 AND d.id=$2`,
          [tid, legacyId],
        )
      ).rows;
      assert.deepEqual(correction, [
        { original_posted: true, correction_posted: true, basis: 'movements', state: 'inquiry_closed' },
      ]);
    }
    // Verify voids on both sides of initial export and preserve both immutable deposit journal dates.
    for (const drainBeforeVoid of [true,false]) {
      const fresh = await issue('10000');
      const releaseDay='2026-12-01';
      const order = (await mutation('prepareProcessorDeposit','ProcessorDepositInput',{
        commandId:uuid(),clientId:client,amountMinor:'2000',currency:'USD'
      })).orderId;
      await settle({kind:'deposit',orderId:order});
      const credit = (await summary()).deposits.find((d: {id:string}) => d.id===order);
      await mutation('applyFinancialCredit','FinancialCredit',{
        commandId:uuid(),invoiceId:fresh.id,creditId:credit.creditId,amountMinor:'2000',appliedOn:day
      });
      if (drainBeforeVoid) await pump();
      const {revision}=(await q('SELECT revision FROM invoices WHERE tenant_id=$1 AND id=$2',[tid,fresh.id])).rows[0];
      await mutation('changeInvoiceStatus','InvoiceStatusInput',{commandId:uuid(),invoiceId:fresh.id,
        expectedRevision:revision,action:'void',effectiveOn:releaseDay,reason:'Duplicate sale'});
      await pump();
      const books=await remote();
      const synced=books.filter((r: any)=>r.kind==='invoice'&&r.data.id===fresh.id);
      assert.equal(synced.length,1);
      assert.equal(synced[0].data.lifecycle,'void');
      assert.equal(synced[0].data.totalMinor,'0');
      const queue=(await q("SELECT state FROM accounting_sync_items WHERE tenant_id=$1 AND connection_id=$2 AND local_id=$3 AND entity_type='invoice' AND reason='void'",[tid,conn,fresh.id])).rows;
      assert.deepEqual(queue,[{state:'sent'}]);
      if (provider==='qbo') {
        const application=(await q('SELECT entry_id,release_entry_id FROM credit_applications WHERE tenant_id=$1 AND invoice_id=$2',[tid,fresh.id])).rows[0];
        const applied=books.find((r:any)=>r.data.id===application.entry_id);
        const released=books.find((r:any)=>r.data.id===application.release_entry_id);
        assert.notEqual(applied.id,released.id);
        assert.deepEqual([applied.data.day,released.data.day],[day,releaseDay]);
        assert.deepEqual(applied.data.postings,[{account:'deposit',amountMinor:'2000'},{account:'receivable',amountMinor:'-2000'}]);
        assert.deepEqual(released.data.postings,[{account:'deposit',amountMinor:'-2000'},{account:'receivable',amountMinor:'2000'}]);
        const ref=await mutation('requestRefund','RefundRequestInput',{commandId:uuid(),paymentId:credit.paymentId,creditId:credit.creditId,principalMinor:'1000',tipMinor:'0'});
        assert.equal(await drainSimulatedSettlement(worker,tid,origin),true);
        await pump();
        const refunded=(await remote()).find((r:any)=>r.kind==='refund'&&r.data.id===ref.id);
        assert.deepEqual(refunded.data.postings,[{account:'deposit',amountMinor:'1000'},{account:'clearing',amountMinor:'-1000'}]);
      }
    }
    // The processor confirms an old deposit after two consecutive bookkeeping periods have closed.
    await q(
      `INSERT INTO book_periods(tenant_id,starts_on,ends_on,state,closed_by,closed_at)
     VALUES ($1,'2026-08-01','2026-08-31','closed',$2,now()),($1,'2026-09-01','2026-09-30','closed',$2,now())`,
      [tid, owner],
    );
    const lateDeposit = await mutation('prepareProcessorDeposit', 'ProcessorDepositInput', {
      commandId: uuid(),
      clientId: client,
      amountMinor: '1250',
      currency: 'USD',
    });
    const lateReceipt = { kind: 'deposit', orderId: lateDeposit.orderId, day: '2026-08-29' };
    await settle(lateReceipt);
    const lateJournal = (
      await q(
        `SELECT p.received_at::date::text AS receipt_day, j.source_effective_on::text AS source_day,
        j.effective_on::text AS posting_day, j.posted, p.principal_minor AS amount
     FROM processor_deposit_orders o JOIN payments p ON (p.tenant_id,p.id)=(o.tenant_id,o.payment_id)
     JOIN journal_entries j ON (j.tenant_id,j.id)=(p.tenant_id,p.posted_entry_id)
     WHERE o.tenant_id=$1 AND o.id=$2`,
        [tid, lateDeposit.orderId],
      )
    ).rows;
    assert.deepEqual(lateJournal, [
      {
        receipt_day: '2026-08-29',
        source_day: '2026-08-29',
        posting_day: '2026-10-01',
        posted: true,
        amount: '1250',
      },
    ]);
    await pump();
    if (provider === 'qbo') {
      const externalDeposit = (await remote()).find(
        (remote: any) => remote.kind === 'deposit' && remote.data.principalMinor === '1250',
      );
      assert.equal(externalDeposit?.data.day, '2026-10-01');
    }
    if (provider === 'qbo') {
      await pump();
      const makeCustomer = async (name:string) => graph(
        'mutation($i:CreateClientInput!){createClient(input:$i){id}}',
        {i:{requestId:uuid(),displayName:name,kind:'company'}});
      const deferred=await makeCustomer('Provider response retry');
      const following=await makeCustomer('Next customer export');
      const live=bookRail(false), prototype=Object.getPrototypeOf(bookRail(true)) as BookRail;
      const simulatedSend=prototype.send;
      const originalFetch=globalThis.fetch;
      const transport=t.mock.method(globalThis,'fetch', (url: RequestInfo | URL, init?:RequestInit) =>
        new URL(String(url)).hostname.endsWith('intuit.com')
          ? Promise.resolve(new Response('{"Customer":',{status:200}))
          : originalFetch(url,init));
      const adapter=t.mock.method(prototype,'send',function(this:BookRail,...args:Parameters<BookRail['send']>){
        const [db,connection,doc,config,key,mapping]=args;
        return doc.id===deferred.id
          ? live.send(db,{...connection,account:'123',access:'fixture'},doc,config,key,mapping)
          : simulatedSend.call(this,...args);
      });
      const item=async (id:string)=>(await q('SELECT id,state,attempt_count FROM accounting_sync_items WHERE tenant_id=$1 AND connection_id=$2 AND local_id=$3 ORDER BY sequence DESC LIMIT 1',[tid,conn,id])).rows[0];
      try {
        assert.equal(await drainAccounting(worker,tid),true);
        assert.equal((await item(deferred.id)).state,'retry');
        assert.equal(await drainAccounting(worker,tid),true);
        const successful=await item(following.id);
        assert.equal(successful.state,'sent');
        while(await drainBookCallback(worker,tid,origin)) {}
        assert.equal((await q('SELECT applied FROM accounting_callbacks WHERE tenant_id=$1 AND event_ref=$2',
          [tid,'sim-'+successful.id])).rows[0].applied,true);
        for(let attempt=2;attempt<=8;attempt++){
          await q("UPDATE accounting_sync_items SET retry_at=now() WHERE tenant_id=$1 AND local_id=$2 AND state='retry'",[tid,deferred.id]);
          assert.equal(await drainAccounting(worker,tid),true);
        }
        const parked=await item(deferred.id);
        assert.equal(parked.state,'dead_letter');
        assert.equal(parked.attempt_count,8);
      } finally {
        adapter.mock.restore();
        transport.mock.restore();
      }
      await graph('mutation($id:ID!){syncAccountingRecord(itemId:$id)}',{id:(await item(deferred.id)).id});
      await pump();
      assert.equal((await item(deferred.id)).state,'sent');
    }
    const mapped = (
      await q(
        "SELECT external_id FROM accounting_mappings WHERE tenant_id=$1 AND connection_id=$2 AND entity_type='customer' AND local_id=$3",
        [tid, conn, client],
      )
    ).rows[0].external_id;
    const pull = () => graph('mutation($id:ID!){pullAccountingChanges(connectionId:$id)}', { id: conn });
    await seedRemote(mapped, 'First remote edit');
    assert.equal((await pull()).skipped, true);
    await mutation('configureAccounting', 'ConfigureBooksInput', {
      connectionId: conn,
      syncDirection: 'two_way',
    });
    for (const resolution of ['keep_local', 'accept_remote']) {
      const localName = 'Local ' + resolution,
        remoteName = 'Remote ' + resolution;
      await q('UPDATE clients SET display_name=$3,revision=revision+1 WHERE tenant_id=$1 AND id=$2', [
        tid,
        client,
        localName,
      ]);
      await seedRemote(mapped, remoteName);
      await pull();
      const conflicts = (await view()).conflicts.filter(
        (row: { connectionId: string; externalRef: string }) =>
          row.connectionId === conn && row.externalRef === mapped,
      );
      assert.ok(conflicts.length);
      for (const conflict of conflicts)
        assert.equal(
          await graph(
            'mutation($id:ID!,$r:String!){resolveAccountingConflict(conflictId:$id,resolution:$r)}',
            { id: conflict.id, r: resolution },
          ),
          true,
        );
      await pump();
      assert.equal(
        (await q('SELECT display_name FROM clients WHERE tenant_id=$1 AND id=$2', [tid, client])).rows[0]
          .display_name,
        resolution === 'keep_local' ? localName : remoteName,
      );
    }
  }
});
