import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID as id } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { drainMarketing } from '../../services/worker/src/marketing.ts';
import { drainRetention } from '../../services/worker/src/retention.ts';
import { drainQuoteDelivery } from '../../services/worker/src/quote-delivery.ts';
import { drainInvoiceNotices } from '../../services/worker/src/invoice-notices.ts';
import {
  drainAutomation,
  drainAutomationNotice,
  drainAutomationCallback
} from '../../services/worker/src/automations.ts';

async function workspace(tc: TestContext) {
  const tenant = id(),
    member = id(),
    identity = id(),
    token = 'fs1.' + tenant + '.' + randomBytes(32).toString('base64url');
  const sql = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  const app = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
  const auth = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const pools: Pool[] = [sql, app, auth];
  function worker(at?: Date) {
    const pool = new Pool({
      connectionString: process.env.FSM_TEST_DATABASE_URL,
      options: '-c role=fsm_worker_runtime' + (at ? ' -c fsm.quote_as_of=' + at.toISOString() : '')
    });
    pools.push(pool);
    return pool;
  }
  const queue = worker();
  const server = await buildServer({ appPool: app, identityPool: auth });
  const origin = await server.listen({ host: '127.0.0.1', port: 0 });
  tc.after(async () => {
    await server.close();
    await Promise.all(pools.map((p) => p.end()));
  });
  await sql.query(
    "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Spruce Service','US','USD','America/New_York')",
    [tenant]
  );
  await sql.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now()-interval '1 month',null,'[)'),9900)",
    [tenant]
  );
  await sql.query('INSERT INTO identities(id,email) VALUES($1,$2)', [identity, identity + '@example.test']);
  await sql.query(
    "INSERT INTO members(tenant_id,id,identity_id,display_name,state,role_key,activated_at) VALUES($1,$2,$3,'Office owner','active','owner',now())",
    [tenant, member, identity]
  );
  await sql.query(
    "INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,access_digest,device_ref,generation,authenticated_at,expires_at) VALUES($1,$2,$3,gen_random_bytes(32),$4,'local',1,now(),now()+interval '1 day')",
    [tenant, id(), member, createHash('sha256').update(token).digest()]
  );
  await sql.query("INSERT INTO portal_settings(tenant_id,public_business_name) VALUES($1,'Spruce Service')", [
    tenant
  ]);
  const graphql = async <T>(query: string, variables: Record<string, unknown> = {}): Promise<T> => {
    const response = await server.inject({
      method: 'POST',
      url: '/api/graphql/2026-11-01',
      headers: { authorization: 'Bearer ' + token },
      payload: { query, variables }
    });
    assert.equal(response.statusCode, 200, response.body);
    const result = response.json();
    assert.equal(result.errors, undefined, JSON.stringify(result.errors));
    return Object.values(result.data)[0] as T;
  };
  const mutate = <T = Record<string, never>>(name: string, type: string, input: object, fields = '') =>
    graphql<T>(
      'mutation($i:' + type + '!){' + name + '(input:$i)' + (fields ? '{' + fields + '}' : '') + '}',
      { i: input }
    );
  async function customer(name: string) {
    const client = id(),
      contact = id(),
      property = id(),
      email = contact + '@example.test';
    await sql.query(
      "INSERT INTO clients(tenant_id,id,kind,display_name,created_by) VALUES($1,$2,'person',$3,$4)",
      [tenant, client, name, member]
    );
    await sql.query(
      'INSERT INTO contacts(tenant_id,id,client_id,display_name,hub_access,billing_contact,communication_preferences) VALUES($1,$2,$3,$4,true,true,\'{"emailAllowed":true}\')',
      [tenant, contact, client, name]
    );
    await sql.query(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary,verified_at) VALUES($1,$2,'email',$3,true,now())",
      [tenant, contact, email]
    );
    await sql.query(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'8 Main Street','Boston','US')",
      [tenant, property, client]
    );
    return { client, contact, property, email };
  }
  return { tenant, sql, server, origin, worker, queue, mutate, customer };
}
const day = 86400000;

