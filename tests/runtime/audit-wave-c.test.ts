import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID as id } from 'node:crypto';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Client, Pool } from 'pg';
import { createRequire } from 'node:module';
import { seedFieldDay } from '../../apps/mobile/tests/seed-field-day.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { authenticate, hashPassword } from '../../packages/domains/src/identity.ts';
import { exchange, inTenant } from '../../packages/domains/src/developer-oauth.ts';
import { beginInstall } from '../../packages/domains/src/partner-installs.ts';
import { serviceMember } from '../../packages/domains/src/retention-core.ts';
import { newProgress, issueStage } from '../../packages/domains/src/financial-progress.ts';
import { pushMode } from '../../packages/domains/src/field-push.ts';
import { csv } from '../../packages/domains/src/portability.ts';
import { LocalExpenseExtractor } from '../../packages/connectors/src/expense-ocr.ts';
import { exchangeHubLink, requestHubLogin, submitHubRequest } from '../../packages/domains/src/client-hub.ts';
import { readIntakePhoto } from '../../packages/domains/src/intake.ts';
import { issueInvoiceDocument } from '../../packages/domains/src/financial-invoices.ts';
import { proxyFetch } from '../../packages/contracts/src/proxy-fetch.ts';

const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
const appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
const identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
const tenant = id(),
  owner = id(),
  identity = id(),
  email = identity + '@example.test',
  password = id();
const day = (offset = 0) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
const digest = (value: string) => createHash('sha256').update(value).digest();
let api: Awaited<ReturnType<typeof buildServer>>,
  token: string,
  field: Awaited<ReturnType<typeof seedFieldDay>>;
async function post(path: string, payload: object) {
  return api.inject({ method: 'POST', url: path, headers: { authorization: 'Bearer ' + token }, payload });
}
async function graph(query: string, variables: object = {}) {
  const response = await post('/api/graphql/2026-11-01', { query, variables });
  assert.equal(response.statusCode, 200, response.body);
  return response.json();
}
async function mutate(name: string, type: string, input: object, fields = '') {
  const r = await graph(`mutation($i:${type}!){${name}(input:$i)${fields}}`, { i: input });
  assert.equal(r.errors, undefined, JSON.stringify(r.errors));
  return r.data[name];
}
before(async () => {
  await admin.query(
    "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Wave C','US','USD','UTC')",
    [tenant]
  );
  await admin.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',15,'paid','month_to_month',tstzrange(now()-interval '1 day',null),9900)",
    [tenant]
  );
  await admin.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
    identity,
    email,
    await hashPassword(password),
  ]);
  await admin.query(
    "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Owner','owner','active')",
    [tenant, owner, identity]
  );
  field = await seedFieldDay(admin, tenant);
  api = await buildServer({ appPool, identityPool });
  const login = await api.inject({
    method: 'POST',
    url: '/v1/session/login',
    payload: { tenantId: tenant, email, password },
  });
  assert.equal(login.statusCode, 200, login.body);
  token = login.json().accessToken;
});
after(async () => {
  await api?.close();
  await Promise.all([admin.end(), appPool.end(), identityPool.end()]);
});

