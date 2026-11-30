import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { drainReportSchedule } from '../../packages/domains/src/report-schedules.ts';
import { drainReportExport } from '../../packages/domains/src/report-exports.ts';

test('AP-136: an owner schedules a filtered CSV across daylight saving time for staff and an authorized external recipient; revocation suppresses already queued deliveries', async (t) => {
  const f = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL }),
    worker = new Pool({
      connectionString: process.env.FSM_TEST_DATABASE_URL,
      options: '-c role=fsm_worker_runtime'
    });
  const app = await buildServer({ appPool, identityPool }),
    base = await app.listen({ port: 0, host: '127.0.0.1' });
  t.after(async () => {
    await app.close();
    await Promise.all([f.end(), appPool.end(), identityPool.end(), worker.end()]);
  });
  const tenant = uuid(),
    members = [uuid(), uuid(), uuid()],
    clients = [uuid(), uuid()],
    password = uuid() + uuid(),
    hash = await hashPassword(password),
    tokens: string[] = [];
  await f.query(
    "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Scheduled reports','US','USD','America/New_York')",
    [tenant]
  );
  await f.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now()-interval '1 day',null,'[)'),10000)",
    [tenant]
  );
  for (let n = 0; n < 3; n++) {
    const identity = uuid(),
      email = identity + '@example.test';
    await f.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [identity, email, hash]);
    await f.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,$4,$5,'active')",
      [tenant, members[n], identity, 'Member ' + n, ['owner', 'admin', 'field_crew'][n]]
    );
    const r = await fetch(base + '/v1/session/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: tenant, email, password })
    });
    tokens.push((await r.json()).accessToken);
  }
  await f.query(
    "INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,'Included client','person'),($1,$3,'Excluded client','person')",
    [tenant, ...clients]
  );
  const clock = async (at: string) => {
    await f.query(
      'INSERT INTO retention_sim_clock(tenant_id,as_of) VALUES($1,$2) ON CONFLICT(tenant_id) DO UPDATE SET as_of=EXCLUDED.as_of',
      [tenant, at]
    );
  };
  await clock('2027-03-13T15:00:00Z');
  async function gql(query: string, variables: object = {}, member = 0, deny = false) {
    const r = await fetch(base + '/api/graphql/2026-11-01', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tokens[member] },
      body: JSON.stringify({ query, variables })
    });
    const result = await r.json();
    if (deny) {
      assert.ok(result.errors?.length, JSON.stringify(result));
      return null;
    }
    assert.ok(!result.errors, JSON.stringify(result.errors));
    return Object.values(result.data)[0] as any;
  }
  await gql('mutation{setReportScheduler(enabled:true){enabled}}', {}, 2, true);
  const external = 'accounts@example.test',
    allow = 'mutation($e:String!){permitExternalReportRecipient(name:"Tax accountant",email:$e){id}}';
  await gql(allow, { e: external }, 1, true);
  const ref = (await gql(allow, { e: external })).id;
  const sel = { dataset: 'clients', columns: ['label', 'status'], clientId: clients[0] };
  const opt = {
    commandId: uuid(),
    name: 'Filtered client list',
    selection: sel,
    timezone: 'America/New_York',
    time: '02:30',
    cadence: 'daily',
    recipients: [members[1], ref]
  };
  const add = 'mutation($i:ReportDeliverySchedule!){scheduleReportDelivery(input:$i){id}}';
  await gql(add, { i: opt }, 0, true);
  await gql('mutation{setReportScheduler(enabled:true){enabled}}');
  await gql(add, { i: { ...opt, selection: { ...sel, dataset: 'waypoints' } } }, 0, true);
  await gql(add, { i: { ...opt, recipients: [ref] } }, 1, true);
  const id = (await gql(add, { i: opt })).id;
  assert.equal((await gql(add, { i: opt })).id, id);
  await gql(add, { i: { ...opt, name: 'Replayed different schedule' } }, 0, true);
  const initial = (
    await f.query('SELECT next_run_at FROM report_schedules WHERE tenant_id=$1 AND id=$2', [tenant, id])
  ).rows[0];
  assert.equal(initial.next_run_at.toISOString(), '2027-03-14T07:30:00.000Z');
  const desk = await gql(
    '{scheduledReportWorkspace{enabled schedules{name nextRun selection} external{name email}}}'
  );
  assert.deepEqual(desk.schedules[0].selection.columns, sel.columns);
  assert.equal(desk.schedules[0].selection.clientId, clients[0]);
  assert.equal(desk.external[0].email, external);
  assert.equal(await drainReportSchedule(worker, tenant), false);
  await clock('2027-03-14T07:30:00Z');
  const first = await Promise.all([drainReportSchedule(worker, tenant), drainReportSchedule(worker, tenant)]);
  assert.deepEqual(first.sort(), [false, true]);
  const runs = async () =>
    (
      await f.query(
        'SELECT r.result,r.detail,r.recipient_ref,r.export_id,e.status,f.body FROM report_schedule_runs r LEFT JOIN report_exports e ON(e.tenant_id,e.id)=(r.tenant_id,r.export_id) LEFT JOIN report_export_files f ON(f.tenant_id,f.id)=(e.tenant_id,e.id) WHERE r.tenant_id=$1 ORDER BY r.scheduled_at,r.recipient_ref',
        [tenant]
      )
    ).rows;
  let rows = await runs();
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.result, 'queued', row.detail);
    const body = row.body.toString('utf8');
    assert.match(body, /"label","status"/);
    assert.match(body, /"Included client"/);
    assert.doesNotMatch(body, /Excluded client|amountMinor/);
  }
  assert.equal(await drainReportExport(worker, tenant), true);
  assert.equal(await drainReportExport(worker, tenant), true);
  assert.equal(await drainReportExport(worker, tenant), false);
  let mailbox = (await f.query('SELECT recipient FROM report_mailbox WHERE tenant_id=$1', [tenant])).rows;
  assert.equal(mailbox.length, 2);
  assert.ok(mailbox.some((x) => x.recipient === external));
  await clock('2027-03-15T06:30:00Z');
  assert.equal(await drainReportSchedule(worker, tenant), true);
  await gql('mutation($id:ID!){revokeExternalReportRecipient(id:$id){id}}', { id: ref });
  for (let n = 0; n < 2; n++) await drainReportExport(worker, tenant);
  rows = await runs();
  assert.equal(rows.findLast((x) => x.recipient_ref === ref).status, 'expired');
  assert.equal(
    (
      await f.query('SELECT count(*)::int n FROM report_mailbox WHERE tenant_id=$1 AND recipient=$2', [
        tenant,
        external
      ])
    ).rows[0].n,
    1
  );
  await clock('2027-03-16T06:30:00Z');
  assert.equal(await drainReportSchedule(worker, tenant), true);
  await gql('mutation($id:ID!){pauseReportDelivery(id:$id){id}}', { id });
  assert.equal(await drainReportExport(worker, tenant), true);
  assert.equal((await runs()).findLast((x) => x.recipient_ref === members[1]).status, 'expired');
  await clock('2027-04-01T06:30:00Z');
  assert.equal(await drainReportSchedule(worker, tenant), false);
  // Every supported relation executes under the restricted worker transport.
  const datasets=['requests','visits','clients','invoices'],before=(await runs()).length;
  for (const dataset of datasets) await gql(add,{i:{...opt,commandId:uuid(),name:'Daily '+dataset,selection:{dataset,columns:['label','status']},time:'08:00',timezone:'UTC',recipients:[members[0]]}});
  await clock('2027-04-01T08:00:00Z');
  for (const key of datasets) assert.equal(await drainReportSchedule(worker,tenant),true,key);
  assert.equal((await runs()).length,before+4);
  const oldMode=process.env.FSM_QUOTE_MESSAGES_MODE,oldConfig=process.env.FSM_QUOTE_MESSAGING_ACCOUNTS;
  t.after(()=>{if(oldMode===undefined)delete process.env.FSM_QUOTE_MESSAGES_MODE;else process.env.FSM_QUOTE_MESSAGES_MODE=oldMode;
    if(oldConfig===undefined)delete process.env.FSM_QUOTE_MESSAGING_ACCOUNTS;else process.env.FSM_QUOTE_MESSAGING_ACCOUNTS=oldConfig;});
  process.env.FSM_QUOTE_MESSAGES_MODE='production';
  process.env.FSM_QUOTE_MESSAGING_ACCOUNTS=JSON.stringify({[tenant]:{emailFrom:'reports@example.test',resendKey:'contract-test-only'}});
  const called=new Set<string>(),seen=new Set<string>();
  t.mock.method(globalThis,'fetch',async(url:URL|string,opts:RequestInit)=>{
    assert.equal(String(url),'https://api.resend.com/emails');
    const mail=JSON.parse(String(opts.body));assert.equal(mail.to.length,1);assert.match(mail.to[0],/@example.test$/);
    const file=mail.attachments[0];assert.equal(file.content_type,'text/csv');assert.match(Buffer.from(file.content,'base64').toString(),/"label","status"/);
    const key=new Headers(opts.headers).get('idempotency-key');assert.ok(key);assert.ok(!called.has(key));called.add(key);seen.add(file.filename);
    return new Response(JSON.stringify({id:'test-'+key}),{status:200});
  });
  for (const dataset of datasets) assert.equal(await drainReportExport(worker,tenant),true,dataset);
  assert.equal(await drainReportExport(worker,tenant),false);
  assert.deepEqual([...seen].sort(),datasets.map(key=>key+'.csv').sort());
});
