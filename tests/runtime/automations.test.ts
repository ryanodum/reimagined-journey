import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import {
  drainAutomation,
  drainAutomationNotice,
  drainAutomationCallback
} from '../../services/worker/src/automations.ts';
import type { Rule } from '../../packages/domains/src/automations.ts';

test('Automation revisions, six AND predicates, local DST schedules, original-channel retry and current administrator authority', async (t) => {
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL }),
    worker = new Pool({
      connectionString: process.env.FSM_TEST_DATABASE_URL,
      options: '-c role=fsm_worker_runtime'
    });
  const app = await buildServer({ appPool, identityPool }),
    origin = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await app.close();
    await Promise.all([admin.end(), appPool.end(), identityPool.end(), worker.end()]);
  });
  const tenant = randomUUID(),
    client = randomUUID(),
    contact = randomUUID(),
    key = randomUUID(),
    recipient = 'avery-' + client + '@example.test',
    pass = 'Simulation password ' + randomUUID();
  await admin.query(
    "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Blue Acre','US','USD','America/New_York')",
    [tenant]
  );
  await admin.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Grow',5,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),10000)",
    [tenant]
  );
  const auth = async (role: string) => {
    const identity = randomUUID(),
      member = randomUUID(),
      email = identity + '@example.test';
    await admin.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      identity,
      email,
      await hashPassword(pass)
    ]);
    await admin.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Test member',$4,'active')",
      [tenant, member, identity, role]
    );
    const response = await fetch(origin + '/v1/session/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: tenant, email, password: pass })
    });
    return { member, token: (await response.json()).accessToken };
  };
  const owner = await auth('owner'),
    crew = await auth('field_crew');
  await admin.query("INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,'Avery','person')", [
    tenant,
    client
  ]);
  await admin.query("INSERT INTO contacts(tenant_id,id,client_id,display_name) VALUES($1,$2,$3,'Avery')", [
    tenant,
    contact,
    client
  ]);
  await admin.query(
    "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)",
    [tenant, contact, recipient]
  );
  async function gql(token: string, query: string, variables: object = {}) {
    return (
      await fetch(origin + '/api/graphql/2026-11-01', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
        body: JSON.stringify({ query, variables })
      })
    ).json();
  }
  const rule: Rule = {
    stableKey: key,
    expectedVersion: 0,
    name: 'Service proposal',
    objectKind: 'quote',
    trigger: 'awaiting_response',
    days: 0,
    enabled: true,
    conditions: [
      { field: 'line_item', comparison: 'includes', operand: 'service' },
      { field: 'line_item', comparison: 'excludes', operand: 'cancelled' },
      { field: 'status', comparison: 'equals', operand: 'awaiting_response' },
      { field: 'client_tag', comparison: 'excludes', operand: 'hold' },
      { field: 'status', comparison: 'excludes', operand: 'approved' },
      { field: 'line_item', comparison: 'equals', operand: 'Pump service' }
    ],
    actions: [
      {
        action: 'send_notice',
        subject: 'Regarding {{document}}',
        body: 'Hello {{client}} from {{business}}'
      },
      { action: 'add_tag', tag: 'reviewed' },
      { action: 'archive_quote' }
    ]
  };
  const pub = (r: Rule, token = owner.token) =>
    gql(token, 'mutation($i:AutomationRule!){publishAutomation(input:$i){id version}}', { i: r });
  assert.equal((await pub(rule, crew.token)).errors[0].extensions.code, 'FORBIDDEN');
  assert.equal(
    (await pub({ ...rule, conditions: [...rule.conditions, rule.conditions[0]] })).errors[0].extensions.code,
    'INVALID_INPUT'
  );
  assert.equal(
    (await pub({ ...rule, objectKind: 'invoice', trigger: 'issued' })).errors[0].extensions.code,
    'INVALID_INPUT'
  );
  assert.equal((await pub({ ...rule, days: 91 })).errors[0].extensions.code, 'INVALID_INPUT');
  const saved = await pub(rule);
  assert.ok(saved.data?.publishAutomation, JSON.stringify(saved.errors));
  assert.equal(saved.data.publishAutomation.version, 1);
  assert.equal((await pub(rule)).errors[0].extensions.code, 'CONFLICT');
  const dst = await admin.query(
    "SELECT fsm.automation_due('2026-01-01 16:00Z','America/New_York',90,8) AS am,fsm.automation_due('2026-01-01 16:00Z','America/New_York',90,19) AS pm"
  );
  assert.equal(dst.rows[0].am.toISOString(), '2026-04-01T12:00:00.000Z');
  assert.equal(dst.rows[0].pm.toISOString(), '2026-04-01T23:00:00.000Z');
  const appId = randomUUID(), grantId = randomUUID(), subscriptionId = randomUUID();
  await admin.query(
    `INSERT INTO oauth_apps(id,developer_id,registered_tenant,slug,display_name,visibility,allowed_scopes,redirect_uris)
     SELECT $1,identity_id,$2,$3,'Archive listener','private',ARRAY['hooks:manage'],ARRAY[]::text[]
       FROM members WHERE tenant_id=$2 AND id=$4`,
    [appId, tenant, 'archive-' + appId, owner.member]
  );
  await admin.query(
    "INSERT INTO oauth_grants(tenant_id,id,app_id,member_id,scopes) VALUES($1,$2,$3,$4,ARRAY['hooks:manage'])",
    [tenant, grantId, appId, owner.member]
  );
  await admin.query(
    `INSERT INTO webhook_subscriptions(tenant_id,id,grant_id,topic,schema_date,endpoint_uri,signing_secret_ref)
     VALUES($1,$2,$3,'quote.archived','2026-11-01','https://archive.example.test/webhook','local-archive-test')`,
    [tenant, subscriptionId, grantId]
  );
  async function issue(name = 'Pump service') {
    const q = randomUUID(),
      delivery = randomUUID();
    await admin.query(
      "INSERT INTO quotes(tenant_id,id,client_id,quote_number,currency,status) VALUES($1,$2,$3,$4,'USD','draft')",
      [tenant, q, client, 'Q-' + q.slice(0, 8)]
    );
    await admin.query(
      'INSERT INTO quote_lines(tenant_id,quote_id,position,name,quantity,unit_price_minor,unit_cost_minor,markup_rate) VALUES($1,$2,1,$3,1,100,50,1)',
      [tenant, q, name]
    );
    await admin.query(
      "INSERT INTO quote_revisions(tenant_id,quote_id,revision,render_input,grand_total_minor,currency) VALUES($1,$2,1,'{}',100,'USD')",
      [tenant, q]
    );
    await admin.query(
      "INSERT INTO quote_deliveries(tenant_id,id,quote_id,revision,client_id,contact_id,channel,delivery_state,sent_at) VALUES($1,$2,$3,1,$4,$5,'email','sent',now())",
      [tenant, delivery, q, client, contact]
    );
    await admin.query(
      "INSERT INTO quote_message_queue(tenant_id,delivery_id,recipient,state) VALUES($1,$2,$3,'sent')",
      [tenant, delivery, recipient]
    );
    await admin.query("UPDATE quotes SET status='awaiting_response' WHERE tenant_id=$1 AND id=$2", [
      tenant,
      q
    ]);
    return q;
  }
  const q = await issue();
  await Promise.all([drainAutomation(worker, tenant), drainAutomation(worker, tenant)]);
  const run = await admin.query(
    'SELECT state,outcome,action_cursor FROM automation_executions WHERE tenant_id=$1 AND quote_id=$2',
    [tenant, q]
  );
  assert.deepEqual(run.rows, [{ state: 'completed', outcome: 'applied', action_cursor: 3 }]);
  assert.equal(
    (await admin.query('SELECT status FROM quotes WHERE tenant_id=$1 AND id=$2', [tenant, q])).rows[0].status,
    'archived'
  );
  await admin.query(
    "INSERT INTO quote_delivery_sim_rules(tenant_id,recipient,channel,outcome,remaining) VALUES($1,$2,'email','retryable',1)",
    [tenant, recipient]
  );
  await drainAutomationNotice(worker, tenant);
  assert.equal(
    (await admin.query('SELECT state FROM automation_notices WHERE tenant_id=$1', [tenant])).rows[0].state,
    'queued'
  );
  await admin.query('UPDATE automation_notices SET retry_at=now() WHERE tenant_id=$1', [tenant]);
  await drainAutomationNotice(worker, tenant);
  assert.ok(await drainAutomationCallback(worker, tenant, origin));
  assert.deepEqual(
    (
      await admin.query('SELECT state,body,recipient,attempts FROM automation_notices WHERE tenant_id=$1', [
        tenant
      ])
    ).rows,
    [{ state: 'delivered', body: 'Hello Avery from Blue Acre', recipient, attempts: 2 }]
  );
  assert.equal(await drainAutomation(worker, tenant), false);
  const archivedWebhook = await admin.query(
    `SELECT e.payload,d.status,d.payload->>'topic' AS topic,d.payload->>'recordId' AS record_id,
       d.payload->>'revision' AS revision
     FROM outbox_events e JOIN webhook_deliveries d ON (d.tenant_id,d.event_id)=(e.tenant_id,e.id)
     WHERE e.tenant_id=$1 AND e.aggregate_id=$2 AND e.topic='quote.archived' AND d.subscription_id=$3`,
    [tenant, q, subscriptionId]
  );
  assert.deepEqual(archivedWebhook.rows, [{
    payload: {quoteId: q, revision: 1, reasonCode: 'Automation: ' + rule.name},
    status: 'queued', topic: 'quote.archived', record_id: q, revision: '1'
  }]);
  const workerConn = await worker.connect();
  try {
    await workerConn.query('BEGIN');
    await workerConn.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
    await assert.rejects(workerConn.query(
      `INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id)
       VALUES($1,'quote.archived','quote',$2,2,'{}',gen_random_uuid())`, [tenant,q]
    ), (error: unknown) => (error as {code:string}).code === '42501');
    await workerConn.query('ROLLBACK');
  } finally {
    workerConn.release();
  }
  const skip = await issue('Filter inspection');
  await drainAutomation(worker, tenant);
  assert.equal(
    (
      await admin.query('SELECT outcome FROM automation_executions WHERE tenant_id=$1 AND quote_id=$2', [
        tenant,
        skip
      ])
    ).rows[0].outcome,
    'conditions_changed'
  );
  const change = await gql(
    owner.token,
    'mutation($k:ID!){setAutomationSchedule(stableKey:$k,expectedVersion:1,days:90,localHour:8){version}}',
    { k: key }
  );
  assert.equal(change.data?.setAutomationSchedule.version, 2);
  const q2 = await issue();
  const due = await admin.query(
    "SELECT extract(hour from due_at AT TIME ZONE 'America/New_York')::int h,due_at>now()+interval '89 days' delayed FROM automation_executions WHERE tenant_id=$1 AND quote_id=$2",
    [tenant, q2]
  );
  assert.deepEqual(due.rows, [{ h: 8, delayed: true }]);
  await admin.query('UPDATE automation_executions SET due_at=now() WHERE tenant_id=$1 AND quote_id=$2', [
    tenant,
    q2
  ]);
  await admin.query("UPDATE subscriptions SET plan='Connect' WHERE tenant_id=$1", [tenant]);
  await drainAutomation(worker, tenant);
  assert.equal(
    (
      await admin.query('SELECT outcome FROM automation_executions WHERE tenant_id=$1 AND quote_id=$2', [
        tenant,
        q2
      ])
    ).rows[0].outcome,
    'rule_disabled_or_access_changed'
  );
});
