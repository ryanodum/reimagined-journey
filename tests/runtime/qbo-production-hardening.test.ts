import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { bookRail, qboRequest, type BookObject } from '../../packages/connectors/src/accounting.ts';
import { getConn, readyRail, simAccounts } from '../../packages/domains/src/accounting-access.ts';
import { drainAccounting, drainAccountingPull } from '../../packages/domains/src/accounting-sync.ts';
import { recurringTransaction } from '../../packages/domains/src/recurring-transaction.ts';
import { issueInvoiceDocument } from '../../packages/domains/src/financial-invoices.ts';
import { recordInvoicePayment } from '../../packages/domains/src/financial-payments.ts';
import { postJournal } from '../../packages/domains/src/financial-ledger.ts';
import { createPeriod, preparePeriod } from '../../packages/domains/src/workforce-payroll.ts';
import { exportQboPayroll, drainPayrollWithCredentials } from '../../packages/domains/src/workforce-qbo.ts';
import { accountingResolvers } from '../../services/api/src/accounting.ts';
import { withStaffContext, type ApiContext } from '../../services/api/src/staff-context.ts';

const accounts = { ...simAccounts, serviceItem: '10', taxCode: '3', exemptTaxCode: '5' };
const day = '2026-12-01';
const invoice: BookObject = {
  kind: 'invoice',
  id: 'local',
  title: 'INV-1',
  currency: 'USD',
  day,
  customer: '14',
  taxMinor: '825',
  lines: [
    {
      description: 'Material',
      quantity: '1',
      unitMinor: '10000',
      amountMinor: '10000',
      taxable: true,
      itemRef: '24',
    },
    { description: 'Extra', quantity: '1', unitMinor: '200', amountMinor: '200', taxable: false },
  ],
};
type WireLine = { SalesItemLineDetail: { ItemRef: { value: string }; TaxCodeRef: { value: string } } };
const refs = (lines: WireLine[]) =>
  lines.map(({ SalesItemLineDetail: detail }) => [detail.ItemRef.value, detail.TaxCodeRef.value]);
function environment(t: TestContext, vars: Record<string, string>) {
  for (const [key, value] of Object.entries(vars)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}
test('QBO invoice lines use mapped items, the configured fallback, and regional tax codes', () => {
  for (const country of [undefined, 'US', 'CA', 'GB']) {
    const body = qboRequest({ ...invoice, country }, accounts).body;
    const us = country === undefined || country === 'US';
    assert.equal(body.GlobalTaxCalculation, us ? undefined : 'TaxExcluded');
    assert.deepEqual(refs(body.Line as WireLine[]), [
      ['24', us ? 'TAX' : '3'],
      ['10', us ? 'NON' : '5'],
    ]);
    assert.deepEqual(
      body.TxnTaxDetail,
      us ? { TxnTaxCodeRef: { value: '3' }, TotalTax: 8.25 } : { TotalTax: 8.25 },
    );
  }
  for (const country of ['CA', 'GB']) {
    const doc = { ...invoice, country };
    for (const exemptTaxCode of [undefined, '  ', ' tAx ', 'nOn']) {
      assert.throws(() => qboRequest(doc, { ...accounts, exemptTaxCode }), /exemptTaxCode/);
    }
    for (const taxCode of ['tax', ' NON ']) {
      assert.throws(() => qboRequest(doc, { ...accounts, taxCode }), /taxCode/);
    }
  }
  assert.deepEqual(
    qboRequest({ ...invoice, country: 'CA', taxMinor: '0', lines: [invoice.lines![1]] }, accounts).body
      .TxnTaxDetail,
    { TotalTax: 0 },
  );
});

test('production transport selects the configured Intuit host and preserves exact decimal totals', async (t) => {
  environment(t, { FSM_QBO_ENVIRONMENT: 'sandbox' });
  const hosts: string[] = [];
  let rawTax = '8.26',
    rawTotal = '110.26';
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    hosts.push(url.hostname);
    return new Response(
      '{"Invoice":{"Id":"41","SyncToken":"1","TxnTaxDetail":{"TotalTax":' +
        rawTax +
        '},"TotalAmt":' +
        rawTotal +
        '}}',
    );
  });
  const send = (doc: BookObject) =>
    bookRail(false).send(
      {} as PoolClient,
      { id: 'test', tenant: 'test', provider: 'qbo', account: '1234', access: 'test' },
      doc,
      accounts,
      'stable',
    );
  assert.deepEqual((await send(invoice)).invoiceEvidence, {
    remoteTaxMinor: '826',
    remoteTotalMinor: '11026',
    taxDiscrepancyMinor: '1',
  });
  process.env.FSM_QBO_ENVIRONMENT = 'production';
  rawTax = '8.250';
  rawTotal = '90071992547409.913';
  assert.deepEqual((await send({ ...invoice, currency: 'KWD', taxMinor: '8250' })).invoiceEvidence, {
    remoteTaxMinor: '8250',
    remoteTotalMinor: '90071992547409913',
    taxDiscrepancyMinor: '0',
  });
  rawTax = '8e1';
  rawTotal = '1000';
  assert.deepEqual((await send({ ...invoice, currency: 'JPY', taxMinor: '81' })).invoiceEvidence, {
    remoteTaxMinor: '80',
    remoteTotalMinor: '1000',
    taxDiscrepancyMinor: '-1',
  });
  process.env.FSM_QBO_ENVIRONMENT = 'sandbx';
  await assert.rejects(send(invoice), /FSM_QBO_ENVIRONMENT/);
  assert.deepEqual(hosts, [
    'sandbox-quickbooks.api.intuit.com',
    'quickbooks.api.intuit.com',
    'quickbooks.api.intuit.com',
  ]);
});

