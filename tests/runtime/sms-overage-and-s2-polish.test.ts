import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';
import test, { type TestContext } from 'node:test';
import { parseEnv } from 'node:util';
import { Pool } from 'pg';
import { reportMeteredSmsOverage, StripeSaasBilling } from '../../packages/connectors/src/saas-billing.ts';
import { requireProductionRuntime } from '../../packages/contracts/src/production-guards.ts';
import { parseTable } from '../../packages/domains/src/crm-file-formats.ts';
import { recurringTransaction as tx } from '../../packages/domains/src/recurring-transaction.ts';
import { signatureAttribution } from '../../packages/domains/src/signature-evidence.ts';
import { drainSmsOverage } from '../../services/worker/src/sms-overage.ts';
import { salesFixture } from './fixtures/sales-lifecycle.ts';

function env(t: TestContext, name: string, value?: string) {
  const before = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  });
}

test('signature user agents preserve word boundaries, strip directional controls and retain 512 Unicode characters', () => {
  const ua = (userAgent: string) => signatureAttribution({ ipAddress: '127.0.0.1', userAgent }).userAgent;
  assert.equal(ua(' \x00Web\tBrowser\x0d\x0a/1\x7f '), 'Web Browser /1');
  assert.equal(ua('Moz\x01illa\r\nX-Injected: 1'), 'Mozilla X-Injected: 1');
  assert.equal(ua(' \u061cA\u200e\u200f\u202a\u202b\u202c\u202d\u202eB \t\u2066\u2067\u2068\u2069 \r\nC '), 'AB C');
  assert.equal(ua(' \0\t\x1f\x7f '), null);
  assert.equal(ua('🚚'.repeat(513)), '🚚'.repeat(512));
});

test('the production booking guard requires the public Turnstile key when enforcing challenges', () => {
  const production = {
    ...parseEnv(readFileSync(new URL('../../.env.example', import.meta.url), 'utf8')),
    FSM_STORAGE_ENDPOINT: 'https://s3.us-east-1.amazonaws.com', FSM_STORAGE_BUCKET: 'booking-fixture',
    FSM_STORAGE_ACCESS_KEY_ID: 'fixture-id', FSM_STORAGE_SECRET_ACCESS_KEY: 'fixture-secret',
    FSM_SECURITY_KEY: randomBytes(32).toString('base64'), FSM_COMMS_VAULT_KEY: randomBytes(32).toString('base64'),
    FSM_EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'), FSM_DEVELOPER_HOOK_KEY: randomBytes(32).toString('base64'),
    FSM_AI_HISTORY_KEY: randomBytes(32).toString('base64'), FSM_ACCOUNTING_VAULT_KEY: randomBytes(32).toString('base64'),
    FSM_HUB_MAIL_KEY: randomBytes(32).toString('hex'), FSM_STRIPE_SECRET_KEY: 'sk_test_fixture',
  };
  requireProductionRuntime(production, { role: 'api' });
  for (const siteKey of [undefined, '', '  ']) {
    assert.throws(() => requireProductionRuntime({ ...production, FSM_TURNSTILE_SECRET_KEY: 'secret',
      NEXT_PUBLIC_FSM_TURNSTILE_SITE_KEY: siteKey }, { role: 'api' }), /NEXT_PUBLIC_FSM_TURNSTILE_SITE_KEY/);
  }
  requireProductionRuntime({ ...production, FSM_TURNSTILE_SECRET_KEY: 'secret',
    NEXT_PUBLIC_FSM_TURNSTILE_SITE_KEY: 'site' }, { role: 'api' });
});