test('FIELD-01 and FIELD-02 constrain offline time, review its source and permit an overnight stop', async () => {
  const snapshot = (
    await post('/v1/field/snapshot', { installKey: id(), platform: 'ios', locale: 'en' })
  ).json();
  const visit = snapshot.visits.find((v: { id: string }) => v.id === field.today.id);
  const command = (body: object) =>
    post('/v1/field/sync', {
      visitId: visit.id,
      baseVersion: visit.version,
      deviceId: snapshot.deviceId,
      operationId: id(),
      body,
    });
  const timerId = id(),
    now = Date.now();
  const timer = (action: string, offset: number) =>
    command({ kind: 'timer_event', timerId, action, instant: new Date(now + offset).toISOString() });
  for (const offset of [600000, -8 * 86400000]) assert.equal((await timer('start', offset)).statusCode, 422);
  assert.equal((await timer('start', -25 * 3600000)).statusCode, 200);
  assert.equal((await timer('stop', 0)).statusCode, 409);
  assert.equal((await timer('stop', -26 * 3600000)).statusCode, 409);
  await admin.query('UPDATE schedule_items SET local_day=local_day-8 WHERE tenant_id=$1 AND id=$2', [
    tenant,
    field.today.item,
  ]);
  for (const body of [
    { kind: 'add_note', body: 'Late note', assetIds: [] },
    { kind: 'save_checklist', instanceId: field.checklist, expectedRevision: 1, answers: [] },
    { kind: 'complete_visit', acceptWarnings: true },
    { kind: 'deduct_stock', locationId: id(), catalogItemId: id(), quantity: '1' },
    { kind: 'timer_event', timerId: id(), action: 'start', instant: new Date().toISOString() },
  ]) {
    const denied = await command(body);
    assert.equal(denied.statusCode, 409, denied.body);
    assert.match(denied.body, /offline work window/);
  }
  const upload = await api.inject({
    method: 'POST',
    url: '/v1/field/sync/visit/' + visit.id + '/assets?purpose=note',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/octet-stream',
      'x-command-id': id(),
      'x-field-filename': 'note.txt',
      'x-field-mime': 'text/plain',
    },
    payload: Buffer.from('Field evidence'),
  });
  assert.equal(upload.statusCode, 409, upload.body);
  const stop = await timer('stop', -24 * 3600000);
  assert.equal(stop.statusCode, 200, stop.body);
  const view = await graph(
    'query($member:ID!,$start:String!,$end:String!){workforceTime(memberId:$member,start:$start,end:$end)}',
    { member: owner, start: day(-2), end: day() }
  );
  const entry = view.data.workforceTime.find((e: { id: string }) => e.id === timerId);
  assert.equal(entry.source, 'offline_timer');
  assert.equal(entry.needsReview, true);
});

test('SCHED-01 and L-17 restore only closure cancellations and bound the recurrence horizon', async () => {
  const input = {
    requestId: id(),
    kind: 'recurring',
    title: 'Maintenance',
    clientId: field.client,
    propertyId: field.property,
    pattern: { frequency: 'DAILY', startsOn: day(), through: day(3), durationMinutes: 30 },
    billing: { mode: 'periodic', anchorDate: day(-60), frequency: 'MONTHLY', fixedAmountMinor: '400' },
  };
  const fields = '{id version status visits{id scheduleItemId day state} billing{nextBillAt}}';
  for (const change of [{ through: day(1826) }, { endsOn: day(1826) }]) {
    const r = await graph('mutation($i:CreateJobInput!){createJob(input:$i){id}}', {
      i: { ...input, requestId: id(), pattern: { ...input.pattern, ...change } },
    });
    assert.match(r.errors[0].message, /five years/);
  }
  const job = await mutate('createJob', 'CreateJobInput', input, fields);
  const skipped = job.visits[1];
  await admin.query("UPDATE schedule_items SET state='cancelled' WHERE tenant_id=$1 AND id=$2", [
    tenant,
    skipped.scheduleItemId,
  ]);
  const closed = await mutate(
    'setJobStatus',
    'JobStatusInput',
    {
      requestId: id(),
      jobId: job.id,
      expectedVersion: job.version,
      status: 'closed',
      cancelOpenVisits: true,
    },
    fields
  );
  const reopen = { requestId: id(), jobId: job.id, expectedVersion: closed.version, status: 'active' };
  const active = await mutate('setJobStatus', 'JobStatusInput', reopen, fields);
  assert.deepEqual(await mutate('setJobStatus', 'JobStatusInput', reopen, fields), active);
  assert.equal(active.visits.find((v: { id: string }) => v.id === skipped.id).state, 'cancelled');
  assert.equal(active.visits.find((v: { id: string }) => v.id === job.visits[0].id).state, 'open');
  const dates = active.visits.map((v: { day: string }) => v.day);
  assert.equal(new Set(dates).size, dates.length);
  assert.ok(dates.includes(day(60)));
  assert.ok(Date.parse(active.billing.nextBillAt) > Date.now());
});

