import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import test from 'node:test';
import { createRequire } from 'node:module';
import { Pool } from 'pg';
import {
  billingMode,
  LocalSimulatorSaasBilling,
  StripeSaasBilling,
  verifyBillingWebhook,
} from '../../packages/connectors/src/saas-billing.ts';
import { authenticate } from '../../packages/domains/src/identity.ts';
import { changeCommercialAccount, commercialAccount, signupWorkspace } from '../../packages/domains/src/commercial.ts';
import { createPeriod, payrollSummary, preparePeriod, setOvertimeRule } from '../../packages/domains/src/workforce-payroll.ts';
import { drainQboPayroll, exportQboPayroll } from '../../packages/domains/src/workforce-qbo.ts';
import { deliverProfitMail, runScheduledDigest } from '../../packages/domains/src/workforce-costs.ts';
import { withStaffContext } from '../../services/api/src/staff-context.ts';
import { authorize } from '../../packages/policy/src/index.ts';
import { inTenant } from '../../packages/domains/src/developer-oauth.ts';
import { registerBillingAndSignup } from '../../services/api/src/billing-signup.ts';

for (const plan of ['Solo', 'Crew'] as const) {
  test(`PG16 ${plan} supports double time, QBO payroll export and scheduled profit email`, {
    skip: !process.env.FSM_TEST_DATABASE_URL,
  }, async (t) => {
    const connectionString = process.env.FSM_TEST_DATABASE_URL;
    const admin = new Pool({ connectionString });
    const app = new Pool({ connectionString, options: '-c role=fsm_app_runtime' });
    const worker = new Pool({ connectionString, options: '-c role=fsm_worker_runtime' });
    const identity = new Pool({ connectionString, options: '-c role=fsm_identity_runtime' });
    t.after(() => Promise.all([admin.end(), app.end(), worker.end(), identity.end()]));
    const email = randomUUID() + '@example.test';
    const { tenantId, memberId, accessToken } = await signupWorkspace(identity, {
      businessName: 'Payroll test', ownerName: 'Owner', email, plan, password: randomUUID(), timezone: 'UTC',
    });
    const actor = await authenticate(identity, accessToken);
    const connectionId = randomUUID(), jobId = randomUUID();
    await inTenant(admin, tenantId, async (db) => {
      await db.query(`WITH client AS (
        INSERT INTO clients(tenant_id,display_name,kind) VALUES($1,'Client','person') RETURNING id
      ), property AS (
        INSERT INTO properties(tenant_id,client_id,address_line,city,country_code)
        SELECT $1,id,'10 Oak St','Boston','US' FROM client RETURNING id,client_id
      ) INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,job_type,title,status,currency)
        SELECT $1,$2,client_id,id,1,'one_off','install','Installation','active','USD' FROM property`, [tenantId, jobId]);
      await db.query(`INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor)
        VALUES($1,$2,0,'Installation',1,10000,8000)`, [tenantId, jobId]);
      await db.query(`INSERT INTO profit_thresholds(tenant_id,scope,margin_basis_points) VALUES($1,'account',5000)`, [tenantId]);
      await db.query(`WITH category AS (
        INSERT INTO time_categories(tenant_id,code,label,is_payable) VALUES($1,'general','General',true) RETURNING id
      ) INSERT INTO time_entries(tenant_id,member_id,category_id,label_snapshot,is_payable,source,started_at,ended_at,
        frozen_hourly_minor,currency,approved_by,approved_at)
        SELECT $1,$2,id,'General',true,'manual','2026-11-02 08:00Z','2026-11-02 18:00Z',2000,'USD',$2,now() FROM category`,
        [tenantId, memberId]);
      await db.query(`INSERT INTO accounting_connections(tenant_id,id,provider,account_ref,credential_ref,country,profile,sync_on,payroll_enabled)
        VALUES($1,$2,'qbo',$3,'simulator:qbo-payroll','US','current','creation',true)`, [tenantId, connectionId, connectionId]);
      await db.query(`INSERT INTO accounting_mappings(tenant_id,connection_id,entity_type,local_id,external_id,verified_employee_name)
        VALUES($1,$2,'employee',$3,'001','Owner')`, [tenantId, connectionId, memberId]);
    });
    await withStaffContext({ appPool: app, actor, transport: 'authenticated_service' }, true, async (db, policy) => {
      const ctx = { actor, policy };
      await setOvertimeRule(db, ctx, { commandId: randomUUID(), effectiveOn: '2026-11-02', weekStart: 1,
        dailyMinutes: 480, doubleMinutes: 540, seventhDay: false });
      const { id: periodId } = await createPeriod(db, ctx, { commandId: randomUUID(), start: '2026-11-02', cadence: 'weekly' });
      const summary = await payrollSummary(db, ctx, periodId);
      assert.equal(summary.time[0].doubleSeconds, 3600);
      const confirmed = await preparePeriod(db, ctx, { commandId: randomUUID(), periodId });
      assert.equal(confirmed.time[0].doubleSeconds, 3600);
      const exported = await exportQboPayroll(db, ctx, { commandId: randomUUID(), periodId, connectionId });
      assert.equal(exported.queued, 1);
    });
    await inTenant(worker, tenantId, async (db) => {
      assert.equal(await drainQboPayroll(db, tenantId), true);
      assert.equal(await runScheduledDigest(db, tenantId, new Date('2026-11-02T18:00:00Z')), true);
      assert.equal(await deliverProfitMail(db, tenantId), true);
    });
    assert.deepEqual((await admin.query('SELECT status FROM payroll_exports WHERE tenant_id=$1', [tenantId])).rows,
      [{ status: 'sent' }]);
    assert.deepEqual((await admin.query('SELECT recipient FROM workforce_mailbox WHERE tenant_id=$1', [tenantId])).rows,
      [{ recipient: email }]);
  });
}

