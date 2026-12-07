import { verifyAssignedArrival } from './fixtures/assigned-arrival.ts';
import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { runPartnerWork } from '../../packages/domains/src/partner-work.ts';
import { seedFieldDay } from '../../apps/mobile/tests/seed-field-day.ts';

test('Wave 2 stock, payroll commissions and token-scoped arrival', async (suite) => {
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    db = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const api = await buildServer({ appPool: db, identityPool: identity });
  suite.after(async () => {
    await api.close();
    await Promise.all([fixture.end(), db.end(), identity.end()]);
  });
  const tenant = uuid(),
    item = uuid(),
    password = 'Field test ' + uuid();
  await fixture.query(
    "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Warehouse Services','US','USD','UTC')",
    [tenant],
  );
  await fixture.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now(),NULL,'[)'),49900)",
    [tenant],
  );
  async function member(role: string) {
    const id = uuid(),
      email = id + '@example.test';
    await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      id,
      email,
      await hashPassword(password),
    ]);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$2,$3,$4,'active')",
      [tenant, id, role === 'owner' ? 'Office' : 'Alex', role],
    );
    const response = await api.inject({
      method: 'POST',
      url: '/v1/session/login',
      payload: { tenantId: tenant, email, password },
    });
    assert.equal(response.statusCode, 200, response.body);
    return { id, token: response.json().accessToken as string };
  }
  const owner = await member('owner'),
    tech = await member('field_crew'),
    seed = await seedFieldDay(fixture, tenant);
  const query = (sql: string, args: unknown[] = []) => fixture.query(sql, [tenant, ...args]);
  await query(
    'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
    [seed.today.item, tech.id],
  );
  await query(
    "INSERT INTO catalog_items(tenant_id,id,name,kind,currency,unit_cost_minor,unit_price_minor) VALUES($1,$2,'Valve','material','USD',100,500)",
    [item],
  );
  async function graph(
    q: string,
    variables: Record<string, unknown> = {},
    token = owner.token,
    expectedError?: string,
  ) {
    const r = await api.inject({
      method: 'POST',
      url: GRAPHQL_PATH,
      headers: { authorization: 'Bearer ' + token },
      payload: { query: q, variables },
    });
    assert.equal(r.statusCode, 200, r.body);
    const out = r.json();
    if (expectedError) assert.equal(out.errors?.[0]?.extensions?.code, expectedError, r.body);
    else assert(!out.errors, r.body);
    return out.data;
  }
  async function call(
    name: string,
    type: string,
    input: object,
    fields = 'id',
    token = owner.token,
    expectedError?: string,
  ) {
    return (
      await graph(
        'mutation($i:' + type + '!){' + name + '(input:$i)' + (fields ? ' {' + fields + '}' : '') + '}',
        { i: input },
        token,
        expectedError,
      )
    )?.[name];
  }
  const cmd = (
    name: string,
    type: string,
    input: object,
    fields = 'id',
    token = owner.token,
    error?: string,
  ) => call(name, type, { commandId: uuid(), ...input }, fields, token, error);
  await suite.test(
    'direct partial receipts, atomic transfer, allocation, alert lifecycle and assigned truck access',
    async () => {
      const warehouse = (
        await cmd('saveInventoryLocation', 'InventoryLocationInput', { kind: 'warehouse', name: 'Main' })
      ).id;
      const truck = (
        await cmd('saveInventoryLocation', 'InventoryLocationInput', {
          kind: 'truck',
          name: 'Truck A',
          memberId: tech.id,
        })
      ).id;
      const vendor = (await cmd('saveVendor', 'InventoryVendorInput', { name: 'Parts supplier' })).id;
      async function order(destinationLocationId: string, quantity: string) {
        const po = (
          await cmd('createInternalPurchaseOrder', 'InternalOrderInput', {
            destinationLocationId,
            vendorId: vendor,
            lines: [{ catalogItemId: item, quantity, unitCostMinor: '100' }],
          })
        ).id;
        await cmd('sendInternalPurchaseOrder', 'InternalOrderAction', { orderId: po });
        const orders = (await graph('{listInternalPurchaseOrders{id lines{id}}}')).listInternalPurchaseOrders;
        return { po, line: orders.find((o: { id: string }) => o.id === po).lines[0].id };
      }
      const receive = (o: { po: string; line: string }, quantity: string, commandId = uuid()) =>
        cmd(
          'receiveInternalPurchaseOrder',
          'InternalReceiptInput',
          { orderId: o.po, lines: [{ lineId: o.line, quantity }], commandId },
          'status',
        );
      const po = await order(warehouse, '10'),
        key = uuid();
      assert.equal((await receive(po, '4', key)).status, 'partially_received');
      await receive(po, '4', key);
      assert.equal((await receive(po, '6')).status, 'received');
      const move = {
        locationId: warehouse,
        destinationLocationId: truck,
        catalogItemId: item,
        quantity: '7',
      };
      await cmd('transferStock', 'StockTransferInput', move);
      await cmd('transferStock', 'StockTransferInput', move, 'id', owner.token, 'CONFLICT');
      const pair = { locationId: truck, catalogItemId: item },
        material = { ...pair, jobId: seed.job, visitId: seed.today.id, quantity: '5' };
      await cmd('configureStockLevel', 'InventoryLevelInput', {
        ...pair,
        reorderPoint: '2',
        reorderQuantity: '7',
      });
      await cmd('allocateJobMaterial', 'JobMaterialInput', material, 'id', tech.token);
      await cmd('deductJobMaterial', 'JobMaterialInput', { ...material, billToJob: false }, 'id', tech.token);
      const stock = await graph(
        '{listStockLevels{locationId quantityOnHand quantityAllocated} listInventoryAlerts{id status}}',
        {},
        tech.token,
      );
      assert.deepEqual(stock.listStockLevels, [
        { locationId: truck, quantityOnHand: '2', quantityAllocated: '0' },
      ]);
      assert.equal(stock.listInventoryAlerts[0].status, 'open');
      await cmd('acknowledgeInventoryAlert', 'InventoryRecordAction', {
        id: stock.listInventoryAlerts[0].id,
      });
      assert.equal(
        (await query("SELECT FROM outbox_events WHERE tenant_id=$1 AND topic='inventory.low_stock'"))
          .rowCount,
        1,
      );
      await receive(await order(truck, '3'), '3');
      assert.equal((await graph('{listInventoryAlerts{status}}')).listInventoryAlerts[0].status, 'resolved');
      const history = await query(
        'SELECT kind,count(*)::int n FROM inventory_movements WHERE tenant_id=$1 GROUP BY kind',
      );
      assert.equal(history.rows.find((x) => x.kind === 'receive').n, 3);
      assert.equal(history.rows.find((x) => x.kind === 'transfer_out').n, 1);
      await cmd(
        'configureStockLevel',
        'InventoryLevelInput',
        { ...pair, locationId: warehouse, reorderPoint: '2', reorderQuantity: '2' },
        'id',
        tech.token,
        'FORBIDDEN',
      );
      await graph(
        'query($f:InventoryFilter){listStockLevels(input:$f){id}}',
        { f: { locationId: warehouse } },
        tech.token,
        'FORBIDDEN',
      );
    },
  );
  await suite.test(
    'arrival notice reveals only assigned profile, vehicle, destination and appointment window',
    async () => {
      await verifyAssignedArrival({fixture,api,call,tenant,client:seed.client,tech:tech.id,name:'Alex',
        visitId:seed.today.id,jobId:seed.job,itemId:seed.today.item,longitude:-73.211});
    },
  );
  await suite.test(
    'five rule modes, frozen costs, payroll lock and private technician earnings',
    async () => {
      const day = (
        await query('SELECT (now() AT TIME ZONE timezone)::date::text local FROM tenants WHERE id=$1')
      ).rows[0].local;
      await query(
        "INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor,catalog_item_id) VALUES($1,$2,0,'Valve',2,5000,1000,$3)",
        [seed.job, item],
      );
      const category = (
        await query(
          "INSERT INTO time_categories(tenant_id,code,label,is_payable) VALUES($1,'visit','Visit',true) ON CONFLICT(tenant_id,code) DO UPDATE SET label='Visit' RETURNING id",
        )
      ).rows[0].id;
      await query(
        "INSERT INTO labor_rates(tenant_id,member_id,effective_at,hourly_minor,currency) VALUES($1,$2,now()-interval '3 hours',2000,'USD')",
        [tech.id],
      );
      await query(
        `INSERT INTO time_entries(tenant_id,member_id,job_id,category_id,label_snapshot,is_payable,source,started_at,ended_at,frozen_hourly_minor,currency,approved_at,approved_by)
 VALUES($1,$2,$3,$4,'Visit',true,'manual',now()-interval '2 hours',now()-interval '1 hour',2000,'USD',now(),$5)`,
        [tech.id, seed.job, category, owner.id],
      );
      await query(
        "INSERT INTO labor_rates(tenant_id,member_id,effective_at,hourly_minor,currency) VALUES($1,$2,now(),9000,'USD')",
        [tech.id],
      );
      const terms = [
        { mode: 'flat', flatAmountMinor: '250' },
        { mode: 'percent_revenue', rateBps: 1000 },
        { mode: 'percent_gross_profit', rateBps: 1000 },
        {
          mode: 'tiered',
          tiers: [
            { minAmountMinor: '0', maxAmountMinor: '5000', rateBps: 500 },
            { minAmountMinor: '5000', rateBps: 1500 },
          ],
        },
        { mode: 'spiff', flatAmountMinor: '75', appliesToCatalogItemId: item },
      ];
      for (const rule of terms)
        await cmd('saveCommissionRule', 'CommissionRuleInput', {
          ...rule,
          name: rule.mode,
          appliesToMemberId: tech.id,
        });
      await query("UPDATE jobs SET status='closed' WHERE tenant_id=$1 AND id=$2", [seed.job]);
      assert.equal(
        (await cmd('calculateJobCommissions', 'JobCommissionInput', { jobId: seed.job }, 'created')).created,
        0,
      );
      const entries = (
        await graph('{listCommissionEntries{id ruleName commissionAmountMinor calculationDetail}}')
      ).listCommissionEntries as {
        id: string;
        ruleName: string;
        commissionAmountMinor: string;
        calculationDetail: { laborMinor: string };
      }[];
      assert.deepEqual(Object.fromEntries(entries.map((e) => [e.ruleName, e.commissionAmountMinor])), {
        flat: '250',
        percent_revenue: '1000',
        percent_gross_profit: '600',
        tiered: '1000',
        spiff: '150',
      });
      assert.equal(
        entries.find((e) => e.ruleName === 'percent_gross_profit')!.calculationDetail.laborMinor,
        '2000',
      );
      await graph(
        'query($f:CommissionFilter){listCommissionEntries(input:$f){id}}',
        { f: { memberId: owner.id } },
        tech.token,
        'FORBIDDEN',
      );
      const own = (
        await graph('{listCommissionEntries{memberId calculationDetail basisAmountMinor}}', {}, tech.token)
      ).listCommissionEntries;
      assert.equal(own.length, 5);
      assert(
        own.every(
          (e: { memberId: string; calculationDetail: unknown; basisAmountMinor: unknown }) =>
            e.memberId === tech.id && e.calculationDetail === null && e.basisAmountMinor === null,
        ),
      );
      await cmd(
        'saveCommissionRule',
        'CommissionRuleInput',
        { mode: 'flat', name: 'Unauthorized', flatAmountMinor: '100' },
        'id',
        tech.token,
        'FORBIDDEN',
      );
      // An invoice covering part of the job earns once when the final allocation settles.
      await query('UPDATE jobs SET salesperson_id=$2 WHERE tenant_id=$1 AND id=$3', [owner.id, seed.job]);
      for (const [name, split] of [
        ['Shared invoice', 'equal'],
        ['Per technician', 'assigned_only'],
        ['Sale', 'salesperson'],
      ]) {
        await cmd('saveCommissionRule', 'CommissionRuleInput', {
          name,
          mode: 'spiff',
          appliesToCatalogItemId: item,
          triggerEvent: 'invoice_paid',
          flatAmountMinor: '75',
          splitMode: split,
        });
      }
      const issued = await cmd(
        'issueFinancialInvoice',
        'FinancialIssue',
        {
          jobId: seed.job,
          clientId: seed.client,
          issuedOn: day,
          dueOn: day,
          currency: 'USD',
          lines: [
            {
              catalogItemId: item,
              description: 'Valve',
              quantity: '1',
              unitPriceMinor: '5000',
              unitCostMinor: '1000',
              taxable: false,
            },
          ],
        },
        '',
      );
      const pay = () =>
        cmd(
          'recordFinancialPayment',
          'FinancialRecordPayment',
          { invoiceId: issued.id, amountMinor: '2500', receivedOn: day, method: 'cash' },
          '',
        );
      await pay();
      assert.equal(
        (await query('SELECT FROM commission_entries WHERE tenant_id=$1 AND invoice_id=$2', [issued.id]))
          .rowCount,
        0,
      );
      await pay();
      assert.equal(
        (
          await cmd(
            'calculateInvoiceCommissions',
            'InvoiceCommissionInput',
            { invoiceId: issued.id },
            'created',
          )
        ).created,
        0,
      );
      const payouts = (
        await query(
          `SELECT e.id,e.member_id,e.payment_id,r.name,e.commission_amount_minor::int amount FROM commission_entries e JOIN commission_rules r
 ON(r.tenant_id,r.id)=(e.tenant_id,e.rule_id) WHERE e.tenant_id=$1 AND e.invoice_id=$2 ORDER BY e.commission_amount_minor`,
          [issued.id],
        )
      ).rows;
      assert.deepEqual(
        payouts.filter((r) => r.name === 'Shared invoice').map((r) => r.amount),
        [37, 38],
      );
      assert.deepEqual(
        payouts.filter((r) => r.name === 'Per technician').map((r) => r.amount),
        [75, 75],
      );
      assert.deepEqual(
        payouts.filter((r) => r.name === 'Sale').map((r) => r.member_id),
        [owner.id],
      );
      assert(payouts.every((r) => r.payment_id));
      for (const r of payouts) {
        await cmd('approveCommissionEntry', 'CommissionAction', { id: r.id });
        await cmd('voidCommissionEntry', 'CommissionAction', { id: r.id });
      }
      assert.equal(
        (await query("SELECT FROM payroll_extras WHERE tenant_id=$1 AND kind='commission'")).rowCount,
        0,
      );
      for (const e of entries) await cmd('approveCommissionEntry', 'CommissionAction', { id: e.id });
      const p = await cmd(
        'createWorkPayPeriod',
        'WorkPeriodInput',
        { start: day, end: day, cadence: 'custom' },
        'id',
      );
      const prepared = await cmd('prepareWorkPayPeriod', 'WorkPeriodAction', { periodId: p.id }, '');
      assert.equal(
        prepared.extras.find((e: { kind: string }) => e.kind === 'commission').amountMinor,
        '3000',
      );
      const connection = uuid();
      await query(
        "INSERT INTO accounting_connections(tenant_id,id,provider,account_ref,credential_ref,country,profile,sync_on,payroll_enabled) VALUES($1,$2,'qbo',$3,'simulator:qbo-payroll','US','current','creation',true)",
        [connection, tenant],
      );
      await query(
        "INSERT INTO accounting_mappings(tenant_id,connection_id,entity_type,local_id,external_id,verified_employee_name) VALUES($1,$2,'employee',$3,'001','Alex')",
        [connection, tech.id],
      );
      const qbo = await cmd(
        'exportWorkPayrollToQbo',
        'WorkQboExport',
        { connectionId: connection, periodId: p.id },
        '',
      );
      assert.equal(qbo.commissions.length, 5);
      assert.equal(
        qbo.commissions.reduce(
          (sum: number, row: { amountMinor: string }) => sum + Number(row.amountMinor),
          0,
        ),
        3000,
      );
      const consent = await call(
        'beginProviderConsent',
        'ProviderConsentInput',
        { provider: 'gusto', mode: 'simulator' },
        '',
      );
      const gusto = await call(
        'completeProviderConsent',
        'ProviderInstallInput',
        { provider: 'gusto', state: consent.state },
        '',
      );
      await call(
        'linkProviderMember',
        'ProviderMemberInput',
        { provider: 'gusto', memberId: tech.id, externalKey: uuid(), externalJob: uuid() },
        '',
      );
      const payrollId = uuid();
      await cmd(
        'queueProviderWork',
        'ProviderWorkInput',
        { provider: 'gusto', operation: 'payroll.sync', inputs: { periodId: p.id, payrollId } },
        '',
      );
      const worker = new Pool({
        connectionString: process.env.FSM_TEST_DATABASE_URL,
        options: '-c role=fsm_worker_runtime',
      });
      try {
        assert.equal(await runPartnerWork(worker, tenant), true);
      } finally {
        await worker.end();
      }
      const exported = (
        await query(
          'SELECT content FROM provider_sim_objects WHERE tenant_id=$1 AND connection_id=$2 AND remote_key=$3',
          [gusto.id, 'payroll/' + payrollId],
        )
      ).rows[0];
      assert.equal(exported.content.input.employees[0].commissions, '30.00');
      await cmd('confirmWorkPayrollPaid', 'WorkPayConfirmation', { periodId: p.id, confirm: true }, '');
      assert.equal(
        (
          await query(
            "SELECT FROM commission_entries WHERE tenant_id=$1 AND status='paid' AND pay_period_id=$2 AND paid_at IS NOT NULL",
            [p.id],
          )
        ).rowCount,
        5,
      );
      await assert.rejects(
        query('UPDATE commission_entries SET commission_amount_minor=1 WHERE tenant_id=$1'),
        /confirmed/i,
      );
      await assert.rejects(query('DELETE FROM commission_entries WHERE tenant_id=$1'), /confirmed/i);
    },
  );
});