test('PERF-01 workforce home retains scoped results and the job cost index exists', async (t) => {
  const queries = t.mock.method(Client.prototype, 'query');
  const r = await graph('{workforceHome}');
  assert.equal(r.errors, undefined);
  assert.deepEqual(r.data.workforceHome.members, [{ id: owner, name: 'Owner' }]);
  const sql = queries.mock.calls.map((call) => String(call.arguments[0]));
  assert.equal(sql.filter((q) => q.includes('FROM jobs j JOIN fsm.job_access acl')).length, 1);
  assert.equal(
    sql.filter((q) => q.includes('FROM members m WHERE m.tenant_id=$1') && q.includes('actor_crews')).length,
    2
  );
  const job = r.data.workforceHome.jobs.find((j: { id: string }) => j.id === field.job);
  assert.ok(job.memberIds.includes(owner));
  assert.equal(job.canCost, true);
  assert.ok(
    (
      await admin.query("SELECT indexdef FROM pg_indexes WHERE indexname='time_entries_tenant_job'")
    ).rows[0].indexdef.includes('WHERE (job_id IS NOT NULL)')
  );
});

test('L-01 Central and portability report cells remain literal text in CSV and ZIP', async () => {
  const labels = ['=label', '+label', '-label', '@label', '\tlabel', '\rlabel', 'quoted "label"'];
  const report = csv(
    ['name', 'cost'],
    labels.map((name) => ({ name, cost: '-500' }))
  );
  for (const label of labels.slice(0, 6)) assert.ok(report.includes(Buffer.from('"\'' + label + '","-500"')));
  assert.ok(report.includes(Buffer.from('"quoted ""label"""')));
  await admin.query("UPDATE jobs SET title='=Service report' WHERE tenant_id=$1 AND id=$2", [
    tenant,
    field.job,
  ]);
  const archive = await mutate('requestDataExport', 'DataExportInput', { commandId: id() }, '{id}');
  const download = await api.inject({
    method: 'GET',
    url: '/v1/exports/' + archive.id,
    headers: { authorization: 'Bearer ' + token },
  });
  assert.equal(download.statusCode, 200);
  assert.ok(download.rawPayload.includes(Buffer.from('"\'=Service report"')));
});

test('L-03 fresh SMS challenges inherit the owner failure budget', async () => {
  await admin.query(
    "INSERT INTO payment_gateways(tenant_id,id,provider,country,credential_ref,merchant_ref,enabled) VALUES($1,$2,'stripe_connect','US','simulator:wallet','acct_local',true)",
    [tenant, id()]
  );
  const issue = async () => {
    const r = await post('/v1/security/enroll', { phone: '+15550101111', password });
    assert.equal(r.statusCode, 200, r.body);
    return r.json().handle as string;
  };
  for (let i = 0; i < 3; i++) {
    const handle = await issue();
    await admin.query('UPDATE auth_challenges SET failures=5 WHERE tenant_id=$1 AND id=$2', [
      tenant,
      handle.split('.')[1],
    ]);
  }
  const handle = await issue();
  const row = (
    await admin.query('SELECT body FROM security_sms_mailbox WHERE tenant_id=$1 AND id=$2', [
      tenant,
      handle.split('.')[1],
    ])
  ).rows[0];
  const verify = () =>
    graph('mutation($i:OwnerVerificationInput!){verifyOwnerChallenge(input:$i)}', {
      i: { handle, code: /\d{6}/.exec(row.body)![0] },
    });
  assert.ok((await verify()).errors?.length);
  await admin.query(
    "UPDATE auth_challenges SET expires_at=now()-interval '25 hours' WHERE tenant_id=$1 AND failures=5",
    [tenant]
  );
  assert.ok((await verify()).data.verifyOwnerChallenge.recoveryCode);
});