for (const plan of ['Solo', 'Crew'] as const) {
  test(
    plan + ' authorizes, pushes the five QBO record types, and renews outside PostgreSQL checkouts',
    async (t) => {
      environment(t, {
        FSM_ACCOUNTING_VAULT_KEY: randomBytes(32).toString('base64'),
        FSM_QBO_CLIENT_ID: 'test',
        FSM_QBO_CLIENT_SECRET: 'test',
        FSM_ACCOUNTING_REDIRECT_URI: 'https://example.test/oauth',
        FSM_QBO_ENVIRONMENT: 'sandbox',
      });
      const tenant = randomUUID(),
        member = randomUUID(),
        identity = randomUUID(),
        session = randomUUID();
      const sessionName = 'n09-' + tenant;
      const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
      const app = new Pool({
        connectionString: process.env.FSM_DATABASE_URL,
        application_name: sessionName,
        max: 1,
      });
      const worker = new Pool({
        connectionString: process.env.FSM_TEST_DATABASE_URL,
        options: '-c role=fsm_worker_runtime',
        application_name: sessionName,
        max: 1,
      });
      t.after(async () => {
        await Promise.all([fixture.end(), app.end(), worker.end()]);
      });
      const country = plan === 'Solo' ? 'US' : 'CA',
        currency = country === 'US' ? 'USD' : 'CAD';
      const ctx: ApiContext = {
        appPool: app,
        transport: 'authenticated_service',
        actor: {
          tenantId: tenant,
          memberId: member,
          identityId: identity,
          sessionId: session,
          roleKey: 'owner',
        },
      };
      const commands = accountingResolvers.Mutation;
      const dashboard = () => accountingResolvers.Query.accountingWorkspace(null, {}, ctx);
      await fixture.query(
        "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'QBO shop',$2,$3,'UTC')",
        [tenant, country, currency],
      );
      await fixture.query(
        `INSERT INTO subscriptions(tenant_id,plan,state,commitment,included_seats,regular_monthly_equivalent,valid_during)
      VALUES($1,$2,'paid','month_to_month',$3,$4,tstzrange(now()-interval '1 day',null))`,
        [tenant, plan, plan === 'Solo' ? 1 : 10, plan === 'Solo' ? 3900 : 9900],
      );
      await fixture.query("INSERT INTO identities(id,email,password_hash) VALUES($1,$2,'fixture')", [
        identity,
        identity + '@example.test',
      ]);
      await fixture.query(
        `INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at)
      VALUES($1,$2,$3,'Owner','owner','active',now())`,
        [tenant, member, identity],
      );
      await fixture.query(
        `INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,device_ref,generation,authenticated_at,expires_at)
      VALUES($1,$2,$3,$4,'bookkeeper',1,now(),now()+interval '1 hour')`,
        [tenant, session, member, randomBytes(32)],
      );
      let connectionId = '',
        failFirstCustomer = true;
      const probes: { grant: string; checkedOut: number; transactions: number; locks: boolean }[] = [];
      const refreshes: string[] = [];
      const invoiceLines: WireLine[][] = [];
      let acknowledgedInvoice: Record<string, unknown> | undefined;
      let invoiceTotals: { TxnTaxDetail?: { TotalTax?: number | string | null }; TotalAmt?: number | string } =
        plan === 'Solo'
          ? { TxnTaxDetail: { TotalTax: '8.26' }, TotalAmt: '110.26' }
          : { TxnTaxDetail: { TotalTax: 8.25 }, TotalAmt: 110.25 };
      const objects: Record<string, string> = {
        customer: 'Customer',
        item: 'Item',
        invoice: 'Invoice',
        payment: 'Payment',
        journalentry: 'JournalEntry',
      };
      t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
        if (url.hostname === 'oauth.platform.intuit.com') {
          const params = init.body as URLSearchParams,
            grant = params.get('grant_type')!;
          const checkedOut = app.totalCount - app.idleCount + worker.totalCount - worker.idleCount;
          const activity = await fixture.query(
            `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname=current_database() AND application_name=$1 AND xact_start IS NOT NULL`,
            [sessionName],
          );
          const locks = await recurringTransaction(fixture, tenant, async (db) => {
            await db.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE NOWAIT', [tenant]);
            if (connectionId)
              await db.query(
                'SELECT id FROM accounting_tokens WHERE tenant_id=$1 AND id=$2 FOR UPDATE NOWAIT',
                [tenant, connectionId],
              );
            return true;
          });
          probes.push({ grant, checkedOut, transactions: activity.rows[0].n, locks });
          if (grant === 'refresh_token') {
            refreshes.push(params.get('refresh_token')!);
            if (refreshes.length === 1) {
              const same = await recurringTransaction(app, tenant, (db) => getConn(db, tenant, connectionId));
              await assert.rejects(readyRail(app, same), /renewal is in progress/);
            }
          }
          return Response.json({
            access_token: 'access-' + refreshes.length,
            refresh_token: 'refresh-' + refreshes.length,
            expires_in: 3600,
          });
        }
        assert.equal(url.hostname, 'sandbox-quickbooks.api.intuit.com');
        const path = url.pathname.split('/').at(-1)!;
        if (path === 'query') {
          // A payment changes the provider version and balance without changing the billed lines or tax.
          const query = url.searchParams.get('query') ?? '';
          if (acknowledgedInvoice && query.includes('FROM Invoice WHERE')) {
            const paid = {
              ...acknowledgedInvoice,
              SyncToken: '2',
              Balance: 0,
              MetaData: { LastUpdatedTime: new Date(Date.now() - 60000).toISOString() },
            };
            return Response.json({
              QueryResponse: query.startsWith('SELECT COUNT') ? { totalCount: 1 } : { Invoice: [paid] },
            });
          }
          return Response.json({ QueryResponse: { totalCount: 0 } });
        }
        if (path === 'timeactivity') return Response.json({ TimeActivity: { Id: 'remote-payroll' } });
        if (path === 'customer' && failFirstCustomer) {
          failFirstCustomer = false;
          return new Response('', { status: 422 });
        }
        const body = JSON.parse(String(init.body));
        const ack = {
          ...body,
          Id: path === 'invoice' ? 'remote-' + body.DocNumber : 'remote-' + path,
          SyncToken: '1',
          ...(path === 'invoice' && invoiceTotals),
        };
        if (path === 'invoice') {
          invoiceLines.push(body.Line);
          acknowledgedInvoice = ack;
        }
        return Response.json({ [objects[path]]: ack });
      });
      assert.deepEqual((await dashboard()).connections, []);
      const { state } = await commands.connectQuickBooks(null, { mode: 'production' }, ctx);
      const realm = BigInt('0x' + tenant.replaceAll('-', '')).toString();
      const result = await commands.completeAccountingConnection(
        null,
        { input: { state, code: 'fixture', accountRef: realm } },
        ctx,
      );
      connectionId = result.id;
      assert.equal(result.syncDirection, 'one_way_push');
      await commands.configureAccounting(
        null,
        {
          input: {
            connectionId,
            accounts: Object.entries(accounts).map(([name, reference]) => ({ name, reference })),
          },
        },
        ctx,
      );
      const expire = () =>
        fixture.query('UPDATE accounting_tokens SET expires_at=now() WHERE tenant_id=$1 AND id=$2', [
          tenant,
          connectionId,
        ]);
      const client = randomUUID(),
        item = randomUUID();
      await fixture.query(
        `INSERT INTO clients(tenant_id,id,kind,display_name,lifecycle,converted_at,created_by)
      VALUES($1,$2,'company','Field services','client',now(),$3)`,
        [tenant, client, member],
      );
      await expire();
      assert.equal(await drainAccounting(worker, tenant), true);
      const failed = (await dashboard()).queue.find((j) => j.localId === client);
      assert.equal(failed?.state, 'dead_letter');
      await commands.syncAccountingRecord(null, { itemId: failed!.id }, ctx);
      // A second expiration must use the first rotated refresh token despite the rejected customer export.
      await expire();
      await drainAccounting(worker, tenant);
      assert.deepEqual(refreshes, ['refresh-0', 'refresh-1']);
      await fixture.query(
        `INSERT INTO catalog_items(tenant_id,id,kind,name,currency,unit_cost_minor,unit_price_minor)
      VALUES($1,$2,'material','Filter',$3,2000,10000)`,
        [tenant, item, currency],
      );
      const issueInvoice = () => recurringTransaction(app, tenant, (db) =>
        issueInvoiceDocument(db, {
          tenantId: tenant,
          clientId: client,
          memberId: member,
          sourceKey: randomUUID(),
          issuedOn: day,
          dueOn: day,
          currency,
          lines: [
            {
              description: 'Filter',
              catalogItemId: item,
              quantity: '1',
              unitPriceMinor: '10000',
              taxRateBps: 825,
              taxable: true,
            },
            { description: 'Extra', quantity: '1', unitPriceMinor: '200', taxable: false },
          ],
        }),
      );
      const posted = await issueInvoice();
      await recurringTransaction(app, tenant, async (db) => {
        const { paymentId } = await recordInvoicePayment(db, {
          tenantId: tenant,
          invoiceId: posted.id,
          amountMinor: '2000',
          method: 'cash',
          receivedOn: day,
          memberId: member,
          commandId: randomUUID(),
        });
        const key = randomUUID();
        const entry = await postJournal(db, {
          tenantId: tenant,
          key,
          document: key,
          event: 'refund',
          date: day,
          currency,
          memo: 'Settled refund',
          lines: [
            { account: 'accounts_receivable', amount: 100n, clientId: client },
            { account: 'processor_clearing', amount: -100n },
          ],
        });
        await db.query(
          `INSERT INTO refunds(tenant_id,payment_id,allocation_id,principal_minor,state,idempotency_key,entry_id)
        SELECT $1,$2,a.id,100,'settled',$3,$4 FROM payment_allocations a WHERE a.tenant_id=$1 AND a.payment_id=$2`,
          [tenant, paymentId, key, entry],
        );
      });
      for (let n = 0; await drainAccounting(worker, tenant); n++) assert.ok(n < 12);
      const view = await dashboard();
      assert.deepEqual(
        view.queue.map((j) => [j.kind, j.state]).sort(),
        ['customer', 'item', 'invoice', 'payment', 'refund'].map((k) => [k, 'sent']).sort(),
      );
      assert.equal(view.connections[0].environment, 'sandbox');
      assert.deepEqual(refs(invoiceLines[0]), [
        ['remote-item', country === 'US' ? 'TAX' : '3'],
        ['10', country === 'US' ? 'NON' : '5'],
      ]);
      const saved = (
        await fixture.query(
          `SELECT synced_snapshot->'invoiceEvidence' evidence FROM accounting_mappings
      WHERE tenant_id=$1 AND connection_id=$2 AND entity_type='invoice' AND local_id=$3`,
          [tenant, connectionId, posted.id],
        )
      ).rows[0].evidence;
      assert.equal(saved.remoteTaxMinor, plan === 'Solo' ? '826' : '825');
      assert.equal(saved.remoteTotalMinor, plan === 'Solo' ? '11026' : '11025');
      assert.equal(saved.taxDiscrepancyMinor, plan === 'Solo' ? '1' : '0');
      assert.deepEqual(
        view.taxWarnings.map((w) => [w.invoiceId, w.localTaxMinor, w.remoteTaxMinor, w.taxDiscrepancyMinor]),
        plan === 'Solo' ? [[posted.id, '825', '826', '1']] : [],
      );
      await expire();
      assert.equal((await commands.pullAccountingChanges(null, { connectionId }, ctx)).skipped, true);
      assert.equal(refreshes.length, 2);
      await commands.importQuickBooksDirectory(null, { connectionId }, ctx);
      await commands.configureAccounting(null, { input: { connectionId, syncDirection: 'two_way' } }, ctx);
      await expire();
      assert.deepEqual(await commands.pullAccountingChanges(null, { connectionId }, ctx), {
        skipped: false,
        applied: 0,
        conflicts: 0,
      });
      const pulled = await fixture.query(
        `SELECT external_version FROM accounting_mappings
        WHERE tenant_id=$1 AND connection_id=$2 AND entity_type='invoice' AND local_id=$3`,
        [tenant, connectionId, posted.id],
      );
      assert.equal(pulled.rows[0].external_version, '2');
      assert.deepEqual((await dashboard()).taxWarnings, view.taxWarnings);
      await fixture.query(
        'UPDATE accounting_connections SET last_pull_at=NULL WHERE tenant_id=$1 AND id=$2',
        [tenant, connectionId],
      );
      await expire();
      assert.equal(await drainAccountingPull(worker, tenant), true);
      await commands.configureAccounting(null, { input: { connectionId, payrollEnabled: true } }, ctx);
      await fixture.query(
        `INSERT INTO accounting_mappings(tenant_id,connection_id,entity_type,local_id,external_id,verified_employee_name)
      VALUES($1,$2,'employee',$3,'remote-employee','Owner')`,
        [tenant, connectionId, member],
      );
      await fixture.query(
        `WITH category AS (INSERT INTO time_categories(tenant_id,code,label,is_payable)
      VALUES($1,'general','General',true) RETURNING id)
      INSERT INTO time_entries(tenant_id,member_id,category_id,label_snapshot,is_payable,source,started_at,ended_at,
        frozen_hourly_minor,currency,approved_by,approved_at)
      SELECT $1,$2,id,'General',true,'manual','2026-11-02 08:00Z','2026-11-02 09:00Z',2000,$3,$2,now() FROM category`,
        [tenant, member, currency],
      );
      await withStaffContext(ctx, true, async (db, policy) => {
        const staff = { actor: ctx.actor, policy };
        const { id: periodId } = await createPeriod(db, staff, {
          commandId: randomUUID(),
          start: '2026-11-02',
          cadence: 'weekly',
        });
        await preparePeriod(db, staff, { commandId: randomUUID(), periodId });
        assert.equal(
          (await exportQboPayroll(db, staff, { commandId: randomUUID(), periodId, connectionId })).queued,
          1,
        );
      });
      await expire();
      assert.equal(await drainPayrollWithCredentials(worker, tenant), true);
      assert.deepEqual(
        (await fixture.query('SELECT external_id FROM payroll_exports WHERE tenant_id=$1', [tenant])).rows,
        [{ external_id: 'remote-payroll' }],
      );
      assert.deepEqual(refreshes, [
        'refresh-0',
        'refresh-1',
        'refresh-2',
        'refresh-3',
        'refresh-4',
        'refresh-5',
      ]);
      assert.deepEqual(
        probes,
        ['authorization_code', ...refreshes.map(() => 'refresh_token')].map((grant) => ({
          grant,
          checkedOut: 0,
          transactions: 0,
          locks: true,
        })),
      );
      if (plan === 'Solo') {
        const cases = [
          { name: 'empty tax detail', totals: { TxnTaxDetail: {}, TotalAmt: 110.25 }, tax: null, total: '11025' },
          { name: 'null tax', totals: { TxnTaxDetail: { TotalTax: null }, TotalAmt: 110.25 }, tax: null, total: '11025' },
          { name: 'missing invoice total', totals: { TxnTaxDetail: { TotalTax: 8.25 } }, tax: '825', total: null },
          { name: 'fractional USD cent', totals: { TxnTaxDetail: { TotalTax: 8.255 }, TotalAmt: 110.25 }, tax: null, total: '11025' },
          { name: 'nonnumeric tax', totals: { TxnTaxDetail: { TotalTax: 'unknown' }, TotalAmt: '110.25' }, tax: null, total: '11025' },
          { name: 'missing tax and invoice total', totals: { TxnTaxDetail: undefined }, tax: null, total: null },
          { name: 'exact tax discrepancy with unreadable total', totals: { TxnTaxDetail: { TotalTax: '8.26' }, TotalAmt: 'unknown' }, tax: '826', total: null },
        ];
        for (const scenario of cases) {
          await t.test('maps on first delivery with ' + scenario.name, async () => {
            invoiceTotals = scenario.totals;
            const previousWrites = invoiceLines.length;
            const issued = await issueInvoice();
            assert.equal(await drainAccounting(worker, tenant), true);
            assert.equal(await drainAccounting(worker, tenant), false);
            assert.equal(invoiceLines.length, previousWrites + 1);
            const externalId = 'remote-' + issued.number;
            const mapped = await fixture.query(
              `SELECT external_id, synced_snapshot#>>'{invoiceEvidence,taxVerification}' AS verification
               FROM accounting_mappings WHERE tenant_id=$1 AND connection_id=$2 AND entity_type='invoice' AND local_id=$3`,
              [tenant, connectionId, issued.id],
            );
            assert.deepEqual(mapped.rows, [{ external_id: externalId, verification: 'unverified' }]);
            const review = await dashboard();
            assert.deepEqual(
              review.queue.filter(j => j.localId === issued.id).map(j => [j.state, j.attempts, j.externalId, j.code]),
              [['sent', 1, externalId, null]],
            );
            assert.deepEqual(
              review.taxWarnings.filter(w => w.invoiceId === issued.id).map(w => [
                w.externalId, w.taxVerification, w.localTaxMinor, w.remoteTaxMinor, w.remoteTotalMinor, w.taxDiscrepancyMinor,
              ]),
              [[externalId, 'unverified', '825', scenario.tax, scenario.total,
                scenario.tax === null ? null : String(BigInt(scenario.tax) - 825n)]],
            );
          });
        }
        const before = await dashboard();
        // A payment-only update preserves the review warning on the last acknowledged invoice.
        assert.deepEqual(await commands.pullAccountingChanges(null, { connectionId }, ctx), {
          skipped: false, applied: 0, conflicts: 0,
        });
        const updated = await fixture.query(
          `SELECT external_version FROM accounting_mappings
           WHERE tenant_id=$1 AND connection_id=$2 AND entity_type='invoice' AND external_id=$3`,
          [tenant, connectionId, acknowledgedInvoice!.Id],
        );
        assert.deepEqual(updated.rows, [{ external_version: '2' }]);
        assert.deepEqual((await dashboard()).taxWarnings, before.taxWarnings);
        process.env.FSM_QBO_ENVIRONMENT = 'sandbx';
        const degraded = await dashboard();
        assert.equal(degraded.connections[0].environment, null);
        assert.match(degraded.connections[0].environmentError, /FSM_QBO_ENVIRONMENT must be sandbox or production/);
        assert.deepEqual(degraded.queue, before.queue);
        assert.deepEqual(degraded.taxWarnings, before.taxWarnings);
        await assert.rejects(commands.connectQuickBooks(null, { mode: 'production' }, ctx), /FSM_QBO_ENVIRONMENT/);
        await assert.rejects(commands.pullAccountingChanges(null, { connectionId }, ctx), /FSM_QBO_ENVIRONMENT/);
        assert.equal(await commands.disconnectAccounting(null, { connectionId }, ctx), true);
        assert.deepEqual((await dashboard()).connections, []);
      }
    },
  );
}
