import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';

test('commercial projects, call QA and replenishment through the staff API', async (suite) => {
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  const appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
  const identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const api = await buildServer({ appPool, identityPool });
  suite.after(async () => {
    await api.close();
    await Promise.all([fixture.end(), appPool.end(), identityPool.end()]);
  });
  const tenant = uuid(),
    client = uuid(),
    site = uuid(),
    job = uuid(),
    secondJob = uuid();
  const query = (sql: string, args: unknown[] = []) => fixture.query(sql, [tenant, ...args]);
  await query(
    "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Commercial Services','US','USD','UTC')",
  );
  await query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now(),null,'[)'),49900)",
  );
  const password = 'Test ' + uuid(),
    hash = await hashPassword(password);
  async function member(role: string) {
    const id = uuid(),
      email = id + '@example.test';
    await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [id, email, hash]);
    await query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$2,$3,$3,'active')",
      [id, role],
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
    second = await member('crew_lead');
  await query(
    "INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,'Contract customer','person')",
    [client],
  );
  await query(
    "INSERT INTO properties(tenant_id,id,client_id,address_line,city,region,country_code) VALUES($1,$2,$3,'10 Main','Denver','CO','US')",
    [site, client],
  );
  for (const [n, j] of [job, secondJob].entries()) {
    await query(
      "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency) VALUES($1,$2,$3,$4,$5,'one_off','Construction','active','USD')",
      [j, client, site, n + 1],
    );
  }
  async function graph(q: string, variables: object = {}, token = owner.token, error?: string) {
    const r = await api.inject({
      method: 'POST',
      url: GRAPHQL_PATH,
      headers: { authorization: 'Bearer ' + token },
      payload: { query: q, variables },
    });
    assert.equal(r.statusCode, 200, r.body);
    const body = r.json();
    if (error) assert.equal(body.errors?.[0]?.extensions?.code, error, r.body);
    else assert(!body.errors, r.body);
    return body.data;
  }
  async function mutation(
    op: string,
    type: string,
    input: object,
    fields = 'id',
    token = owner.token,
    error?: string,
  ) {
    return (await graph(`mutation($i:${type}!){${op}(input:$i){${fields}}}`, { i: input }, token, error))?.[
      op
    ];
  }
  const cmd = (op: string, type: string, input: object, fields = 'id', token = owner.token, error?: string) =>
    mutation(op, type, { commandId: uuid(), ...input }, fields, token, error);

  await suite.test('draws, partial releases and signed waivers reconcile to the project ledger', async () => {
    const p = await cmd('createCommercialProject', 'CommercialProjectInput', {
      projectNumber: 'AIA-12',
      clientId: client,
      propertyId: site,
      name: 'Hospital expansion',
      currency: 'USD',
      contractValueMinor: '100000',
      retainageBps: 1000,
    });
    for (const [n, j] of [job, secondJob].entries())
      await cmd('linkProjectJob', 'CommercialPhaseInput', {
        projectId: p.id,
        jobId: j,
        phaseName: ['Foundation', 'Roof'][n],
        phasePosition: n + 1,
        budgetMinor: '5000',
      });
    const change = await mutation('createJobChangeOrder', 'CreateJobChangeOrderInput', {
      requestId: uuid(),
      jobId: secondJob,
      title: 'Extra roof area',
      scopeSummary: 'Additional roofing',
      lines: [
        {
          action: 'add',
          description: 'Roofing',
          quantity: '1',
          unitPriceMinor: '20000',
          unitCostMinor: '2000',
          taxCode: 'exempt',
        },
      ],
    });
    const response = { jobId: secondJob, changeOrderId: change.id };
    await mutation('sendJobChangeOrder', 'ChangeOrderActionInput', { ...response, requestId: uuid() });
    await mutation('approveJobChangeOrder', 'ChangeOrderActionInput', {
      ...response,
      requestId: uuid(),
      name: 'Customer',
      consent: true,
    });
    const cat = (
      await query(
        "INSERT INTO time_categories(tenant_id,code,label,is_payable) VALUES($1,'visit','Visit',true) ON CONFLICT(tenant_id,code) DO UPDATE SET label='Visit' RETURNING id",
      )
    ).rows[0].id;
    await query(
      `INSERT INTO time_entries(tenant_id,member_id,job_id,category_id,label_snapshot,is_payable,source,started_at,ended_at,frozen_hourly_minor,currency)
      VALUES($1,$2,$3,$4,'Visit',true,'manual',now()-interval '2 hours',now()-interval '1 hour',2000,'USD')`,
      [tech.id, job, cat],
    );
    const day = new Date().toISOString().slice(0, 10);
    const { saveExpenseCategory } = await graph(
      'mutation($i:WorkExpenseCategory!){saveExpenseCategory(input:$i)}',
      { i: { commandId: uuid(), code: 'INSPECT', name: 'Inspection fees' } },
    );
    await graph('mutation($i:WorkExpenseInput!){recordJobExpense(input:$i)}', {
      i: {
        commandId: uuid(),
        categoryId: saveExpenseCategory.id,
        workerId: owner.id,
        jobId: job,
        title: 'Inspection fee',
        amountMinor: '1000',
        expenseOn: day,
        reimbursable: false,
      },
    });
    const billing = { projectId: p.id, issuedOn: day, dueOn: day };
    const drawInput = { ...billing, amountMinor: '20000', commandId: uuid() };
    const draw = await cmd(
      'issueProjectProgressInvoice',
      'ProjectProgressInput',
      drawInput,
      'id retainageEntryId totalMinor',
    );
    assert.equal(draw.totalMinor, '18000');
    assert.deepEqual(
      await cmd(
        'issueProjectProgressInvoice',
        'ProjectProgressInput',
        drawInput,
        'id retainageEntryId totalMinor',
      ),
      draw,
    );
    const balances = async (invoiceId: string) =>
      (
        await query(
          `SELECT a.control_role,sum(l.debit_minor-l.credit_minor)::text net FROM journal_entries j
      JOIN journal_lines l ON (l.tenant_id,l.entry_id)=(j.tenant_id,j.id) JOIN chart_accounts a ON (a.tenant_id,a.id)=(l.tenant_id,l.account_id)
      WHERE j.tenant_id=$1 AND j.document_key='invoice/'||$2 AND j.posted GROUP BY a.control_role ORDER BY a.control_role`,
          [invoiceId],
        )
      ).rows;
    assert.deepEqual(await balances(draw.id), [
      { control_role: 'accounts_receivable', net: '18000' },
      { control_role: 'retainage_receivable', net: '2000' },
      { control_role: 'sales_revenue', net: '-20000' },
    ]);
    assert.equal(
      (await query('SELECT invoice_unallocated($1,$2)::text due', [draw.id])).rows[0].due,
      '18000',
    );
    const wip = async () =>
      (
        await graph(
          'query($i:CommercialProjectKey!){projectWipReport(input:$i){revisedContractMinor estimatedCostMinor actualCostMinor percentCompleteBps earnedRevenueMinor billedToDateMinor underbillingMinor overbillingMinor retainageHeldMinor}}',
          { i: { projectId: p.id } },
        )
      ).projectWipReport;
    assert.deepEqual(await wip(), {
      revisedContractMinor: '120000',
      estimatedCostMinor: '10000',
      actualCostMinor: '5000',
      percentCompleteBps: 5000,
      earnedRevenueMinor: '60000',
      billedToDateMinor: '20000',
      underbillingMinor: '40000',
      overbillingMinor: '0',
      retainageHeldMinor: '2000',
    });
    const waiver = await cmd('createProjectLienWaiver', 'ProjectWaiverInput', {
      projectId: p.id,
      invoiceId: draw.id,
      waiverKind: 'conditional_progress',
      throughDate: day,
      amountMinor: '18000',
    });
    const signature = { waiverId: waiver.id, signedByName: 'Jo Builder', signatureData: 'Jo Builder' };
    assert.equal(
      (await cmd('signProjectLienWaiver', 'ProjectWaiverSignature', signature, 'id status')).status,
      'signed',
    );
    await cmd('signProjectLienWaiver', 'ProjectWaiverSignature', signature, 'id', owner.token, 'CONFLICT');
    await assert.rejects(
      query("UPDATE project_lien_waivers SET signed_by_name='Changed' WHERE tenant_id=$1 AND id=$2", [
        waiver.id,
      ]),
      /append-only/,
    );
    const release = { ...billing, retainageEntryId: draw.retainageEntryId };
    const first = await cmd(
      'releaseProjectRetainage',
      'ProjectReleaseInput',
      { ...release, amountMinor: '700' },
      'id totalMinor',
    );
    assert.deepEqual(await balances(first.id), [
      { control_role: 'accounts_receivable', net: '700' },
      { control_role: 'retainage_receivable', net: '-700' },
    ]);
    assert.equal((await wip()).retainageHeldMinor, '1300');
    assert.equal(
      (
        await query('SELECT status FROM project_retainage_entries WHERE tenant_id=$1 AND id=$2', [
          draw.retainageEntryId,
        ])
      ).rows[0].status,
      'partially_released',
    );
    await cmd(
      'releaseProjectRetainage',
      'ProjectReleaseInput',
      { ...release, amountMinor: '1301' },
      'id',
      owner.token,
      'CONFLICT',
    );
    await cmd('releaseProjectRetainage', 'ProjectReleaseInput', { ...release, amountMinor: '1300' });
    await cmd(
      'releaseProjectRetainage',
      'ProjectReleaseInput',
      { ...release, amountMinor: '1' },
      'id',
      owner.token,
      'CONFLICT',
    );
    assert.deepEqual(
      (
        await query(
          'SELECT status,released_minor FROM project_retainage_entries WHERE tenant_id=$1 AND id=$2',
          [draw.retainageEntryId],
        )
      ).rows[0],
      { status: 'released', released_minor: '2000' },
    );
    assert.equal((await wip()).billedToDateMinor, '20000');
    assert.equal((await wip()).retainageHeldMinor, '0');
    await cmd('issueProjectProgressInvoice', 'ProjectProgressInput', { ...billing, amountMinor: '50000' });
    assert.equal((await wip()).overbillingMinor, '10000');
    const rounded = await cmd(
      'issueProjectProgressInvoice',
      'ProjectProgressInput',
      { ...billing, amountMinor: '5' },
      'id totalMinor',
    );
    assert.equal(rounded.totalMinor, '4');
    await cmd('updateCommercialProject', 'CommercialProjectUpdate', { projectId: p.id, retainageBps: 0 });
    const noHold = await cmd(
      'issueProjectProgressInvoice',
      'ProjectProgressInput',
      { ...billing, amountMinor: '100' },
      'id totalMinor retainageEntryId',
    );
    assert.equal(noHold.totalMinor, '100');
    assert.equal(noHold.retainageEntryId, null);
    assert.equal((await wip()).billedToDateMinor, '70105');
    await graph('{listCommercialProjects{id}}', {}, tech.token, 'FORBIDDEN');
  });

  await suite.test('CSR conversion and reasons use the call date and respect own scope', async () => {
    const phone = uuid();
    await query(
      `INSERT INTO phone_numbers(tenant_id,id,e164,provider,provider_number_id,country,registration_state,inbound_target,provisioned_for)
      VALUES($1,$2,$3,'simulator',$2::uuid::text,'US','verified','disabled','human')`,
      [phone, '+1' + String(parseInt(phone.slice(0, 8), 16)).padStart(10, '0')],
    );
    for (const [agent, disposition, score, started] of [
      [tech.id, 'booked', 90, '2026-05-10'],
      [tech.id, 'unbooked', 70, '2026-05-11'],
      [tech.id, 'follow_up', 80, '2026-05-12'],
      [second.id, 'spam', 30, '2026-05-10'],
      [tech.id, 'booked', 100, '2026-05-14'],
    ] as const) {
      const call = uuid();
      await query(
        `INSERT INTO voip_calls(tenant_id,id,phone_number_id,provider_call_sid,direction,from_e164,to_e164,state,answered_by_member_id,started_at)
        VALUES($1,$2,$3,$2::uuid::text,'inbound','+18005550002','+18005551001','completed',$4,$5)`,
        [call, phone, agent, started],
      );
      const input = {
        callId: call,
        disposition,
        score,
        criteriaScores: { greeting: score },
        coachingNotes: 'Review greeting',
        bookedJobId: disposition === 'booked' ? job : null,
        unbookedReason: disposition === 'unbooked' ? 'Price' : null,
      };
      await cmd('saveCallQaScorecard', 'CallQaInput', input);
      await cmd('saveCallQaScorecard', 'CallQaInput', input, 'id', tech.token, 'FORBIDDEN');
    }
    const range = { i: { fromDay: '2026-05-10', toDay: '2026-05-12' } };
    const q =
      'query($i:CallQaRange!){callQaLeaderboard(input:$i){agentMemberId booked unbooked followUp bookingRate averageScore unbookedReasons{reason count}} listCallQaScorecards(input:$i){agentMemberId score criteriaScores}}';
    const all = await graph(q, range);
    assert.equal(all.listCallQaScorecards.length, 4);
    const own = await graph(q, range, tech.token);
    assert.equal(own.listCallQaScorecards.length, 3);
    assert(own.listCallQaScorecards.every((r: { agentMemberId: string }) => r.agentMemberId === tech.id));
    assert.deepEqual(own.callQaLeaderboard, [
      {
        agentMemberId: tech.id,
        booked: 1,
        unbooked: 1,
        followUp: 1,
        bookingRate: 1 / 3,
        averageScore: 80,
        unbookedReasons: [{ reason: 'Price', count: 1 }],
      },
    ]);
    assert.equal(
      all.callQaLeaderboard.find((r: { agentMemberId: string }) => r.agentMemberId === second.id).bookingRate,
      null,
    );
  });

  await suite.test(
    'warehouse demand includes both pick tickets and creates a single draft PO on replay',
    async () => {
      const item = uuid();
      await query(
        "INSERT INTO catalog_items(tenant_id,id,name,kind,currency,unit_cost_minor,unit_price_minor) VALUES($1,$2,'Pump','material','USD',500,1000)",
        [item],
      );
      const warehouse = (
        await cmd('saveInventoryLocation', 'InventoryLocationInput', { name: 'Central', kind: 'warehouse' })
      ).id;
      const vendor = (await cmd('saveVendor', 'InventoryVendorInput', { name: 'Pump Supply' })).id;
      const trucks: string[] = [];
      for (const actor of [tech, second])
        trucks.push(
          (
            await cmd('saveInventoryLocation', 'InventoryLocationInput', {
              name: actor.id,
              kind: 'truck',
              memberId: actor.id,
            })
          ).id,
        );
      for (const locationId of [warehouse, ...trucks])
        await cmd('configureStockLevel', 'InventoryLevelInput', {
          locationId,
          catalogItemId: item,
          initialQuantity: locationId === warehouse ? '15' : '1',
          reorderPoint: '5',
          reorderQuantity: locationId === warehouse ? '12' : '6',
        });
      const run = await cmd('generateReplenishmentRun', 'GenerateReplenishmentInput', {
        warehouseLocationId: warehouse,
        defaultVendorId: vendor,
      });
      const read = async () =>
        (
          await graph(
            '{listReplenishmentRuns{id status lines{actionKind suggestedQuantity purchaseOrderId}}}',
          )
        ).listReplenishmentRuns[0];
      assert.deepEqual(
        (await read()).lines.map((l: { actionKind: string; suggestedQuantity: string }) => [
          l.actionKind,
          l.suggestedQuantity,
        ]),
        [
          ['vendor_po', '12'],
          ['warehouse_transfer', '6'],
          ['warehouse_transfer', '6'],
        ],
      );
      await cmd(
        'fulfillReplenishmentRun',
        'ReplenishmentRunAction',
        { runId: run.id },
        'id',
        owner.token,
        'CONFLICT',
      );
      await cmd('approveReplenishmentRun', 'ApproveReplenishmentInput', { runId: run.id });
      await query('UPDATE vendors SET active=false WHERE tenant_id=$1 AND id=$2', [vendor]);
      await cmd(
        'fulfillReplenishmentRun',
        'ReplenishmentRunAction',
        { runId: run.id },
        'id',
        owner.token,
        'NOT_FOUND',
      );
      assert.equal((await read()).status, 'approved');
      assert.equal(
        (
          await query(
            "SELECT count(*)::int n FROM inventory_movements WHERE tenant_id=$1 AND kind='transfer_out'",
          )
        ).rows[0].n,
        0,
      );
      await query('UPDATE vendors SET active=true WHERE tenant_id=$1 AND id=$2', [vendor]);
      await cmd('fulfillReplenishmentRun', 'ReplenishmentRunAction', { runId: run.id });
      await cmd('fulfillReplenishmentRun', 'ReplenishmentRunAction', { runId: run.id });
      assert.equal((await read()).status, 'fulfilled');
      assert.deepEqual(
        (
          await query(
            'SELECT quantity_on_hand::text n FROM inventory_stock_levels WHERE tenant_id=$1 ORDER BY quantity_on_hand',
          )
        ).rows.map((r) => r.n),
        ['3', '7', '7'],
      );
      assert.equal(
        (
          await query(
            "SELECT count(*)::int n FROM inventory_alerts WHERE tenant_id=$1 AND location_id=ANY($2::uuid[]) AND status='resolved'",
            [trucks],
          )
        ).rows[0].n,
        2,
      );
      assert.deepEqual(
        (
          await query(
            `SELECT p.status,b.quantity::text qty,b.unit_cost_minor cost FROM purchase_orders p JOIN purchase_order_lines b
      ON (b.tenant_id,b.order_id)=(p.tenant_id,p.id) WHERE p.tenant_id=$1 AND vendor_id=$2 AND destination_location_id=$3`,
            [vendor, warehouse],
          )
        ).rows,
        [{ status: 'draft', qty: '12', cost: '500' }],
      );
      assert.equal(
        (
          await query(
            "SELECT count(*)::int n FROM inventory_movements WHERE tenant_id=$1 AND kind='transfer_out'",
          )
        ).rows[0].n,
        2,
      );
      await graph('{listReplenishmentRuns{id}}', {}, tech.token, 'FORBIDDEN');
    },
  );
});