test('L-04 a consumed code invalidates its rotated token family', async () => {
  const app = id(),
    grant = id(),
    verifier = randomBytes(32).toString('base64url');
  const redirect = 'https://app.example.test/cb',
    code = 'fw_c.' + tenant + '.' + randomBytes(32).toString('base64url');
  await admin.query(
    "INSERT INTO oauth_apps(id,developer_id,registered_tenant,slug,display_name,visibility,allowed_scopes,redirect_uris) VALUES($1,$2,$5,$3,'Application','private',ARRAY['api:read'],ARRAY[$4::text])",
    [app, identity, 'app-' + app, redirect, tenant]
  );
  await admin.query(
    "INSERT INTO oauth_grants(tenant_id,id,app_id,member_id,scopes) VALUES($1,$2,$3,$4,ARRAY['api:read'])",
    [tenant, grant, app, owner]
  );
  await admin.query(
    "INSERT INTO oauth_codes(tenant_id,grant_id,code_digest,redirect_uri,pkce_s256,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '5 minutes')",
    [tenant, grant, digest(code), redirect, digest(verifier).toString('base64url')]
  );
  const input = {
    grant_type: 'authorization_code',
    client_id: app,
    code,
    redirect_uri: redirect,
    code_verifier: verifier,
  };
  const pair = await exchange(appPool, input);
  const next = await exchange(appPool, {
    grant_type: 'refresh_token',
    client_id: app,
    refresh_token: pair!.refresh_token,
  });
  await assert.rejects(exchange(appPool, input), /already been used/);
  await assert.rejects(
    exchange(appPool, { grant_type: 'refresh_token', client_id: app, refresh_token: next!.refresh_token }),
    /invalid or expired/
  );
  assert.equal(
    (
      await admin.query(
        'SELECT count(*)::int n,count(revoked_at)::int revoked FROM oauth_tokens WHERE grant_id=$1',
        [grant]
      )
    ).rows[0].revoked,
    4
  );
});

test('L-05 every definer in public and fsm has a pinned temporary schema', async () => {
  const missing =
    await admin.query(`SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE p.prosecdef AND n.nspname IN ('public','fsm') AND NOT EXISTS(
    SELECT FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%' AND 'pg_temp'=ANY(string_to_array(replace(substr(c,13),' ',''),',')))`);
  assert.deepEqual(missing.rows, []);
});

test('L-06 production field push and partner consent select real rails', async () => {
  const env = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    assert.equal(pushMode(), 'expo');
    await assert.rejects(
      inTenant(appPool, tenant, async (db) => {
        const context = await serviceMember(db, tenant, owner);
        return beginInstall(
          db,
          { actor: await authenticate(identityPool, token), policy: context!.policy },
          'docusign',
          'simulator'
        );
      }),
      /simulators are disabled/
    );
  } finally {
    if (env === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = env;
  }
});

test('L-10 and L-13 only unverified stale hostnames can be reclaimed across workspaces', async () => {
  const other = id(),
    site = id(),
    newSite = id(),
    host = id() + '.example.test';
  await admin.query("INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Other','US','USD')", [
    other,
  ]);
  await admin.query(
    "INSERT INTO business_sites(tenant_id,id,subdomain,story) VALUES($1,$2,$2::uuid::text,'Site'),($3,$4,$4::uuid::text,'Other')",
    [tenant, site, other, newSite]
  );
  const claim = (ownerTenant: string, siteId: string, age: number) =>
    admin.query(
      `INSERT INTO site_domains(tenant_id,site_id,hostname,setup_method,dns_challenge,state,claimed_at)
    VALUES($1,$2,$3,'manual','proof','verifying',now()-make_interval(days=>$4))`,
      [ownerTenant, siteId, host, age]
    );
  const expire = () => inTenant(appPool, other, (db) => db.query('SELECT fsm.expire_site_claim($1)', [host]));
  await claim(tenant, site, 8);
  await expire();
  await claim(other, newSite, 0);
  await expire();
  await assert.rejects(claim(tenant, site, 1), { code: '23505' });
  await admin.query(
    "UPDATE site_domains SET claimed_at=now()-interval '30 days',verified_at=now() WHERE tenant_id=$1 AND site_id=$2",
    [other, newSite]
  );
  await expire();
  await assert.rejects(claim(tenant, site, 1), { code: '23505' });
  for (const reserved of [
    'www',
    'api',
    'app',
    'admin',
    'login',
    'auth',
    'billing',
    'support',
    'portal',
    'mail',
    'status',
    'help',
    'central',
    'backoffice',
  ])
    await assert.rejects(
      admin.query('UPDATE business_sites SET subdomain=$2 WHERE id=$1', [site, reserved]),
      { code: '23514' }
    );
});

