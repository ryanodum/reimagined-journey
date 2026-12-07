import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import type { PoolClient } from 'pg';
import { sendCustomerNotice } from '../../packages/domains/src/customer-plan-notices.ts';
import { recurringTransaction } from '../../packages/domains/src/recurring-transaction.ts';
import { SandboxQuoteMessenger } from '../../packages/connectors/src/quote-messenger.ts';
import { salesFixture } from './fixtures/sales-lifecycle.ts';
import { processMemberships } from '../../services/worker/src/memberships.ts';
import {
  bookRail,
  qboRequest,
  xeroRequest,
  type RemoteAccounts,
} from '../../packages/connectors/src/accounting.ts';
import { savedLineInvoiceState } from '../../packages/domains/src/financial-staff.ts';
import { voiceMode } from '../../packages/domains/src/voip.ts';
import translations from '../../apps/web/lib/es-enterprise.json' with { type: 'json' };

const source = (path: string) => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
const domain = (name: string) => source('packages/domains/src/' + name + '.ts');

test('combined remediation on a real workspace', async (suite) => {
  const { admin, worker, t, owner, client, property, contact, hub, rest, command, today } =
    await salesFixture(suite);
  const sql = (q: string, args: unknown[] = []) => admin.query(q, [t, ...args]);
  const job = randomUUID(),
    item = randomUUID();
  await sql(
    "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency) VALUES($1,$2,$3,$4,1,'one_off','Repair','active','USD')",
    [job, client, property],
  );
  const createPlan = async (code: string) =>
    (
      await command(
        'createMembershipOffer',
        'MembershipOfferInput',
        {
          requestId: randomUUID(),
          code,
          name: code,
          renewalPeriod: '1 month',
          currency: 'USD',
          feeMinor: '0',
        },
        'id',
      )
    ).id;
  const enroll = (offerId: string) =>
    command(
      'enrollClientMembership',
      'EnrollMembershipInput',
      {
        requestId: randomUUID(),
        clientId: client,
        offerId,
        startsOn: today,
      },
      'id',
    );

  await suite.test(
    'MF1 a failed membership delivery is terminal and does not roll back another notice',
    async () => {
      const bad = await enroll(await createPlan('first'));
      const good = await enroll(await createPlan('second'));
      const event = (
        await sql('SELECT event_id FROM membership_notice_queue WHERE tenant_id=$1 AND membership_id=$2', [
          bad.id,
        ])
      ).rows[0];
      // The unique delivery ID simulates a mailbox failure after another notice in the batch can succeed.
      await sql(
        "INSERT INTO fsm_hub_mail.local_mailbox(tenant_id,id,contact_id,recipient,subject,body_text) VALUES($1,$2,$3,'t@example.test','prior','prior')",
        [event.event_id, contact],
      );
      await processMemberships(worker, t);
      await processMemberships(worker, t);
      for (const [membership, status] of [
        [bad.id, 'failed'],
        [good.id, 'sent'],
      ]) {
        assert.deepEqual(
          (
            await sql('SELECT status FROM membership_notice_queue WHERE tenant_id=$1 AND membership_id=$2', [
              membership,
            ])
          ).rows,
          [{ status }],
        );
      }
      assert.equal(
        (
          await sql(
            "SELECT FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND subject='Membership enrollment confirmed'",
          )
        ).rowCount,
        1,
      );
    },
  );
  await suite.test(
    'MF1 SMS rejection returns a failure and an eligible second contact can receive email',
    async (ctx) => {
      const sms = ctx.mock.method(SandboxQuoteMessenger.prototype, 'send', async () => ({
        state: 'rejected',
        code: 'rejected',
      }));
      await sql(
        `UPDATE contacts SET communication_preferences='{"emailAllowed":false,"smsAllowed":true}' WHERE tenant_id=$1`,
      );
      await sql(
        "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'phone','+16175550131',true)",
        [contact],
      );
      const deliver = () =>
        recurringTransaction(admin, t, (db) =>
          sendCustomerNotice(db, t, client, randomUUID(), 'Reminder', 'Test reminder', 'general'),
        );
      assert.deepEqual(await deliver(), { delivered: false, reason: 'rejected' });
      assert.equal(sms.mock.callCount(), 1);
      await sql("UPDATE contacts SET communication_preferences='{}' WHERE tenant_id=$1 AND id<>$2", [
        contact,
      ]);
      assert.equal((await deliver()).delivered, true);
      assert.equal(sms.mock.callCount(), 1);
      await sql("UPDATE contacts SET communication_preferences='{}' WHERE tenant_id=$1");
    },
  );

  await suite.test('MF2 recurring authorized amount excludes inventory deductions', async () => {
    const predicate = domain('recurring-billing').match(
      /FROM job_lines l WHERE (.*?)\) END AS "lineAmountMinor"/,
    )![1];
    const result =
      await admin.query(`WITH job_lines(tenant_id,job_id,quantity,unit_price_minor,inventory_movement_id) AS
      (VALUES(1,2,1,1200,NULL::int),(1,2,2,900,3)), j(tenant_id,id) AS (VALUES(1,2))
      SELECT (SELECT coalesce(sum(round(l.quantity*l.unit_price_minor)),0) FROM job_lines l WHERE ${predicate})::int amount FROM j`);
    assert.equal(result.rows[0].amount, 1200);
  });
  await suite.test('MF3 a draft can be sent and approved after a truck stock charge', async () => {
    const order = await command(
      'createJobChangeOrder',
      'CreateJobChangeOrderInput',
      {
        requestId: randomUUID(),
        jobId: job,
        title: 'Scope change',
        scopeSummary: 'New labor',
        lines: [{ action: 'add', description: 'Labor', quantity: '1', unitPriceMinor: '1200' }],
      },
      'id',
    );
    await sql(
      "INSERT INTO catalog_items(tenant_id,id,name,kind,sku,currency,unit_price_minor,unit_cost_minor) VALUES($1,$2,'Bolt','material','B','USD',100,40)",
      [item],
    );
    const truck = await command(
      'saveInventoryLocation',
      'InventoryLocationInput',
      { commandId: randomUUID(), kind: 'truck', name: 'Truck' },
      'id',
    );
    await command(
      'configureStockLevel',
      'InventoryLevelInput',
      {
        commandId: randomUUID(),
        locationId: truck.id,
        catalogItemId: item,
        initialQuantity: '6',
        reorderPoint: '1',
        reorderQuantity: '1',
      },
      'id',
    );
    await command(
      'deductJobMaterial',
      'JobMaterialInput',
      {
        commandId: randomUUID(),
        locationId: truck.id,
        catalogItemId: item,
        quantity: '1',
        jobId: job,
        billToJob: true,
      },
      'id',
    );
    await sql(
      'UPDATE contacts SET communication_preferences=\'{"emailAllowed":false,"smsAllowed":false}\' WHERE tenant_id=$1',
    );
    const sent = await command(
      'sendJobChangeOrder',
      'ChangeOrderActionInput',
      { requestId: randomUUID(), jobId: job, changeOrderId: order.id },
      'status notificationSent deliveryStatus warning',
    );
    assert.deepEqual(sent, {
      status: 'sent',
      notificationSent: false,
      deliveryStatus: 'undelivered',
      warning: 'no_eligible_contact',
    });
    const approved = await command(
      'approveJobChangeOrder',
      'ChangeOrderActionInput',
      {
        requestId: randomUUID(),
        jobId: job,
        changeOrderId: order.id,
        name: 'Billing contact',
        consent: true,
      },
      'status',
    );
    assert.equal(approved.status, 'approved');
    await sql("UPDATE contacts SET communication_preferences='{}' WHERE tenant_id=$1");
  });
  await suite.test(
    'MF4 Hub cancel and auto-renew replay once with the billing contact in the audit trail',
    async () => {
      const membershipId = (await enroll(await createPlan('manage'))).id;
      for (const [action, event] of [
        ['renew', 'membership.auto_renew_changed'],
        ['cancel', 'membership.canceled'],
      ]) {
        const requestId = randomUUID(),
          input = { requestId, action, membershipId, autoRenew: false };
        const first = await rest('/hub/memberships/manage', input, hub);
        assert.deepEqual(await rest('/hub/memberships/manage', input, hub), first);
        assert.deepEqual(
          (
            await sql(
              "SELECT actor_type,event_type,safe_diff->>'contactId' AS contact FROM audit_events WHERE tenant_id=$1 AND object_id=$2 AND request_id=$3",
              [membershipId, requestId],
            )
          ).rows,
          [{ actor_type: 'portal', event_type: event, contact }],
        );
      }
    },
  );
  await suite.test(
    'MF6 public position resolver accepts phone observations and requires Force sharing scope for fleet data',
    async () => {
      await sql(
        "INSERT INTO member_live_locations(tenant_id,member_id,latitude,longitude,source,observed_at) VALUES($1,$2,44,-73,'mobile_gps',now())",
        [owner],
      );
      assert.equal(
        (await sql('SELECT latitude FROM fsm.technician_position($1,$2)', [owner])).rows[0].latitude,
        44,
      );
      const def = (
        await admin.query("SELECT pg_get_functiondef('fsm.technician_position(uuid,uuid)'::regprocedure) def")
      ).rows[0].def;
      assert.match(def, /provider_key='force'/);
      assert.match(def, /'arrival:share'=ANY/);
      assert.doesNotMatch(def, /azuga|fleetsharp|field_waypoints/);
      assert.match(domain('service-notices'), /i\.includeLiveLink \?\? !!i\.trackingMemberId/);
    },
  );
  await suite.test('MF7 visit moves use the database reminder trigger and per-visit audit', async () => {
    assert.equal(
      (
        await admin.query(
          "SELECT FROM pg_trigger WHERE tgrelid='schedule_items'::regclass AND tgname='service_recalculate_after_schedule' AND tgenabled='O'",
        )
      ).rowCount,
      1,
    );
    const routes = domain('dispatch-routes');
    for (const part of [
      'dispatch_worker_hours',
      'booking_work_windows',
      'schedule_assignments',
      'visit.rescheduled',
    ])
      assert.ok(routes.includes(part));
    assert.match(
      source('apps/web/components/schedule/RoutePanel.tsx'),
      /\[rebalanceDays, setRebalance\] = useState\(false\)/,
    );
  });
  await suite.test(
    'MF8 reopening and repayment both include line-only jobs and preserve earned-once semantics',
    async () => {
      const commissionJob = randomUUID(),
        invoice = randomUUID(),
        rule = randomUUID();
      await sql(
        "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency) VALUES($1,$2,$3,$4,2,'one_off','Install','active','USD')",
        [commissionJob, client, property],
      );
      await sql('INSERT INTO job_team_members(tenant_id,job_id,member_id) VALUES($1,$2,$3)', [
        commissionJob,
        owner,
      ]);
      await sql(
        "INSERT INTO commission_rules(tenant_id,id,name,trigger_event,mode,flat_amount_minor) VALUES($1,$2,'Completion','job_completed','flat',100)",
        [rule],
      );
      await sql("UPDATE jobs SET status='requires_invoicing' WHERE tenant_id=$1 AND id=$2", [commissionJob]);
      await sql(
        "INSERT INTO invoices(tenant_id,id,number,client_id,state,currency,issued_on) VALUES($1,$2,'COMM-1',$3,'draft','USD',current_date)",
        [invoice, client],
      );
      await sql(
        "INSERT INTO invoice_lines(tenant_id,invoice_id,job_id,sequence,description,quantity,unit_price_minor,taxable,net_minor) VALUES($1,$2,$3,1,'Install',1,1000,false,1000)",
        [invoice, commissionJob],
      );
      const count = async () =>
        (
          await sql("SELECT FROM commission_entries WHERE tenant_id=$1 AND rule_id=$2 AND status<>'void'", [
            rule,
          ])
        ).rowCount;
      assert.equal(await count(), 1);
      for (const state of ['paid', 'issued', 'paid', 'issued', 'paid']) {
        await sql('UPDATE invoices SET state=$3 WHERE tenant_id=$1 AND id=$2', [invoice, state]);
        assert.equal(await count(), state === 'paid' ? 1 : 0);
      }
    },
  );
  await suite.test('MF9 production rejects a simulated provider even for an owner', async () => {
    const old = process.env.FSM_TELEPHONY_MODE;
    process.env.FSM_TELEPHONY_MODE = 'production';
    const db = await admin.connect();
    try {
      await assert.rejects(
        command('configureVoipSettings', 'VoipConfigInput', { mode: 'simulator', record: false }, 'id'),
        /simulation is disabled/,
      );
      await sql("INSERT INTO voip_tenant_settings(tenant_id,provider_mode) VALUES($1,'simulator')");
      assert.equal(await voiceMode(db, t), 'production');
      await assert.rejects(
        command(
          'provisionPhoneNumber',
          'ProvisionNumberInput',
          { commandId: randomUUID(), number: '+16175550111', country: 'US' },
          'id',
        ),
        /production voice provider/,
      );
    } finally {
      db.release();
      if (old === undefined) delete process.env.FSM_TELEPHONY_MODE;
      else process.env.FSM_TELEPHONY_MODE = old;
    }
  });
  await suite.test(
    'MF10 history suppresses duplicate carrier sessions and gates communication rows',
    async () => {
      const view = (await admin.query("SELECT pg_get_viewdef('crm_history_rows'::regclass) AS def")).rows[0]
        .def;
      assert.match(view, /provider_session_id/);
      assert.match(view, /provider_call_sid/);
      assert.match(domain('crm-transfer'), /if \(communications\) kinds.push\('message'\)/);
      assert.match(
        source('services/worker/src/automations.ts'),
        /s\.includes\('\{\{link\}\}'\)\s*\?\s*requireHubOrigin\(/,
      );
    },
  );
  await suite.test('SF3 saved-line billing detects an existing invoice on remount', async () => {
    const state = async () =>
      (
        await sql(`SELECT ${savedLineInvoiceState} reason FROM jobs j WHERE j.tenant_id=$1 AND j.id=$2`, [
          job,
        ])
      ).rows[0].reason;
    assert.equal(await state(), null);
    const invoice = randomUUID();
    await sql(
      "INSERT INTO invoices(tenant_id,id,number,client_id,state,currency,issued_on) VALUES($1,$2,'MOBILE-1',$3,'issued','USD',current_date)",
      [invoice, client],
    );
    await sql(
      "INSERT INTO invoice_sources(tenant_id,invoice_id,job_id,tax_fingerprint) VALUES($1,$2,$3,'snapshot')",
      [invoice, job],
    );
    assert.equal(await state(), 'invoiced');
    assert.match(source('apps/mobile/src/field/VisitServices.tsx'), /billing && !billing.invoiceState/);
  });
});

