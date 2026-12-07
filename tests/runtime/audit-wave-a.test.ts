import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import sharp from '../../packages/domains/node_modules/sharp/dist/index.mjs';
import { PassThrough, Readable } from 'node:stream';
import { after, test } from 'node:test';
import { Pool } from 'pg';
import { apiDatabasePool } from '../../services/api/src/database-pool.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';
import { streamedUploadLimit } from '../../services/api/src/upload-limit.ts';
import { submitIntake } from '../../packages/domains/src/intake.ts';
import { openSiteChat, askWebsite } from '../../packages/domains/src/website-chat.ts';
import { withPublishedSite, siteSuffix } from '../../packages/domains/src/websites.ts';
import { drainMembershipRenewals } from '../../packages/domains/src/service-extensions.ts';
import { drainRecurringBilling } from '../../packages/domains/src/recurring-billing-worker.ts';

const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
const worker = new Pool({
  connectionString: process.env.FSM_TEST_DATABASE_URL,
  options: '-c role=fsm_worker_runtime'
});
const publicPool = apiDatabasePool('public', process.env.FSM_DATABASE_URL!, 1);
after(() => Promise.all([admin.end(), worker.end(), publicPool.end()]));

async function workspace() {
  const t = id();
  await admin.query(
    "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Audit fixture','US','USD','America/Los_Angeles')",
    [t]
  );
  await admin.query(
    `INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
    VALUES($1,'Plus',15,'paid','month_to_month',tstzrange(now()-interval '1 day',null),9900)`,
    [t]
  );
  return t;
}

test('expense and GraphQL credentials are checked before the JSON parser', async (t) => {
  const application = apiDatabasePool('application', process.env.FSM_DATABASE_URL!, 1);
  const identity = apiDatabasePool('identity', process.env.FSM_IDENTITY_DATABASE_URL!, 1);
  const server = await buildServer({ appPool: application, identityPool: identity, publicPool });
  t.after(async () => {
    await server.close();
    await Promise.all([application.end(), identity.end()]);
  });
  for (const url of ['/v1/expenses/inbound', GRAPHQL_PATH]) {
    for (const authorization of ['', 'Bearer fs1.' + id() + '.' + 'a'.repeat(43)]) {
      const res = await server.inject({
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json', 'content-length': '40000000', authorization },
        payload: '{'
      });
      assert.equal(res.statusCode, 401, res.body);
      assert.equal(typeof res.json().error.message, 'string');
    }
  }
});

function uploadFixture(hook: ReturnType<typeof streamedUploadLimit>, source: string) {
  const raw = Object.assign(new PassThrough(), { socket: { remoteAddress: source } });
  const reply = new EventEmitter();
  const req = { headers: { 'content-length': '12' }, raw, ip: source, method: 'POST', url: '/upload' };
  let stream!: Readable;
  hook(
    req as unknown as Parameters<typeof hook>[0],
    { raw: reply } as Parameters<typeof hook>[1],
    raw,
    (err, out) => {
      assert.ifError(err);
      stream = out!;
    }
  );
  return { raw, reply, stream };
}

test('a declared upload size consumes no slot until data crosses the threshold', async () => {
  const hook = streamedUploadLimit(4, 1);
  const idle = uploadFixture(hook, '192.0.2.1'),
    active = uploadFixture(hook, '192.0.2.2');
  try {
    active.raw.end('hello world!');
    const chunks = [];
    for await (const bytes of active.stream) chunks.push(bytes);
    assert.equal(Buffer.concat(chunks).toString(), 'hello world!');
  } finally {
    idle.reply.emit('close');
    idle.raw.destroy();
    active.reply.emit('finish');
  }
});

test('a stalled body expires and releases its cross-route source limit', async () => {
  const first = uploadFixture(streamedUploadLimit(4, 2, 100), '192.0.2.8');
  const deadline = once(first.stream, 'error');
  const started = once(first.stream, 'data');
  first.raw.write('large');
  await started;
  const second = uploadFixture(streamedUploadLimit(4, 2), '192.0.2.8');
  const rejected = once(second.stream, 'error');
  second.raw.end('also large');
  assert.match((await rejected)[0].message, /already in progress/);
  // The stream's timer is unref'd in production because the real socket keeps the loop active.
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    assert.equal((await deadline)[0].statusCode, 408);
    assert.equal(first.raw.destroyed, true);
    const retry = uploadFixture(streamedUploadLimit(4, 2), '192.0.2.8');
    retry.raw.end('works again');
    const chunks = [];
    for await (const chunk of retry.stream) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(), 'works again');
    retry.reply.emit('finish');
  } finally {
    clearTimeout(keepAlive);
  }
});