test('L-14 leaving paid voids unpaid invoice commissions and retracts their approved extras', async () => {
  const invoice = await inTenant(appPool, tenant, (db) =>
    issueInvoiceDocument(db, {
      tenantId: tenant,
      clientId: field.client,
      sourceKey: id(),
      issuedOn: day(),
      dueOn: day(),
      currency: 'USD',
      lines: [{ description: 'Service', quantity: '1', unitPriceMinor: '2500', taxable: false }],
    })
  );
  await admin.query("UPDATE invoices SET state='paid' WHERE tenant_id=$1 AND id=$2", [tenant, invoice.id]);
  const rule = id(),
    earned = id();
  await admin.query(
    "INSERT INTO commission_rules(tenant_id,id,name,mode,trigger_event,flat_amount_minor) VALUES($1,$2,'Invoice paid','flat','invoice_paid',250)",
    [tenant, rule]
  );
  await admin.query(
    "INSERT INTO commission_entries(tenant_id,id,rule_id,member_id,invoice_id,currency,basis_amount_minor,commission_amount_minor,calculation_detail,earned_on,status) VALUES($1,$2,$3,$4,$5,'USD',2500,250,'{}',current_date,'approved')",
    [tenant, earned, rule, owner, invoice.id]
  );
  await admin.query(
    "INSERT INTO payroll_extras(tenant_id,member_id,kind,source_id,amount_minor,currency,earned_on) VALUES($1,$2,'commission',$3,250,'USD',current_date)",
    [tenant, owner, earned]
  );
  await inTenant(appPool, tenant, (db) =>
    db.query("UPDATE invoices SET state='issued' WHERE tenant_id=$1 AND id=$2", [tenant, invoice.id])
  );
  assert.equal(
    (await admin.query('SELECT status FROM commission_entries WHERE id=$1', [earned])).rows[0].status,
    'void'
  );
  assert.equal((await admin.query('SELECT FROM payroll_extras WHERE source_id=$1', [earned])).rowCount, 0);
});

test('L-15 month-end renewals return to the original anchor and expenses use the tenant calendar', async () => {
  const offer = id(),
    membership = id();
  await admin.query(
    "INSERT INTO membership_offers(tenant_id,id,code,revision,name,renewal_period,currency,fee_minor) VALUES($1,$2,'MONTH',1,'Monthly','1 month','USD',0)",
    [tenant, offer]
  );
  await admin.query(
    "INSERT INTO service_memberships(tenant_id,id,client_id,offer_id,starts_on,renews_on,auto_renew,state) VALUES($1,$2,$3,$4,'2025-01-31','2025-02-28',true,'active')",
    [tenant, membership, field.client, offer]
  );
  await inTenant(admin, tenant, async (db) => {
    await db.query('SET LOCAL ROLE fsm_worker_runtime');
    await db.query('SELECT fsm.process_membership_renewals()');
  });
  assert.equal(
    (await admin.query('SELECT renews_on::text FROM service_memberships WHERE id=$1', [membership])).rows[0]
      .renews_on,
    '2025-03-31'
  );
  await admin.query("UPDATE tenants SET timezone='Pacific/Honolulu' WHERE id=$1", [tenant]);
  try {
    const workspace = await api.inject({
      method: 'GET',
      url: '/v1/expenses/workspace',
      headers: { authorization: 'Bearer ' + token },
    });
    assert.equal(workspace.statusCode, 200, workspace.body);
    const today = (await admin.query("SELECT (now() AT TIME ZONE 'Pacific/Honolulu')::date::text today"))
      .rows[0].today;
    assert.equal(workspace.json().today, today);
  } finally {
    await admin.query("UPDATE tenants SET timezone='UTC' WHERE id=$1", [tenant]);
  }
});