// Fastify belongs to the API workspace. Exercise the installed wire parser and schema compiler.
const Fastify = createRequire(new URL('../../services/api/package.json', import.meta.url))('fastify') as (
  options: object
) => Parameters<typeof registerBillingAndSignup>[0];

const prices = {
  FSM_STRIPE_PRICE_SOLO_MONTHLY: 'price_sm',
  FSM_STRIPE_PRICE_SOLO_ANNUAL: 'price_sa',
  FSM_STRIPE_PRICE_CREW_MONTHLY: 'price_cm',
  FSM_STRIPE_PRICE_CREW_ANNUAL: 'price_ca',
  FSM_STRIPE_PRICE_CREW_EXTRA_SEAT_MONTHLY: 'price_em',
  FSM_STRIPE_PRICE_CREW_EXTRA_SEAT_ANNUAL: 'price_ea',
};
const signed = (body: string, secret: string, t = Math.floor(Date.now() / 1000)) =>
  't=' +
  t +
  ',v1=' +
  createHmac('sha256', secret)
    .update(t + '.' + body)
    .digest('hex');

test('Stripe production mode, checkout line items, recurring metadata and billing portal', async () => {
  assert.equal(billingMode({ NODE_ENV: 'production', FSM_SAAS_BILLING_MODE: 'simulator' }), 'stripe');
  assert.throws(() => new LocalSimulatorSaasBilling({ NODE_ENV: 'production' }));
  assert.equal(billingMode({}), 'simulator');
  assert.equal(billingMode({ FSM_SAAS_BILLING_MODE: 'stripe' }), 'stripe');
  const calls: { url: string; form: URLSearchParams }[] = [];
  const stripe = new StripeSaasBilling(
    { ...prices, FSM_STRIPE_BILLING_SECRET_KEY: 'test' },
    async (url, init) => {
      assert.equal(init?.method, 'POST');
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer test');
      calls.push({ url: String(url), form: new URLSearchParams(String(init.body)) });
      return Response.json({ id: 'cs_test', url: 'https://billing.example.test/session' });
    }
  );
  for (const plan of ['Solo', 'Crew'] as const)
    for (const commitment of ['month_to_month', 'annual_prepaid'] as const) {
      const extraSeats = plan === 'Crew' ? 7 : 0;
      const input = {
        tenantId: 'tenant',
        email: 'owner@example.test',
        plan,
        commitment,
        extraSeats,
        successUrl: 'https://staff.example.test/success',
        cancelUrl: 'https://staff.example.test/cancel',
      };
      const result = await stripe.createCheckoutSession(input);
      assert.equal(result.sessionId, 'cs_test');
      const { url, form } = calls.at(-1)!;
      assert.equal(url, 'https://api.stripe.com/v1/checkout/sessions');
      const metadata = {
        fsm_tenant: 'tenant',
        fsm_plan: plan,
        fsm_commitment: commitment,
        fsm_extra_seats: String(extraSeats),
      };
      const expected: Record<string, string> = {
        mode: 'subscription',
        client_reference_id: 'tenant',
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
        customer_email: input.email,
        'line_items[0][price]':
          'price_' + (plan === 'Crew' ? 'c' : 's') + (commitment === 'annual_prepaid' ? 'a' : 'm'),
        'line_items[0][quantity]': '1',
      };
      for (const [k, v] of Object.entries(metadata)) {
        expected['metadata[' + k + ']'] = v;
        expected['subscription_data[metadata][' + k + ']'] = v;
      }
      if (extraSeats) {
        expected['line_items[1][price]'] = commitment === 'annual_prepaid' ? 'price_ea' : 'price_em';
        expected['line_items[1][quantity]'] = '7';
      }
      assert.deepEqual(Object.fromEntries(form), expected);
      await assert.rejects(stripe.createCheckoutSession({ ...input, extraSeats: 11 }));
    }
  await stripe.createBillingPortalSession({
    customerId: 'cus_test',
    returnUrl: 'https://staff.example.test',
  });
  assert.equal(calls.at(-1)?.url, 'https://api.stripe.com/v1/billing_portal/sessions');
  assert.deepEqual(Object.fromEntries(calls.at(-1)!.form), {
    customer: 'cus_test',
    return_url: 'https://staff.example.test',
  });
});