test('Pending-quote campaign matches at its delay boundary and rechecks unsubscribe before sending', async (tc) => {
  const { tenant, sql, server, origin, worker, queue, mutate, customer } = await workspace(tc);
  const [historical, approved, unsubscribing, eligible, queuedApproval] = await Promise.all(
    ['Historic', 'Approved', 'Unsubscribing', 'Eligible', 'Approved after queue'].map(customer)
  );
  for (const c of [historical, approved, unsubscribing, eligible, queuedApproval]) {
    await mutate(
      'saveMarketingContact',
      'MarketingContactInput',
      {
        commandId: id(),
        clientId: c.client,
        contactId: c.contact,
        optedIn: true,
        consentSource: 'Written subscription'
      },
      'id'
    );
  }
  async function clock(at: Date) {
    await sql.query(
      'INSERT INTO retention_sim_clock(tenant_id,as_of) VALUES($1,$2) ON CONFLICT(tenant_id) DO UPDATE SET as_of=excluded.as_of',
      [tenant, at]
    );
  }
  const draft = (subject: string, excludeIds: string[] = []) =>
    mutate<{ id: string; revision: number }>(
      'saveRetentionCampaign',
      'RetentionCampaignInput',
      {
        commandId: id(),
        expectedRevision: 0,
        name: subject,
        subject,
        body: 'Hello {{client_name}}',
        filters: [],
        includeIds: [],
        excludeIds
      },
      'id revision'
    );
  const base = new Date(Date.now() + 60000);
  const later = (n: number) => new Date(base.valueOf() + day * n);
  await clock(base);
  const prior = await draft('Earlier newsletter', [
    historical.client,
    approved.client,
    eligible.client,
    queuedApproval.client
  ]);
  await mutate(
    'decideRetentionCampaign',
    'RetentionDecisionInput',
    {
      commandId: id(),
      campaignId: prior.id,
      expectedRevision: prior.revision,
      approve: true,
      scheduledAt: base.toISOString()
    },
    'id'
  );
  async function deliveries() {
    for (let i = 0; i < 20; i++) {
      if (!(await drainRetention(queue, tenant, { apiOrigin: origin }))) return;
    }
    throw Error('Retention queue did not drain');
  }
  await deliveries();
  const oldMail = (
    await sql.query('SELECT body FROM retention_mailbox WHERE tenant_id=$1 AND recipient=$2 AND subject=$3', [
      tenant,
      unsubscribing.email,
      'Earlier newsletter'
    ])
  ).rows;
  assert.equal(oldMail.length, 1);
  const unsubscribe = new URL(oldMail[0].body.match(/https?:\/\/\S+$/)[0]).pathname;
  const send = async (c: typeof eligible, at: Date) => {
    const q = await mutate<{ id: string; revision: number }>(
      'createQuote',
      'CreateQuoteInput',
      {
        requestId: id(),
        clientId: c.client,
        propertyId: c.property,
        lines: [{ name: 'Seasonal service', quantity: '1', unitPriceMinor: '5800' }]
      },
      'id revision'
    );
    const sent = await mutate<{ id: string }>(
      'sendQuote',
      'SendQuoteInput',
      {
        commandId: id(),
        quoteId: q.id,
        expectedRevision: q.revision,
        contactId: c.contact,
        channel: 'email',
        includePdf: false,
        attachmentIds: [],
        reminderDays: [],
        internalReminderDays: []
      },
      'id'
    );
    assert(await drainQuoteDelivery(worker(at), tenant));
    const s = await sql.query(
      'SELECT delivery_state,sent_at FROM quote_deliveries WHERE tenant_id=$1 AND id=$2',
      [tenant, sent.id]
    );
    assert.equal(s.rows[0].delivery_state, 'sent');
    assert.equal(s.rows[0].sent_at.toISOString(), at.toISOString());
    return q;
  };
  await send(historical, base);
  await clock(later(2));
  const triggered = await draft('Your pending quote');
  await mutate(
    'configureCampaignTrigger',
    'CampaignTriggerInput',
    {
      commandId: id(),
      id: triggered.id,
      expectedRevision: triggered.revision,
      kind: 'awaiting_quote',
      delayDays: 1,
      enabled: true
    },
    'id'
  );
  const accepted = await send(approved, later(3));
  const queuedQuote = await send(queuedApproval, later(3));
  await send(unsubscribing, later(3));
  await send(eligible, later(3));
  const approve = (q: typeof accepted, name: string) =>
    mutate<{ status: string }>(
      'captureOnsiteApproval',
      'ApproveQuoteInput',
      {
        requestId: id(),
        quoteId: q.id,
        expectedRevision: q.revision,
        consent: true,
        signature: { method: 'typed', name, consent: true }
      },
      'status'
    );
  const signed = await approve(accepted, 'Approved');
  assert.equal(signed.status, 'approved');
  const matches = async () =>
    (
      await sql.query(
        'SELECT m.client_id FROM campaign_matches m JOIN campaign_triggers t ON (t.tenant_id,t.id)=(m.tenant_id,m.trigger_id) WHERE m.tenant_id=$1 AND t.campaign_id=$2',
        [tenant, triggered.id]
      )
    ).rows
      .map((r) => r.client_id)
      .sort();
  await clock(new Date(later(4).valueOf() - 1));
  await drainMarketing(queue, tenant);
  assert.deepEqual(await matches(), []);
  await clock(later(4));
  for (let i = 0; i < 3; i++)
    await Promise.all([drainMarketing(queue, tenant), drainMarketing(queue, tenant)]);
  assert.deepEqual(await matches(), [eligible.client, unsubscribing.client, queuedApproval.client].sort());
  const queued = await sql.query(
    'SELECT address,state FROM retention_deliveries WHERE tenant_id=$1 AND subject=$2 ORDER BY address',
    [tenant, 'Your pending quote']
  );
  assert.equal(queued.rowCount, 3);
  assert(queued.rows.every((r) => r.state === 'queued'));
  assert.equal((await approve(queuedQuote, 'Approved after queue')).status, 'approved');
  for (const method of ['GET', 'POST', 'POST'] as const)
    assert.equal((await server.inject({ method, url: unsubscribe })).statusCode, 200);
  await deliveries();
  await deliveries();
  assert.deepEqual(
    (
      await sql.query('SELECT recipient FROM retention_mailbox WHERE tenant_id=$1 AND subject=$2', [
        tenant,
        'Your pending quote'
      ])
    ).rows,
    [{ recipient: eligible.email }]
  );
  const blocked = await sql.query(
    'SELECT state,last_error FROM retention_deliveries WHERE tenant_id=$1 AND subject=$2 AND address=$3',
    [tenant, 'Your pending quote', unsubscribing.email]
  );
  assert.deepEqual(blocked.rows, [{ state: 'cancelled', last_error: 'permission_or_consent' }]);
  const stale = await sql.query(
    'SELECT state,last_error FROM retention_deliveries WHERE tenant_id=$1 AND subject=$2 AND address=$3',
    [tenant, 'Your pending quote', queuedApproval.email]
  );
  assert.deepEqual(stale.rows, [{ state: 'cancelled', last_error: 'quote_no_longer_pending' }]);
});