test('L-15 progress due dates stay calendar dates and referral journals use the tenant day', async () => {
  const beforeTZ = process.env.TZ;
  process.env.TZ = 'Pacific/Auckland';
  const date = day(),
    due = day(10),
    referred = id(),
    program = id(),
    credit = id();
  try {
    const inv = await inTenant(appPool, tenant, async (db) => {
      await db.query(
        "INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor) VALUES($1,$2,25,'Inspection',1,4500,0)",
        [tenant, field.job]
      );
      const plan = await newProgress(db, tenant, owner, {
        jobId: field.job,
        issuedOn: date,
        stages: [{ label: 'Completion', kind: 'remainder', dueOn: due }],
      });
      return issueStage(db, tenant, owner, field.job, plan.stages[0].id, date);
    });
    assert.equal(
      (await admin.query('SELECT due_on::text FROM invoices WHERE id=$1', [inv.id])).rows[0].due_on,
      due
    );
    await admin.query("UPDATE tenants SET timezone='America/Los_Angeles' WHERE id=$1", [tenant]);
    await admin.query(
      "INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,'Referral','person')",
      [tenant, referred]
    );
    await admin.query(
      "INSERT INTO referral_programs(tenant_id,id,reward_kind,reward_minor,currency,effective_at) VALUES($1,$2,'fixed',100,'USD',now())",
      [tenant, program]
    );
    await admin.query(
      "INSERT INTO referral_credits(tenant_id,id,program_id,referrer_id,referred_id,qualifying_job_id,earned_at,currency,reward_minor) VALUES($1,$2,$3,$4,$5,$6,now(),'USD',100)",
      [tenant, credit, program, field.client, referred, field.job]
    );
    await admin.query("INSERT INTO retention_sim_clock(tenant_id,as_of) VALUES($1,'2027-02-01 01:00Z')", [
      tenant,
    ]);
    const applied = await mutate(
      'applyReferralCredit',
      'ApplyReferralInput',
      { commandId: id(), creditId: credit, invoiceId: inv.id },
      '{id}'
    );
    const removed = await mutate(
      'removeReferralCredit',
      'RemoveReferralInput',
      { commandId: id(), redemptionId: applied.id, invoiceId: inv.id },
      '{id}'
    );
    const journals = await admin.query(
      `SELECT effective_on::text FROM journal_entries j JOIN referral_redemptions r
      ON j.tenant_id=r.tenant_id AND j.id IN (r.journal_id,r.reversal_journal_id) WHERE r.id=$1`,
      [removed.id]
    );
    assert.deepEqual(
      journals.rows.map((r) => r.effective_on),
      ['2027-01-31', '2027-01-31']
    );
  } finally {
    if (beforeTZ === undefined) delete process.env.TZ;
    else process.env.TZ = beforeTZ;
    await admin.query("UPDATE tenants SET timezone='UTC' WHERE id=$1", [tenant]);
  }
});

test('L-19 all five apps set baseline headers and public booking forms remain embeddable', async () => {
  const require = createRequire(new URL('../../apps/web/package.json', import.meta.url));
  const { unstable_getResponseFromNextConfig } = require('next/experimental/testing/server');
  for (const app of ['web', 'portal', 'sites', 'central', 'backoffice']) {
    const config = (await import(new URL('../../apps/' + app + '/next.config.mjs', import.meta.url).href))
      .default;
    const response = await unstable_getResponseFromNextConfig({
      url: 'https://example.test/account',
      nextConfig: config,
    });
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(response.headers.get('Referrer-Policy'), 'strict-origin-when-cross-origin');
    assert.equal(response.headers.get('X-Frame-Options'), 'SAMEORIGIN');
    assert.equal(response.headers.get('Content-Security-Policy'), "frame-ancestors 'self'");
    if (app === 'sites') {
      const booking = await unstable_getResponseFromNextConfig({
        url: 'https://example.test/book/abc',
        nextConfig: config,
      });
      assert.equal(booking.headers.get('X-Frame-Options'), null);
      assert.equal(booking.headers.get('Content-Security-Policy'), null);
      assert.equal(booking.headers.get('X-Content-Type-Options'), 'nosniff');
    }
  }
});