test('simulated SMS usage returns its deterministic reference without contacting Stripe', async t => {
  env(t, 'NODE_ENV', 'test');
  env(t, 'FSM_SAAS_BILLING_MODE', 'simulator');
  const transport = t.mock.fn<typeof fetch>(async () => { throw new Error('Unexpected request'); });
  const eventId = randomUUID();
  assert.deepEqual(await reportMeteredSmsOverage({
    tenantId: randomUUID(), eventId, deliveryId: randomUUID(), priceId: 'price_sms', segments: 3,
    stripeCustomerId: null, stripeSubscriptionId: null, recordedAt: new Date(),
  }, transport), { state: 'simulated', ref: 'sim-overage-' + eventId });
  assert.equal(transport.mock.callCount(), 0);
});

test('plan changes retain a separately attached SMS item when updating Crew seats', async () => {
  const config = { FSM_STRIPE_BILLING_SECRET_KEY: 'fixture', FSM_STRIPE_SMS_OVERAGE_PRICE_ID: 'price_sms',
    FSM_STRIPE_PRICE_CREW_MONTHLY: 'price_crew', FSM_STRIPE_PRICE_CREW_EXTRA_SEAT_MONTHLY: 'price_seat' };
  const connector = new StripeSaasBilling(config, async (_url, init) => {
    if (init?.method === 'GET') return Response.json({ customer: 'cus_fixture', metadata: { fsm_tenant: 'tenant' },
      items: { data: [{ id: 'si_base', price: { id: 'price_crew' }, quantity: 1 },
        { id: 'si_sms', price: { id: 'price_sms' } }, { id: 'si_extra', price: { id: 'price_seat' }, quantity: 2 }] } });
    const body = init?.body as URLSearchParams;
    assert.equal(body.get('items[1][id]'), 'si_extra');
    assert.equal(body.get('items[1][quantity]'), '3');
    assert.ok(!body.toString().includes('si_sms'));
    return Response.json({ latest_invoice: { hosted_invoice_url: 'https://example.test/invoice' } });
  });
  await connector.changeSubscription('sub_fixture', { plan: 'Crew', commitment: 'month_to_month',
    extraSeats: 3, tenantId: 'tenant', customerId: 'cus_fixture', requestKey: 'change',
    email: 'owner@example.test', successUrl: 'https://example.test', cancelUrl: 'https://example.test' });
});

test('the staff invoice upload rejects ambiguous paid dates and posts consistent partial payments', async t => {
  const { api, access, admin, t: tenantId } = await salesFixture(t);
  const upload = (body: string) => fetch(api.listeningOrigin + '/v1/invoice-imports/' + randomUUID() + '/file', {
    method: 'POST', headers: { authorization: 'Bearer ' + access, 'content-type': 'text/csv' }, body });
  const statuses = ['Sent', 'Past Due', 'Awaiting Payment', 'Payment Pending', 'past_due', 'awaiting_payment', 'payment_pending'];
  const header = 'Invoice #,Client Name,Issued Date,Total,Status,Paid Date';
  const rows = statuses.map((status, i) => 'AMB-' + i + ',Alder House,1/2/2015,100,' + status + ',1/5/2015');
  const invalid = await upload([header, ...rows].join('\n'));
  assert.equal(invalid.status, 400, await invalid.clone().text());
  assert.deepEqual(parseTable((await invalid.json()).errorReportCsv, ',').slice(1).map(row => row.slice(0, 3)),
    statuses.map((_, i) => [String(i + 2), 'status', 'Row status contradicts payment date.']));
  assert.equal((await admin.query('SELECT FROM invoices WHERE tenant_id=$1', [tenantId])).rowCount, 0);
  for (const [column, amount] of [['Amount Paid', '30'], ['Balance', '70']]) {
    const valid = await upload(header + ',' + column + '\nPART-' + amount + ',Alder House,1/2/2015,100,Past Due,1/5/2015,' + amount);
    assert.equal(valid.status, 200, await valid.text());
  }
  assert.deepEqual((await admin.query('SELECT invoice_unallocated(tenant_id,id)::text balance FROM invoices WHERE tenant_id=$1',
    [tenantId])).rows, [{ balance: '7000' }, { balance: '7000' }]);
});