test('runtime session limits survive checkout and local report overrides', async () => {
  const db = await publicPool.connect();
  try {
    assert.deepEqual(
      (
        await db.query(
          "SELECT current_setting('lock_timeout') lock,current_setting('idle_in_transaction_session_timeout') idle"
        )
      ).rows[0],
      { lock: '4s', idle: '15s' }
    );
    await db.query('BEGIN');
    await db.query("SET LOCAL statement_timeout='700ms'");
    assert.equal((await db.query('SHOW statement_timeout')).rows[0].statement_timeout, '700ms');
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
});

async function assertReleased(t: string) {
  assert.equal(
    publicPool.idleCount,
    1,
    'the only public connection should be available during external work'
  );
  await admin.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE NOWAIT', [t]);
}

test('a checked-out client retired by the idle transaction deadline can be replaced', async () => {
  const pool = apiDatabasePool('public', process.env.FSM_DATABASE_URL!, 1);
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const retired = new Promise<void>((resolve) => client.once('error', () => resolve()));
      await client.query("SET LOCAL idle_in_transaction_session_timeout='100ms'");
      await retired;
    } finally {
      client.release(true);
    }
    assert.equal((await pool.query('SELECT 1 AS ok')).rows[0].ok, 1);
  } finally {
    await pool.end();
  }
});

test('public intake releases the connection and tenant lock while inspecting a photo', async (ctx) => {
  const t = await workspace(),
    form = id(),
    question = id();
  await admin.query(
    "INSERT INTO booking_forms(tenant_id,id,name,slug,booking_type,status,timezone) VALUES($1,$2,'Photo','photo','request','published','UTC')",
    [t, form]
  );
  await admin.query(
    'INSERT INTO booking_form_versions(tenant_id,form_id,version,definition) VALUES($1,$2,1,$3)',
    [
      t,
      form,
      {
        bookingType: 'request',
        pages: [{ heading: 'Site', questions: [{ id: question, kind: 'images', label: 'Photo' }] }],
        services: []
      }
    ]
  );
  const { public_token } = (
    await admin.query('INSERT INTO intake_links(tenant_id,form_id) VALUES($1,$2) RETURNING public_token', [
      t,
      form
    ])
  ).rows[0];
  const original = sharp.prototype.stats;
  const spy = ctx.mock.method(sharp.prototype, 'stats', async function (this: unknown) {
    await assertReleased(t);
    return original.call(this);
  });
  const result = await submitIntake(publicPool, public_token, {
    submissionKey: id(),
    version: 1,
    name: 'Photo customer',
    email: 'photo@example.test',
    summary: 'Inspection',
    address: { country: 'US', line: '1 Maple', city: 'Sample', latitude: 0, longitude: 0 },
    answers: {},
    photos: [
      {
        questionId: question,
        name: 'site.png',
        mimeType: 'image/png',
        base64:
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNgYPgPAAEDAQBdlO9aAAAAAElFTkSuQmCC'
      }
    ]
  });
  assert.ok(result.requestId);
  assert.equal(spy.mock.callCount(), 1);
});