test('MF5 native arrivals register a background task with a foreground fallback and complete location payload', () => {
  const native = source('apps/mobile/src/field/location-driver.native.ts');
  for (const method of [
    'defineTask',
    'startLocationUpdatesAsync',
    'stopLocationUpdatesAsync',
    'watchArrival',
  ])
    assert.ok(native.includes(method));
  assert.match(source('apps/mobile/src/field/arrival-location.ts'), /speedMps: speed/);
  assert.match(source('apps/mobile/src/field/arrival-location.ts'), /headingDeg: heading/);
  assert.match(
    domain('service-notices'),
    /a.expires_at>now\(\).*\s+AND s.state='open' AND v.completed_at IS NULL/,
  );
});
test('MF11 Spanish labels resolve on every enterprise panel and all six routes have browser coverage', () => {
  for (const name of [
    'MembershipsPanel',
    'InventoryPanel',
    'ReplenishmentPanel',
    'BusinessUnitsPanel',
    'DispatchProPanel',
    'CommissionsPanel',
    'AuthenticatorSettings',
    'BusinessInsights',
    'websites/SitePageEditor',
  ]) {
    const file = source('apps/web/components/' + name + '.tsx'),
      ast = ts.createSourceFile(name + '.tsx', file, 99, true, ts.ScriptKind.TSX);
    const walk = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        node.expression.getText(ast) === 't' &&
        ts.isStringLiteral(node.arguments[0])
      )
        assert.ok(
          Object.hasOwn(translations, node.arguments[0].text.trim()),
          name + ': ' + node.arguments[0].text,
        );
      if (ts.isJsxText(node)) assert.doesNotMatch(node.text, /[A-Za-z]{2}/);
      ts.forEachChild(node, walk);
    };
    walk(ast);
  }
  for (const route of [
    '/memberships',
    '/inventory',
    '/inventory/replenishment',
    '/workforce/business-units',
    '/workforce/dispatch-pro',
    '/workforce/commissions',
  ])
    assert.ok(source('tests/browser/enterprise_panels.py').includes('"' + route + '"'));
});
test('SF1 switching checks offline actions and payment intents before sending the session request', () => {
  const mobile = source('apps/mobile/src/transport.ts'),
    body = mobile.slice(mobile.indexOf('export async function switchLocation'));
  assert.ok(
    body.indexOf('await guardUnsynced(') >= 0 &&
      body.indexOf('await guardUnsynced(') < body.indexOf('await request'),
  );
  for (const guard of ['unsyncedCount()', 'pendingPaymentCount(owner)', 'throw new UnsyncedWork(count)'])
    assert.ok(mobile.includes(guard));
});
test('SF2 offline reversals void the mapped payment in both accounting providers', async (ctx) => {
  const doc = {
    kind: 'payment',
    id: randomUUID(),
    currency: 'USD',
    day: '2026-10-01',
    title: 'Reverse check',
    lifecycle: 'void',
  } as const;
  const mapping = { id: 'original-receipt', version: '1' },
    accounts = {} as RemoteAccounts;
  assert.deepEqual(qboRequest(doc, accounts, mapping), {
    path: 'payment',
    body: { Id: mapping.id, SyncToken: '1' },
  });
  assert.deepEqual(xeroRequest(doc, accounts, mapping), {
    path: 'Payments/original-receipt',
    key: 'Payments',
    idField: 'PaymentID',
    body: { Status: 'DELETED' },
  });
  assert.throws(() => xeroRequest(doc, accounts), /provider ID/);
  const urls: URL[] = [];
  ctx.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    urls.push(url);
    return Response.json({
      Payment: {
        Id: mapping.id,
        SyncToken: init.method === 'POST' ? '2' : '1',
        TotalAmt: init.method === 'POST' ? 0 : 20,
      },
    });
  });
  await bookRail(false).send(
    {} as PoolClient,
    { id: 'connection', tenant: 'fixture', account: '1234', provider: 'qbo', access: 'fixture' },
    doc,
    accounts,
    'reverse-command',
    mapping,
  );
  assert.equal(urls[1].searchParams.get('operation'), 'update');
  assert.equal(urls[1].searchParams.get('include'), 'void');
});