test('the SMS overage worker claims, reports and settles tenant-scoped events', async suite => {
  assert.ok(process.env.FSM_TEST_DATABASE_URL);
  const connectionString = process.env.FSM_TEST_DATABASE_URL;
  const name = 'sms-overage-test-' + randomUUID();
  const admin = new Pool({ connectionString });
  const worker = new Pool({ connectionString: process.env.FSM_WORKER_DATABASE_URL ?? connectionString,
    options: '-c role=fsm_worker_runtime', application_name: name, max: 1 });
  const app = new Pool({ connectionString, options: '-c role=fsm_app_runtime' });
  suite.after(() => Promise.all([admin.end(), worker.end(), app.end()]));
  assert.equal((await worker.query('SELECT current_user')).rows[0].current_user, 'fsm_worker_runtime');
  env(suite, 'FSM_SAAS_BILLING_MODE', 'production');
  env(suite, 'FSM_STRIPE_BILLING_SECRET_KEY', 'test-key');
  env(suite, 'FSM_STRIPE_SMS_METER_EVENT_NAME', 'sms_segments');

  async function provision({ customer = true, subscription = true } = {}) {
    const tenantId = randomUUID();
    await admin.query("INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'SMS metering','US','USD')", [tenantId]);
    await admin.query("INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent,stripe_customer_id,stripe_subscription_id) VALUES($1,'Solo',1,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL),3900,$2,$3)",
      [tenantId, customer ? 'cus_' + tenantId : null, subscription ? 'sub_' + tenantId : null]);
    await admin.query("INSERT INTO communication_settings(tenant_id,company_reply_email,business_timezone,sms_segments_used,sms_overage_enabled,sms_overage_price_id) VALUES($1,'','UTC',250,true,'price_sms')",
      [tenantId]);
    return tenantId;
  }
  async function reserve(tenantId: string, segments = 3) {
    const deliveryId = randomUUID();
    await tx(worker, tenantId, async db => {
      assert.equal((await db.query('SELECT fsm.reserve_sms_segments($1,$2,$3) AS reserved',
        [tenantId, segments, deliveryId])).rows[0].reserved, true);
    });
    const row = (await admin.query("SELECT id,recorded_at FROM outbox_events WHERE tenant_id=$1 AND topic='sms.overage.recorded' AND aggregate_id=$2",
      [tenantId, deliveryId])).rows[0];
    return { eventId: String(row.id), deliveryId, timestamp: String(Math.floor(row.recorded_at.getTime() / 1000)) };
  }
  async function assertReleased() {
    assert.equal(worker.totalCount - worker.idleCount, 0);
    assert.equal((await admin.query('SELECT FROM pg_stat_activity WHERE application_name=$1 AND xact_start IS NOT NULL',
      [name])).rowCount, 0);
  }
  async function receiptCount(tenantId: string) {
    return (await admin.query("SELECT FROM consumer_receipts WHERE tenant_id=$1 AND consumer='billing.smsOverage.v1'",
      [tenantId])).rowCount;
  }
  async function assertHeld(tenantId: string, eventId: string) {
    const { rows } = await admin.query(`SELECT last_error_code, next_attempt_at='infinity' AS held,
      lease_until, dead_at, published_at, invalid_delivery_attempts FROM outbox_events WHERE tenant_id=$1 AND id=$2`,
      [tenantId, eventId]);
    assert.deepEqual(rows, [{ last_error_code: 'reconciliation_required', held: true,
      lease_until: null, dead_at: null, published_at: null, invalid_delivery_attempts: 0 }]);
    assert.equal(await receiptCount(tenantId), 0);
  }
  const due = (tenantId: string) => admin.query("UPDATE outbox_events SET next_attempt_at=now() WHERE tenant_id=$1 AND topic='sms.overage.recorded'", [tenantId]);

  await suite.test('live billing modes send the meter event over HTTP before taking a receipt', async t => {
    const requests: { method?: string; path?: string; identifier: string | null }[] = [];
    const server = createServer(async (req, res) => {
      const identifier = new URLSearchParams(await text(req)).get('identifier');
      requests.push({ method: req.method, path: req.url, identifier });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ identifier }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server[Symbol.asyncDispose]());
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const transport: typeof fetch = (input, init) => {
      const target = new URL(String(input));
      assert.equal(target.origin, 'https://api.stripe.com');
      return fetch('http://127.0.0.1:' + address.port + target.pathname + target.search, init);
    };

    for (const [nodeEnv, mode] of [
      ['production', undefined], ['production', ''], ['production', 'stripe'], ['production', 'production'],
      ['production', 'simulator'], ['test', 'stripe'], ['test', 'production'],
    ] as const) {
      await t.test(`NODE_ENV=${nodeEnv}, billing mode ${JSON.stringify(mode) ?? 'unset'}`, async modeTest => {
        env(modeTest, 'NODE_ENV', nodeEnv);
        env(modeTest, 'FSM_SAAS_BILLING_MODE', mode);
        const tenant = await provision(), event = await reserve(tenant);
        assert.equal(await drainSmsOverage(worker, tenant, transport), true);
        assert.deepEqual(requests.splice(0), [{ method: 'POST', path: '/v1/billing/meter_events', identifier: event.deliveryId }]);
        assert.equal(await receiptCount(tenant), 1);
      });
    }
  });

  await suite.test('Stripe meter calls run outside transactions, send the delta and take one receipt', async t => {
    const tenant = await provision(), other = await provision();
    await admin.query('UPDATE communication_settings SET sms_segments_used=257,sms_overage_segments_used=7 WHERE tenant_id=$1', [tenant]);
    const event = await reserve(tenant), otherEvent = await reserve(other);
    const transport = t.mock.fn<typeof fetch>(async (url, init): Promise<Response> => {
      await assertReleased();
      assert.equal(await receiptCount(tenant), 0);
      assert.equal(String(url), 'https://api.stripe.com/v1/billing/meter_events');
      assert.equal(init?.method, 'POST');
      assert.equal(new Headers(init?.headers).get('idempotency-key'), 'sms-overage:' + tenant + ':' + event.eventId);
      assert.deepEqual(Object.fromEntries(init?.body as URLSearchParams), { event_name: 'sms_segments',
        identifier: event.deliveryId, timestamp: event.timestamp, 'payload[stripe_customer_id]': 'cus_' + tenant, 'payload[value]': '3' });
      assert.equal(await drainSmsOverage(worker, tenant, transport), false);
      await admin.query('SELECT id FROM outbox_events WHERE tenant_id=$1 AND id=$2 FOR UPDATE NOWAIT', [tenant, event.eventId]);
      assert.equal(await tx(worker, other, async db => (await db.query("SELECT fsm.finish_sms_overage($1,1,'reported') AS applied",
        [event.eventId])).rows[0].applied), false);
      await assertReleased();
      return Response.json({ identifier: event.deliveryId });
    });
    assert.equal(await drainSmsOverage(worker, tenant, transport), true);
    assert.equal(await drainSmsOverage(worker, tenant, transport), false);
    assert.equal(transport.mock.callCount(), 1);
    assert.equal(await receiptCount(tenant), 1);
    assert.equal(await receiptCount(other), 0);
    assert.deepEqual((await admin.query('SELECT relay_generation::int generation,lease_until FROM outbox_events WHERE tenant_id=$1 AND id=$2',
      [other, otherEvent.eventId])).rows[0], { generation: 0, lease_until: null });
    for (const sql of ['SELECT * FROM fsm.claim_sms_overage()', "SELECT fsm.bind_sms_overage_request(gen_random_uuid(),1,repeat('a',64))",
      "SELECT fsm.finish_sms_overage(gen_random_uuid(),1,'reported')"])
      await assert.rejects(tx(app, tenant, db => db.query(sql)), { code: '42501' });
    await assert.rejects(tx(app, tenant, db => db.query(
      "INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id) VALUES($1,'sms.overage.recorded','sms_delivery',$2,1,'{}',$2)",
      [tenant, randomUUID()])), { code: '42501' });
  });

  for (const [label, eventName, subscription] of [
    ['meter without a customer', 'sms_segments', { customer: false }],
    ['legacy usage without a customer', undefined, { customer: false }],
    ['legacy usage without a subscription', undefined, { subscription: false }],
  ] as const) {
    await suite.test(`${label} is held for reconciliation without calling Stripe`, async t => {
      env(t, 'FSM_STRIPE_SMS_METER_EVENT_NAME', eventName);
      const tenant = await provision(subscription), event = await reserve(tenant);
      const transport = t.mock.fn<typeof fetch>(async () => { throw new Error('Unexpected Stripe request'); });
      assert.equal(await drainSmsOverage(worker, tenant, transport), true);
      assert.equal(await drainSmsOverage(worker, tenant, transport), false);
      assert.equal(transport.mock.callCount(), 0);
      await assertHeld(tenant, event.eventId);
    });
  }

  await suite.test('a legacy subscription missing the overage item is held after one read and no usage submission', async t => {
    env(t, 'FSM_STRIPE_SMS_METER_EVENT_NAME');
    const tenant = await provision(), event = await reserve(tenant);
    const transport = t.mock.fn<typeof fetch>(async (url, init) => {
      assert.equal(init?.method, 'GET');
      assert.equal(new URL(String(url)).pathname, '/v1/subscription_items');
      return Response.json({ has_more: false, data: [{ id: 'si_base', price: { id: 'price_base' } }] });
    });
    assert.equal(await drainSmsOverage(worker, tenant, transport), true);
    assert.equal(await drainSmsOverage(worker, tenant, transport), false);
    assert.equal(transport.mock.callCount(), 1);
    await assertHeld(tenant, event.eventId);
  });

  await suite.test('one tenant poll settles up to 20 due events and leaves the remainder for the next poll', async t => {
    const tenant = await provision();
    const deliveries = new Set<string>();
    for (let i = 0; i < 21; i++) deliveries.add((await reserve(tenant)).deliveryId);
    const transport = t.mock.fn<typeof fetch>(async (_url, init) => {
      const identifier = (init?.body as URLSearchParams).get('identifier');
      assert.ok(identifier && deliveries.delete(identifier));
      return Response.json({ identifier });
    });
    assert.equal(await drainSmsOverage(worker, tenant, transport), true);
    assert.equal(transport.mock.callCount(), 20);
    assert.equal(await receiptCount(tenant), 20);
    assert.equal(await drainSmsOverage(worker, tenant, transport), true);
    assert.equal(transport.mock.callCount(), 21);
    assert.equal(await receiptCount(tenant), 21);
    assert.equal(deliveries.size, 0);
    assert.equal(await drainSmsOverage(worker, tenant, transport), false);
  });

  await suite.test('a Stripe outage stops the batch before claiming another due event', async t => {
    const tenant = await provision();
    for (let i = 0; i < 3; i++) await reserve(tenant);
    const transport = t.mock.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
    await assert.rejects(drainSmsOverage(worker, tenant, transport), /unavailable/);
    assert.equal(transport.mock.callCount(), 1);
    assert.equal(await receiptCount(tenant), 0);
    const { rowCount } = await admin.query(`SELECT FROM outbox_events WHERE tenant_id=$1 AND topic='sms.overage.recorded'
      AND relay_generation=0 AND lease_until IS NULL AND next_attempt_at<=now()`, [tenant]);
    assert.equal(rowCount, 2);
  });

  await suite.test('503s back off exponentially and retry the same meter request', async t => {
    const tenant = await provision(), event = await reserve(tenant);
    const keys: string[] = [], bodies: string[] = [];
    const transport = t.mock.fn<typeof fetch>(async (_url, init) => {
      await assertReleased();
      keys.push(new Headers(init?.headers).get('idempotency-key')!);
      bodies.push(String(init?.body));
      return keys.length <= 2 ? new Response(null, { status: 503 }) : Response.json({ identifier: event.deliveryId });
    });
    for (const seconds of [2, 4]) {
      const before = (await admin.query('SELECT clock_timestamp() AS at')).rows[0].at;
      await assert.rejects(drainSmsOverage(worker, tenant, transport), /unavailable/);
      const { rows: [row] } = await admin.query("SELECT attempt_count,invalid_delivery_attempts,lease_until,dead_at,next_attempt_at,clock_timestamp() AS after FROM outbox_events WHERE tenant_id=$1 AND id=$2", [tenant, event.eventId]);
      assert.equal(row.attempt_count, seconds === 2 ? 1 : 2);
      assert.equal(row.invalid_delivery_attempts, 0);
      assert.equal(row.lease_until, null);
      assert.equal(row.dead_at, null);
      assert.ok(row.next_attempt_at.getTime() >= before.getTime() + seconds * 1000);
      assert.ok(row.next_attempt_at.getTime() <= row.after.getTime() + seconds * 1000);
      assert.equal(await drainSmsOverage(worker, tenant, transport), false);
      assert.equal(await receiptCount(tenant), 0);
      await due(tenant);
    }
    assert.equal(await drainSmsOverage(worker, tenant, transport), true);
    assert.equal(transport.mock.callCount(), 3);
    assert.equal(new Set(keys).size, 1);
    assert.equal(new Set(bodies).size, 1);
    assert.equal(await receiptCount(tenant), 1);
  });

  await suite.test('legacy increments the matching subscription item once after an ambiguous response', async t => {
    env(t, 'FSM_STRIPE_SMS_METER_EVENT_NAME');
    const tenant = await provision(), event = await reserve(tenant);
    const applied = new Set<string>();
    const transport = t.mock.fn<typeof fetch>(async (url, init) => {
      await assertReleased();
      const target = new URL(String(url)), headers = new Headers(init?.headers);
      assert.equal(headers.get('stripe-version'), '2025-02-24.acacia');
      if (init?.method === 'GET') {
        assert.equal(target.pathname, '/v1/subscription_items');
        assert.equal(target.searchParams.get('subscription'), 'sub_' + tenant);
        return Response.json({ has_more: false, data: [{ id: 'si_plan', price: { id: 'price_plan' } },
          { id: 'si_sms', price: { id: 'price_sms' } }] });
      }
      assert.equal(target.pathname, '/v1/subscription_items/si_sms/usage_records');
      assert.equal(init?.method, 'POST');
      assert.equal(headers.get('idempotency-key'), 'sms-overage:' + event.eventId);
      assert.deepEqual(Object.fromEntries(init?.body as URLSearchParams),
        { quantity: '3', action: 'increment', timestamp: event.timestamp });
      if (!applied.size) {
        applied.add(headers.get('idempotency-key')!);
        throw new Error('Connection lost after acceptance');
      }
      assert.ok(applied.has(headers.get('idempotency-key')!));
      return Response.json({ id: 'usage_sms' });
    });
    await assert.rejects(drainSmsOverage(worker, tenant, transport), /unavailable/);
    await due(tenant);
    assert.equal(await drainSmsOverage(worker, tenant, transport), true);
    assert.equal(await drainSmsOverage(worker, tenant, transport), false);
    assert.equal(transport.mock.callCount(), 4);
    assert.equal(applied.size, 1);
    assert.equal(await receiptCount(tenant), 1);
  });

  await suite.test('changing billing rails after an ambiguous meter submission cannot charge the delivery twice', async t => {
    const tenant = await provision();
    await reserve(tenant);
    await assert.rejects(drainSmsOverage(worker, tenant, async () => new Response(null, { status: 503 })), /unavailable/);
    env(t, 'FSM_STRIPE_SMS_METER_EVENT_NAME');
    await due(tenant);
    const transport = t.mock.fn<typeof fetch>(async (_url, init) => {
      await assertReleased();
      assert.equal(init?.method, 'GET');
      return Response.json({ has_more: false, data: [{ id: 'si_sms', price: { id: 'price_sms' } }] });
    });
    assert.equal(await drainSmsOverage(worker, tenant, transport), true);
    assert.equal(transport.mock.callCount(), 1);
    assert.equal(await receiptCount(tenant), 0);
    assert.equal((await admin.query('SELECT last_error_code FROM outbox_events WHERE tenant_id=$1', [tenant])).rows[0].last_error_code,
      'reconciliation_required');
  });

  await suite.test('locked events are skipped and stale lease owners cannot settle a replacement claim', async () => {
    const tenant = await provision(), event = await reserve(tenant);
    await tx(admin, tenant, async db => {
      await db.query('SELECT FROM outbox_events WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [tenant, event.eventId]);
      assert.equal(await drainSmsOverage(worker, tenant, async () => { throw new Error('Locked event was submitted'); }), false);
    });
    const claim = () => tx(worker, tenant, async db => (await db.query('SELECT * FROM fsm.claim_sms_overage()')).rows[0]);
    const first = await claim();
    await admin.query("UPDATE outbox_events SET lease_until=now()-interval '1 second' WHERE tenant_id=$1", [tenant]);
    const next = await claim();
    const finish = (generation: string) => tx(worker, tenant, async db =>
      (await db.query("SELECT fsm.finish_sms_overage($1,$2,'reported') AS applied", [event.eventId, generation])).rows[0].applied);
    assert.equal(await finish(first.generation), false);
    assert.equal(await receiptCount(tenant), 0);
    assert.equal(await finish(next.generation), true);
    assert.equal(await receiptCount(tenant), 1);
  });

  await suite.test('transient failures preserve the permanent rejection budget and expired ambiguous events await reconciliation', async t => {
    const tenant = await provision(), event = await reserve(tenant);
    const transient = t.mock.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
    await admin.query('UPDATE outbox_events SET attempt_count=8 WHERE tenant_id=$1', [tenant]);
    await assert.rejects(drainSmsOverage(worker, tenant, transient), /unavailable/);
    const reject = t.mock.fn<typeof fetch>(async () => new Response(null, { status: 400 }));
    for (let i = 1; i <= 8; i++) {
      await due(tenant);
      assert.equal(await drainSmsOverage(worker, tenant, reject), true);
      const { rows: [row] } = await admin.query('SELECT invalid_delivery_attempts,dead_at IS NOT NULL AS dead FROM outbox_events WHERE tenant_id=$1 AND id=$2',
        [tenant, event.eventId]);
      assert.deepEqual(row, { invalid_delivery_attempts: i, dead: i === 8 });
    }
    assert.equal(await drainSmsOverage(worker, tenant, reject), false);
    assert.equal(await receiptCount(tenant), 0);

    const old = await provision();
    await reserve(old);
    await assert.rejects(drainSmsOverage(worker, old, transient), /unavailable/);
    await admin.query("UPDATE outbox_events SET sms_overage_first_attempt_at=now()-interval '25 hours',next_attempt_at=now() WHERE tenant_id=$1", [old]);
    assert.equal(await drainSmsOverage(worker, old, transient), true);
    assert.equal(await drainSmsOverage(worker, old, transient), false);
    assert.equal(transient.mock.callCount(), 2);
    assert.deepEqual((await admin.query("SELECT last_error_code,dead_at,next_attempt_at='infinity' AS held FROM outbox_events WHERE tenant_id=$1",
      [old])).rows[0], { last_error_code: 'reconciliation_required', dead_at: null, held: true });
    assert.equal(await receiptCount(old), 0);
  });
});
