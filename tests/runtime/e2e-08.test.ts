import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID as uuid } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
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
  for (const provider of ['qbo', 'xero'] as const) {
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
    const historical = (await issue('4000')).id;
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
    if (provider === 'qbo') {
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

    } else {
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
    await pump();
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
    assert.equal(objects.find((x: any) => x.kind === 'refund').data.principalMinor, '2000');
    if (provider === 'qbo') {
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
    assert.equal(
      (
        await q(
          'SELECT count(*)::int AS n FROM processor_dispute_submissions WHERE tenant_id=$1 AND dispute_id=$2',
          [tid, dispute.id],
        )
      ).rows[0].n,
      1,
    );
  }
});