test('website chat releases the connection during completion and replays its stored reply', async (ctx) => {
  const t = await workspace(),
    site = id(),
    sub = 'site-' + id().slice(0, 8),
    host = sub + '.' + siteSuffix();
  await admin.query(
    "INSERT INTO business_sites(tenant_id,id,subdomain,story) VALUES($1,$2,$3,'Audit site')",
    [t, site, sub]
  );
  await admin.query(
    "INSERT INTO site_releases(tenant_id,site_id,revision,state,chat_enabled) VALUES($1,$2,1,'live',true)",
    [t, site]
  );
  const { token } = await withPublishedSite(publicPool, host, openSiteChat);
  const env = {
    FSM_SITE_TEXT_PROVIDER: process.env.FSM_SITE_TEXT_PROVIDER,
    FSM_OPENAI_API_KEY: process.env.FSM_OPENAI_API_KEY
  };
  ctx.after(() => {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  process.env.FSM_SITE_TEXT_PROVIDER = 'openai';
  process.env.FSM_OPENAI_API_KEY = 'fixture';
  const rail = ctx.mock.method(globalThis, 'fetch', async () => {
    await assertReleased(t);
    return Response.json({ choices: [{ message: { content: 'Call the office.' } }] });
  });
  const input = { commandId: id(), text: 'When do you open?' };
  assert.deepEqual(await askWebsite(publicPool, host, token, input), { text: 'Call the office.' });
  assert.deepEqual(await askWebsite(publicPool, host, token, input), { text: 'Call the office.' });
  assert.equal(rail.mock.callCount(), 1);
});

test('four skipped monthly boundaries generate no charges on reactivation', async () => {
  const t = await workspace(),
    client = id(),
    offer = id();
  await admin.query("INSERT INTO clients(tenant_id,id,kind,display_name) VALUES($1,$2,'person','Member')", [
    t,
    client
  ]);
  await admin.query(
    "INSERT INTO membership_offers(tenant_id,id,code,revision,name,renewal_period,currency,fee_minor) VALUES($1,$2,'CARE',1,'Care','1 month','USD',1000)",
    [t, offer]
  );
  for (const state of ['paused', 'past_due']) {
    const membership = id();
    await admin.query(
      `WITH dates AS (SELECT (now() AT TIME ZONE timezone)::date d FROM tenants WHERE id=$1)
      INSERT INTO service_memberships(tenant_id,id,client_id,offer_id,starts_on,renews_on,auto_renew,state)
      SELECT $1,$2,$3,$4,d-interval '5 months',d-interval '4 months',true,$5 FROM dates`,
      [t, membership, client, offer, state]
    );
    const {
      rows: [resumed]
    } = await admin.query(
      `UPDATE service_memberships m SET state='active' FROM tenants n
      WHERE n.id=m.tenant_id AND m.tenant_id=$1 AND m.id=$2 RETURNING m.renews_on>(now() AT TIME ZONE n.timezone)::date future,
        m.renews_on<=((now() AT TIME ZONE n.timezone)::date+interval '1 month')::date next_period`,
      [t, membership]
    );
    assert.deepEqual(resumed, { future: true, next_period: true });
  }
  assert.equal(await drainMembershipRenewals(worker, t), 0);
  assert.equal(
    (await admin.query('SELECT FROM membership_renewal_events WHERE tenant_id=$1', [t])).rowCount,
    0
  );
});

test('one over-limit bank debit defers its schedule while another customer is invoiced and collected', async () => {
  const t = await workspace(),
    owner = id(),
    gateway = id();
  await admin.query('INSERT INTO identities(id,email) VALUES($1,$2)', [owner, owner + '@example.test']);
  await admin.query(
    "INSERT INTO members(tenant_id,id,identity_id,role_key,state,display_name) VALUES($1,$2,$2,'owner','active','Owner')",
    [t, owner]
  );
  await admin.query(
    `INSERT INTO payment_gateways(tenant_id,id,provider,country,merchant_ref,credential_ref,enabled,ach_transaction_limit_minor,ach_day_limit_minor,ach_30_day_limit_minor)
    VALUES($1,$2,'stripe_connect','US','acct_demo','simulator:wallet',true,500,1000,2000)`,
    [t, gateway]
  );
  const schedules = [];
  for (const bank of [true, false]) {
    const client = id(),
      property = id(),
      job = id(),
      method = id(),
      schedule = id();
    schedules.push(schedule);
    await admin.query(
      "INSERT INTO clients(tenant_id,id,kind,display_name) VALUES($1,$2,'person','Customer')",
      [t, client]
    );
    await admin.query(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'1 Oak Street','Sample','US')",
      [t, property, client]
    );
    await admin.query(
      `INSERT INTO jobs(tenant_id,id,job_number,client_id,property_id,title,kind,status,currency,created_by)
      VALUES($1,$2,$3,$4,$5,'Monthly service','recurring','active','USD',$6)`,
      [t, job, schedules.length, client, property, owner]
    );
    await admin.query(
      `INSERT INTO billing_schedules(tenant_id,id,job_id,mode,fixed_amount_minor,rrule,tzid,anchor_date,next_bill_at,autocollect,authorized_by)
      VALUES($1,$2,$3,'periodic',1000,'FREQ=MONTHLY;INTERVAL=1','UTC',current_date-$4::int,current_date-$4::int,true,$5)`,
      [t, schedule, job, bank ? 2 : 1, owner]
    );
    await admin.query(
      `INSERT INTO payment_methods(tenant_id,id,client_id,gateway_id,type,provider_token,mandate_ref,consented_at)
      VALUES($1,$2,$3,$4,$5,$6,'mandate',now())`,
      [t, method, client, gateway, bank ? 'us_bank_account' : 'card', 'pm_' + method.replaceAll('-', '')]
    );
    await admin.query(
      'INSERT INTO wallet_customers(tenant_id,gateway_id,client_id,customer_ref) VALUES($1,$2,$3,$4)',
      [t, gateway, client, 'cus_' + client.replaceAll('-', '')]
    );
    await admin.query(
      "INSERT INTO autopay_instructions(tenant_id,job_id,client_id,payment_method_id,state,consent_ref) VALUES($1,$2,$3,$4,'active','mandate')",
      [t, job, client, method]
    );
  }
  const poll = await drainRecurringBilling(worker, t);
  const held = (
    await admin.query(
      'SELECT billing_error,retry_at>now() deferred FROM billing_schedules WHERE tenant_id=$1 AND id=$2',
      [t, schedules[0]]
    )
  ).rows[0];
  assert.deepEqual(held, { billing_error: 'bank_debit_limit', deferred: true });
  assert.deepEqual(poll, { issuance: 'issued', collection: 'collected' });
  assert.deepEqual(
    (await admin.query('SELECT schedule_id FROM recurring_invoice_cycles WHERE tenant_id=$1', [t])).rows,
    [{ schedule_id: schedules[1] }]
  );
  assert.equal((await admin.query('SELECT FROM invoices WHERE tenant_id=$1', [t])).rowCount, 1);
});