test('paid seat amendments reuse the subscription and defer changes until Stripe collects the invoice', async () => {
  const requests: URLSearchParams[] = [];
  const stripe = new StripeSaasBilling(
    { ...prices, FSM_STRIPE_BILLING_SECRET_KEY: 'test' },
    async (url, options) => {
      assert.equal(String(url), 'https://api.stripe.com/v1/subscriptions/sub_live');
      if (options?.method === 'GET')
        return Response.json({
          id: 'sub_live',
          customer: 'cus_live',
          metadata: { fsm_tenant: 'workspace' },
          items: {
            data: [
              { id: 'si_base', price: { id: 'price_cm' }, quantity: 1 },
              { id: 'si_extra', price: { id: 'price_em' }, quantity: 2 },
            ],
          },
        });
      requests.push(new URLSearchParams(String(options?.body)));
      return Response.json({ latest_invoice: { hosted_invoice_url: 'https://invoice.stripe.com/test' } });
    }
  );
  const result = await stripe.changeSubscription('sub_live', {
    tenantId: 'workspace',
    customerId: 'cus_live',
    email: 'owner@example.test',
    plan: 'Solo',
    extraSeats: 0,
    commitment: 'annual_prepaid',
    successUrl: 'https://staff.example.test',
    cancelUrl: 'https://staff.example.test',
  });
  assert.equal(result.url, 'https://invoice.stripe.com/test');
  assert.deepEqual(Object.fromEntries(requests[0]), {
    payment_behavior: 'pending_if_incomplete',
    proration_behavior: 'always_invoice',
    'expand[]': 'latest_invoice',
    'items[0][id]': 'si_base',
    'items[0][price]': 'price_sa',
    'items[0][quantity]': '1',
    'items[1][id]': 'si_extra',
    'items[1][deleted]': 'true',
  });
});