test('L-19 proxy network failures and timeouts preserve distinct gateway statuses', async (t) => {
  const unavailable = t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('upstream unavailable');
  });
  assert.equal((await proxyFetch('https://example.invalid', {})).status, 502);
  unavailable.mock.restore();
  const timeout = t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 15000);
    return AbortSignal.abort(new DOMException('timed out', 'TimeoutError'));
  });
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    init.signal!.throwIfAborted();
  });
  assert.equal((await proxyFetch('https://example.invalid', {})).status, 504);
  timeout.mock.restore();
});

test('L-20 a validated Client Hub request photo is readable by authorized staff and oversized receipts fail before OCR', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'audit-ocr-'));
  try {
    const path = join(dir, 'oversize.pdf'),
      f = await open(path, 'w');
    try {
      await f.truncate(25 * 1024 * 1024 + 1);
    } finally {
      await f.close();
    }
    await assert.rejects(
      new LocalExpenseExtractor().extract({
        files: [{ path, mime: 'application/pdf' }],
        type: 'receipt',
        currency: 'USD',
      }),
      /25 MiB/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const contact = id(),
    form = id(),
    question = id(),
    customer = contact + '@example.test';
  await admin.query(
    "INSERT INTO contacts(tenant_id,id,client_id,display_name,hub_access) VALUES($1,$2,$3,'Customer',true)",
    [tenant, contact, field.client]
  );
  await admin.query(
    "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)",
    [tenant, contact, customer]
  );
  await admin.query(
    'INSERT INTO property_contacts(tenant_id,client_id,property_id,contact_id) VALUES($1,$2,$3,$4)',
    [tenant, field.client, field.property, contact]
  );
  await admin.query(
    "INSERT INTO booking_forms(tenant_id,id,name,slug,booking_type,status,visible_in_hub,timezone) VALUES($1,$2,'Photo form','photo','request','published',true,'UTC')",
    [tenant, form]
  );
  await admin.query(
    'INSERT INTO booking_form_versions(tenant_id,form_id,version,definition) VALUES($1,$2,1,$3)',
    [
      tenant,
      form,
      {
        pages: [
          {
            heading: 'Photos',
            questions: [{ id: question, label: 'Photo', kind: 'images', required: true }],
          },
        ],
        services: [],
      },
    ]
  );
  await admin.query('INSERT INTO intake_links(tenant_id,form_id) VALUES($1,$2)', [tenant, form]);
  await requestHubLogin(appPool, { tenantId: tenant, email: customer });
  const mail = (
    await admin.query(
      'SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2',
      [tenant, customer]
    )
  ).rows[0];
  const session = await exchangeHubLink(appPool, /#verify=([^\s]+)/.exec(mail.body_text)![1]);
  const base64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNgYPgPAAEDAQBdlO9aAAAAAElFTkSuQmCC';
  const request = await submitHubRequest(appPool, session.sessionToken, {
    formId: form,
    propertyId: field.property,
    submissionKey: id(),
    version: 1,
    summary: 'Inspection',
    answers: {},
    photos: [{ questionId: question, name: 'before.png', mimeType: 'image/png', base64 }],
  });
  const asset = (
    await admin.query('SELECT asset_id FROM request_uploads WHERE tenant_id=$1 AND request_id=$2', [
      tenant,
      request.requestId,
    ])
  ).rows[0].asset_id;
  const reviewer = await authenticate(identityPool, token);
  const photo = await inTenant(appPool, tenant, (db) =>
    readIntakePhoto(db, reviewer, request.requestId, asset)
  );
  assert.deepEqual(photo.bytes, Buffer.from(base64, 'base64'));
});