test('A paid-invoice automation follows the original delivery recipient at the tenant-local hour exactly once', async (tc) => {
  const { tenant, sql, server, origin, queue, mutate, customer } = await workspace(tc);
  const billTo = await customer('Kori Bishop'),
    unpaidClient = await customer('Unpaid client'),
    otherClient = await customer('Nonmatching client');
  await sql.query(
    "INSERT INTO payment_gateways(tenant_id,id,provider,country,credential_ref,merchant_ref,enabled) VALUES($1,$2,'stripe_connect','US','simulator:invoice','acct_local',true)",
    [tenant, id()]
  );
  const alternate = id(),
    alternateEmail = alternate + '@example.test';
  await sql.query(
    "INSERT INTO contacts(tenant_id,id,client_id,display_name,billing_contact,communication_preferences) VALUES($1,$2,$3,'Other billing contact',true,'{\"emailAllowed\":true}')",
    [tenant, alternate, billTo.client]
  );
  await sql.query(
    "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)",
    [tenant, alternate, alternateEmail]
  );
  await mutate(
    'publishAutomation',
    'AutomationRule',
    {
      stableKey: id(),
      expectedVersion: 0,
      name: 'Pump payment follow-up',
      objectKind: 'invoice',
      trigger: 'paid',
      days: 7,
      localHour: 8,
      enabled: true,
      conditions: [{ field: 'line_item', comparison: 'includes', operand: 'pump' }],
      actions: [
        {
          action: 'send_notice',
          subject: 'Thanks for paying {{document}}',
          body: 'Hello {{client}}, your pump invoice is paid.'
        },
        { action: 'add_tag', tag: 'Pump paid' }
      ]
    },
    'id'
  );
  async function issued(c: typeof billTo, description: string) {
    const invoice = await mutate<{ id: string; revision: number; number: string }>(
      'issueFinancialInvoice',
      'FinancialIssue',
      {
        commandId: id(),
        clientId: c.client,
        propertyId: c.property,
        issuedOn: new Date().toISOString().slice(0, 10),
        currency: 'USD',
        lines: [{ description, quantity: '1', unitPriceMinor: '4500', taxable: false }]
      }
    );
    const sent = await mutate<{ id: string }>('deliverInvoice', 'SendInvoiceInput', {
      commandId: id(),
      invoiceId: invoice.id,
      expectedRevision: invoice.revision,
      contactId: c.contact,
      channel: 'email',
      message: 'Your service invoice is ready.'
    });
    // Dispatch eligibility is stamped by Postgres. Sample the same clock on a remote test database.
    const { rows: [clock] } = await sql.query<{ instant: Date }>('SELECT clock_timestamp() AS instant');
    assert(await drainInvoiceNotices(queue, tenant, clock.instant));
    const message = await sql.query(
      'SELECT recipient FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND id=$2',
      [tenant, sent.id]
    );
    assert.deepEqual(message.rows, [{ recipient: c.email }]);
    return invoice;
  }
  const paid = await issued(billTo, 'Water pump inspection'),
    unpaid = await issued(unpaidClient, 'Water pump inspection'),
    unrelated = await issued(otherClient, 'Garden visit');
  const http = async (path: string, payload: Record<string, unknown>, status: number, session?: string) => {
    const res = await server.inject({
      method: 'POST',
      url: path,
      headers: session ? { authorization: 'Bearer ' + session } : {},
      payload
    });
    assert.equal(res.statusCode, status, res.body);
    return res.json();
  };
  async function settle(invoiceId: string, email: string) {
    await http('/hub/access/request', { tenantId: tenant, email }, 202);
    const mail = await sql.query(
      "SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2 AND subject='Your secure Client Hub sign-in link' ORDER BY delivered_at DESC LIMIT 1",
      [tenant, email]
    );
    const token = /#verify=([^\s]+)/.exec(mail.rows[0].body_text)![1];
    const session = (await http('/hub/access/exchange', { token }, 200)).sessionToken;
    const path = '/hub/invoices/' + invoiceId;
    const command = { commandId: id(), amountMinor: '4500' };
    const opened = await http(path + '/checkout', command, 200, session);
    assert.equal((await http(path + '/checkout', command, 200, session)).attemptId, opened.attemptId);
    assert.equal(
      (await http(path + '/simulate', { attemptId: opened.attemptId, choice: 'approve' }, 200, session))
        .status,
      'succeeded'
    );
    assert.equal(
      (await http(path + '/refresh', { attemptId: opened.attemptId }, 200, session)).status,
      'succeeded'
    );
  }
  await settle(paid.id, billTo.email);
  await settle(unrelated.id, otherClient.email);
  const schedules = await sql.query(
    `SELECT e.invoice_id,e.due_at,e.state,ae.occurred_at,
    ((ae.occurred_at AT TIME ZONE 'America/New_York')::date+7) expected_day,
    (e.due_at AT TIME ZONE 'America/New_York')::date actual_day,
    to_char(e.due_at AT TIME ZONE 'America/New_York','HH24:MI:SS') local_time
    FROM automation_executions e JOIN automation_events ae ON(ae.tenant_id,ae.id)=(e.tenant_id,e.source_event_id) WHERE e.tenant_id=$1`,
    [tenant]
  );
  assert.deepEqual(schedules.rows.map((x) => x.invoice_id).sort(), [paid.id, unrelated.id].sort());
  assert(
    schedules.rows.every(
      (x) =>
        x.actual_day.valueOf() === x.expected_day.valueOf() &&
        x.local_time === '08:00:00' &&
        x.state === 'scheduled'
    )
  );
  const due = schedules.rows[0].due_at as Date;
  assert.equal(await drainAutomation(queue, tenant, new Date(due.valueOf() - 1)), false);
  assert.equal(await drainAutomationNotice(queue, tenant), false);
  const mailbox = () =>
    sql.query('SELECT channel,recipient,subject,body FROM automation_sim_mailbox WHERE tenant_id=$1', [
      tenant
    ]);
  assert.equal((await mailbox()).rowCount, 0);
  for (let pass = 0; pass < 3; pass++)
    await Promise.all([drainAutomation(queue, tenant, due), drainAutomation(queue, tenant, due)]);
  await Promise.all([drainAutomationNotice(queue, tenant), drainAutomationNotice(queue, tenant)]);
  assert.equal(await drainAutomationCallback(queue, tenant, origin), true);
  assert.equal(await drainAutomationNotice(queue, tenant), false);
  assert.equal(await drainAutomationCallback(queue, tenant, origin), false);
  const actualMail = await mailbox();
  assert.equal(actualMail.rowCount, 1);
  assert.deepEqual(actualMail.rows[0], {
    channel: 'email',
    recipient: billTo.email,
    subject: 'Thanks for paying ' + paid.number,
    body: 'Hello Kori Bishop, your pump invoice is paid.'
  });
  const tags = await sql.query(
    "SELECT a.client_id FROM client_tag_assignments a JOIN client_tags t ON (t.tenant_id,t.id)=(a.tenant_id,a.tag_id) WHERE a.tenant_id=$1 AND t.label='Pump paid'",
    [tenant]
  );
  assert.deepEqual(tags.rows, [{ client_id: billTo.client }]);
  const ledger = await sql.query('SELECT id,state FROM invoices WHERE tenant_id=$1 ORDER BY id', [tenant]);
  assert.deepEqual(Object.fromEntries(ledger.rows.map((r) => [r.id, r.state])), {
    [unpaid.id]: 'issued',
    [paid.id]: 'paid',
    [unrelated.id]: 'paid'
  });
});