test('billing webhook verifies raw bytes, key rotation and 300-second timestamp tolerance', () => {
  const secret = randomUUID(),
    raw = '{ "x": 2 }';
  assert(verifyBillingWebhook(Buffer.from(raw), signed(raw, secret) + ',v1=' + '0'.repeat(64), secret));
  assert(!verifyBillingWebhook('{"x":2}', signed(raw, secret), secret));
  assert(!verifyBillingWebhook(raw, signed(raw, secret, Math.floor(Date.now() / 1000) - 301), secret));
  assert(!verifyBillingWebhook(raw, signed(raw, secret, Math.floor(Date.now() / 1000) + 305), secret));
  assert(!verifyBillingWebhook(raw, 't=1,v1=invalid', secret));
});

test('wire rejects invalid signup, missing sessions and unsigned webhooks before accessing the DB', async (t) => {
  const pool = new Pool(),
    app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  registerBillingAndSignup(app, pool, pool, pool);
  const previous = process.env.FSM_STRIPE_BILLING_WEBHOOK_SECRET;
  process.env.FSM_STRIPE_BILLING_WEBHOOK_SECRET = randomUUID();
  t.after(async () => {
    if (previous === undefined) delete process.env.FSM_STRIPE_BILLING_WEBHOOK_SECRET;
    else process.env.FSM_STRIPE_BILLING_WEBHOOK_SECRET = previous;
    await app.close();
    await pool.end();
  });
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload });
  assert.equal((await post('/webhooks/stripe/billing', {})).statusCode, 403);
  const malformed = '{';
  const badJson = await app.inject({ method: 'POST', url: '/webhooks/stripe/billing', payload: malformed,
    headers: { 'content-type': 'application/json', 'stripe-signature': signed(malformed, process.env.FSM_STRIPE_BILLING_WEBHOOK_SECRET) } });
  assert.equal(badJson.statusCode, 400);
  delete process.env.FSM_STRIPE_BILLING_WEBHOOK_SECRET;
  assert.equal((await post('/webhooks/stripe/billing', {})).statusCode, 503);
  assert.equal((await post('/v1/billing/portal', {})).statusCode, 401);
  assert.equal((await post('/v1/session/signup', { email: 'bad', plan: 'Plus' })).statusCode, 400);
  const base = {
    businessName: 'Roofing',
    ownerName: 'Owner',
    email: 'owner@example.test',
    password: 'this is a long test password',
    plan: 'Solo',
  };
  for (const invalid of [{ state: 'paid' }, { password: 'short' }, { plan: 'Custom' }, { country: 'GB' }])
    assert.equal((await post('/v1/session/signup', { ...base, ...invalid })).statusCode, 400);
});

test(
  'PG16 signup, owner billing, checkout confirmation, invoice failure and replayed changes',
  {
    skip: !process.env.FSM_TEST_DATABASE_URL,
  },
  async (t) => {
    const connectionString = process.env.FSM_TEST_DATABASE_URL;
    const admin = new Pool({ connectionString }),
      pool = new Pool({ connectionString, options: '-c role=fsm_app_runtime' }),
      identity = new Pool({ connectionString, options: '-c role=fsm_identity_runtime' });
    const app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
    registerBillingAndSignup(app, pool, identity, pool);
    const secret = randomUUID();
    const config = {
      ...prices,
      FSM_SAAS_BILLING_MODE: 'stripe',
      FSM_STRIPE_BILLING_WEBHOOK_SECRET: secret,
      FSM_STRIPE_BILLING_SECRET_KEY: 'test',
    };
    const before = new Map(Object.keys(config).map((k) => [k, process.env[k]]));
    Object.assign(process.env, config);
    t.after(async () => {
      await app.close();
      await Promise.all([admin.end(), pool.end(), identity.end()]);
      for (const [k, v] of before)
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    });
    const sourceIp = '2001:db8:' + randomUUID().slice(0, 8).match(/.{4}/g)!.join(':') + '::1';
    const post = (url: string, payload: object, bearer?: string) =>
      app.inject({
        method: 'POST',
        remoteAddress: sourceIp,
        url,
        payload,
        headers: bearer ? { authorization: 'Bearer ' + bearer } : {},
      });
    const signup = (plan: string, email: string) =>
      post('/v1/session/signup', {
        businessName: 'Field service',
        ownerName: 'Owner',
        email,
        password: 'test password of sufficient length',
        plan,
        country: 'CA',
        timezone: 'America/Toronto',
      });
    const email = randomUUID() + '@example.test';
    const response = await signup('Solo', email);
    assert.equal(response.statusCode, 201, response.body);
    const { tenantId, memberId, accessToken, expiresAt, trialEndsAt } = response.json();
    const actor = await authenticate(identity, accessToken);
    assert.equal(actor.tenantId, tenantId);
    assert.equal(actor.memberId, memberId);
    assert.equal(actor.roleKey, 'owner');
    assert.match(accessToken, /^fs1\.[a-f\d-]{36}\.[\w-]{43}$/);
    assert(Math.abs(Date.parse(expiresAt) - Date.now() - 3600000) < 30000);
    const dup = await signup('Crew', email.toUpperCase());
    assert.equal(dup.statusCode, 409, dup.body);
    assert.equal(dup.json().error.code, 'CONFLICT');
    const crew = await signup('Crew', randomUUID() + '@example.test');
    assert.equal(crew.statusCode, 201, crew.body);
    for (let attempt = 4; attempt <= 5; attempt++)
      assert.equal((await signup('Solo', email)).statusCode, 409);
    const limited = await signup('Solo', email);
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.json().error.code, 'RATE_LIMITED');
    assert(Number(limited.headers['retry-after']) > 0);
    const read = async (tenant = tenantId) =>
      (
        await admin.query(
          `SELECT *,upper(valid_during)-lower(valid_during) AS duration,
    upper(valid_during) AS trial_end FROM subscriptions WHERE tenant_id=$1 ORDER BY lower(valid_during) DESC`,
          [tenant]
        )
      ).rows;
    const [trial] = await read(),
      [crewTrial] = await read(crew.json().tenantId);
    assert.deepEqual(
      [
        trial.plan,
        trial.state,
        trial.duration.days,
        trial.trial_end.toISOString(),
        trial.included_seats,
        trial.regular_monthly_equivalent,
      ],
      ['Solo', 'trial', 14, trialEndsAt, 1, 3900]
    );
    assert.deepEqual(
      [crewTrial.plan, crewTrial.included_seats, crewTrial.extra_seat_unit_amount],
      ['Crew', 10, 1000]
    );
    const crewTenant = crew.json().tenantId;
    const staff = await admin.query(
      `WITH person AS (INSERT INTO identities(email) VALUES($2) RETURNING id)
    INSERT INTO members(tenant_id,identity_id,display_name,role_key,state) SELECT $1,id,'Staff','admin','active'
    FROM person RETURNING id`,
      [crewTenant, randomUUID() + '@example.test']
    );
    const staffBearer = 'fs1.' + crewTenant + '.' + Buffer.alloc(32, 7).toString('base64url');
    await admin.query(
      `INSERT INTO access_sessions(tenant_id,member_id,access_digest,device_ref,generation,authenticated_at,expires_at)
    VALUES($1,$2,digest($3,'sha256'),'test',1,now(),now()+interval '1 hour')`,
      [crewTenant, staff.rows[0].id, staffBearer]
    );
    for (const route of ['checkout', 'portal']) {
      const denied = await post(
        '/v1/billing/' + route,
        route === 'portal' ? {} : { plan: 'Crew', commitment: 'month_to_month', extraSeats: 0 },
        staffBearer
      );
      assert.equal(denied.statusCode, 403, denied.body);
    }
    const tooSmall = await post(
      '/v1/billing/checkout',
      { plan: 'Solo', commitment: 'month_to_month', extraSeats: 0 },
      crew.json().accessToken
    );
    assert.equal(tooSmall.statusCode, 400, tooSmall.body);
    await inTenant(pool, tenantId, async (db) => {
      const acct = await commercialAccount(db, actor);
      assert.equal(acct.rates.find((r: { plan: string }) => r.plan === 'Crew').annual_prepaid, 8200);
      await assert.rejects(
        changeCommercialAccount(db, actor, {
          requestId: randomUUID(),
          expectedVersion: acct.version,
          plan: 'Crew',
          commitment: 'month_to_month',
          includedSeats: 10,
        }),
        { code: 'FORBIDDEN' }
      );
      assert.deepEqual(
        (
          await db.query(
            'SELECT fsm.custom_fields_enabled($1) AS fields,fsm.auto_checklist_access($1) AS lists',
            [tenantId]
          )
        ).rows[0],
        { fields: true, lists: true }
      );
    });
    const id = randomUUID(),
      customer = 'cus_' + id,
      subscription = 'sub_' + id,
      checkout = 'cs_' + id;
    let status = 'active',
      invoiceStatus = 'open',
      extra = 0,
      annual = false;
    const metadata = {
      fsm_tenant: tenantId,
      fsm_plan: 'Solo',
      fsm_commitment: 'month_to_month',
      fsm_extra_seats: '0',
    };
    t.mock.method(globalThis, 'fetch', async (url: URL | string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === '/v1/checkout/sessions')
        return Response.json({ id: checkout, url: 'https://checkout.stripe.com/test' });
      if (path === '/v1/checkout/sessions/' + checkout) return Response.json({ status: 'open' });
      if (path === '/v1/billing_portal/sessions')
        return Response.json({ url: 'https://billing.stripe.com/test' });
      assert.equal(path, '/v1/subscriptions/' + subscription);
      assert.equal(init?.method, 'GET');
      return Response.json({
        id: subscription,
        customer,
        status,
        latest_invoice: {status: invoiceStatus},
        metadata,
        items: {
          data: [
            { id: 'si_base', price: { id: annual ? 'price_ca' : 'price_sm' }, quantity: 1 },
            ...(extra ? [{ id: 'si_extra', price: { id: 'price_ea' }, quantity: extra }] : []),
          ],
        },
      });
    });
    const select = { plan: 'Solo', commitment: 'month_to_month', extraSeats: 0 };
    assert.equal(
      (await post('/v1/billing/checkout', { ...select, extraSeats: 1 }, accessToken)).statusCode,
      400
    );
    const session = await post('/v1/billing/checkout', select, accessToken);
    assert.equal(session.statusCode, 200, session.body);
    assert.equal(session.json().sessionId, checkout);
    assert.equal((await post('/v1/billing/checkout', select, accessToken)).json().sessionId, checkout);
    assert.equal((await read())[0].state, 'trial');
    const webhook = async (type: string, object: object, ignored = false) => {
      const raw = JSON.stringify({ id: 'evt_' + randomUUID(), type, data: { object } });
      const result = await app.inject({
        method: 'POST',
        url: '/webhooks/stripe/billing',
        payload: raw,
        headers: { 'content-type': 'application/json', 'stripe-signature': signed(raw, secret) },
      });
      assert.equal(result.statusCode, 200, result.body);
      assert.deepEqual(result.json(), ignored ? { received: true, ignored: true } : { received: true });
    };
    const completion = { id: checkout, client_reference_id: tenantId, metadata, customer, subscription };
    await webhook('checkout.session.completed', { ...completion, id: 'cs_unrelated' });
    assert.equal((await read()).length, 1);
    await webhook('checkout.session.completed', completion);
    assert.equal((await read())[0].state,'trial');
    invoiceStatus = 'paid';
    await webhook('checkout.session.completed', completion);
    await webhook('invoice.paid',{id:'in_initial',customer,subscription});
    const paid = await read();
    assert.equal(paid.length, 2);
    assert.deepEqual(
      [paid[0].state, paid[0].stripe_customer_id, paid[0].stripe_subscription_id, paid[0].billing_status],
      ['paid', customer, subscription, 'active']
    );
    assert.equal(
      (await post('/v1/billing/portal', {}, accessToken)).json().portalUrl,
      'https://billing.stripe.com/test'
    );
    extra = 8;
    annual = true;
    const updated = { id: subscription, customer, metadata };
    const crewBefore = await read(crewTenant);
    await webhook('customer.subscription.updated', { ...updated, metadata: { ...metadata, fsm_tenant: crewTenant } }, true);
    await webhook('checkout.session.completed', { ...completion, client_reference_id: crewTenant }, true);
    metadata.fsm_tenant = crewTenant;
    await webhook('invoice.paid', { subscription, customer }, true);
    metadata.fsm_tenant = tenantId;
    extra = 11;
    await webhook('customer.subscription.updated', updated, true);
    assert.deepEqual(await read(), paid);
    assert.deepEqual(await read(crewTenant), crewBefore);
    extra = 8;
    await webhook('customer.subscription.updated', updated);
    const [changed] = await read();
    assert.deepEqual(
      [changed.plan, changed.extra_seats, changed.regular_monthly_equivalent, changed.stripe_price_id],
      ['Crew', 8, 8200, 'price_ca']
    );
    assert.equal(
      (await admin.query('SELECT storage_quota_bytes FROM tenants WHERE id=$1', [tenantId])).rows[0]
        .storage_quota_bytes,
      String(25 * 2 ** 30)
    );
    status = 'past_due';
    invoiceStatus = 'open';
    await webhook('invoice.payment_failed', {
      id: 'in_fixture',
      customer,
      parent: { subscription_details: { subscription } },
    });
    const [overdue] = await read();
    assert.deepEqual([overdue.id, overdue.state, overdue.billing_status], [changed.id, 'paid', 'past_due']);
    const canReadJobs = () => withStaffContext(
      { appPool: pool, actor, transport: 'authenticated_service' }, false, async (_db, policy) =>
        authorize(policy, { featureId: 'OPS059', operation: 'read', surface: 'api',
          target: { tenantId, id: tenantId, collection: true } }).allowed
    );
    assert.equal(await canReadJobs(), true);
    // Terms written under the previous dunning behavior recover on the next Stripe update.
    await admin.query("UPDATE subscriptions SET state='ended' WHERE tenant_id=$1 AND id=$2", [tenantId, overdue.id]);
    await webhook('customer.subscription.updated', updated);
    assert.equal(await canReadJobs(), true);
    status = 'active';
    invoiceStatus = 'paid';
    await webhook('invoice.paid', { subscription, customer });
    assert.equal((await read())[0].billing_status, 'active');
    status = 'unpaid';
    await webhook('customer.subscription.updated', updated);
    assert.equal(await canReadJobs(), false);
    status = 'active';
    await webhook('invoice.paid', { subscription, customer });
    assert.equal(await canReadJobs(), true);
    status = 'past_due';
    await webhook('customer.subscription.updated', updated);
    await webhook('customer.subscription.deleted', updated);
    const ended = await read();
    assert.deepEqual([ended[0].state, ended[0].billing_status], ['ended', 'canceled']);
    assert.equal(await canReadJobs(), false);
    status = 'canceled';
    await webhook('customer.subscription.deleted', updated);
    await webhook('checkout.session.completed', completion);
    assert.equal((await read()).length, ended.length);
    await admin.query(
      "UPDATE subscriptions SET valid_during=tstzrange(now()-interval '15 days',now()-interval '1 day','[)') WHERE tenant_id=$1",
      [crewTenant]
    );
    process.env.FSM_SAAS_BILLING_MODE = 'simulator';
    const reactivated = await post(
      '/v1/billing/checkout',
      { plan: 'Crew', commitment: 'annual_prepaid', extraSeats: 10 },
      crew.json().accessToken
    );
    assert.equal(reactivated.statusCode, 200, reactivated.body);
    const [reactivatedTerm] = await read(crewTenant);
    assert.deepEqual(
      [reactivatedTerm.state, reactivatedTerm.included_seats, reactivatedTerm.extra_seats],
      ['paid', 10, 10]
    );
  }
);
