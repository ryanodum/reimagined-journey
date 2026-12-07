import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { before, after, describe, it } from 'node:test';
import { Pool, type PoolClient } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { exchangeHubLink, requestHubLogin, startHubPreview } from '../../packages/domains/src/client-hub.ts';
import { drainWalletDetachment } from '../../packages/domains/src/wallet.ts';
import { walletRail } from '../../packages/connectors/src/wallet.ts';

describe('Verified customer wallet over HTTP', () => {
  const t = randomUUID(),
    g = randomUUID(),
    owner = { tenantId: t, memberId: randomUUID(), sessionId: randomUUID() };
  const client = randomUUID(),
    other = randomUUID(),
    contact = randomUUID(),
    ownerIdentity = randomUUID();
  let api: Awaited<ReturnType<typeof buildServer>>,
    db: Pool,
    admin: Pool,
    identity: Pool,
    worker: Pool,
    session: string,
    otherSession: string,
    preview: string;
  const url = '/hub/wallet';
  async function login(cid: string, contactId: string) {
    const mail = contactId + '@example.test';
    await admin.query(
      "INSERT INTO clients(tenant_id,id,kind,display_name) VALUES($1,$2,'person','Customer')",
      [t, cid]
    );
    await admin.query(
      "INSERT INTO contacts(tenant_id,id,client_id,display_name,hub_access) VALUES($1,$2,$3,'Customer',true)",
      [t, contactId, cid]
    );
    await admin.query(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)",
      [t, contactId, mail]
    );
    await requestHubLogin(db, { tenantId: t, email: mail });
    const delivery = (
      await admin.query(
        'SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2',
        [t, mail]
      )
    ).rows[0];
    const proof = /#verify=([^\s]+)/.exec(delivery.body_text)?.[1];
    assert.ok(proof);
    return (await exchangeHubLink(db, proof)).sessionToken;
  }
  async function get(token = session) {
    return api.inject({ method: 'GET', url, headers: { authorization: 'Bearer ' + token } });
  }
  async function post(action: string, payload: Record<string, unknown>, token = session) {
    return api.inject({
      method: 'POST',
      url: url + '/' + action,
      headers: { authorization: 'Bearer ' + token },
      payload
    });
  }
  async function submit(action: string, payload: Record<string, unknown>) {
    const response = await post(action, payload);
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  }
  before(async () => {
    assert(
      process.env.FSM_DATABASE_URL &&
        process.env.FSM_TEST_DATABASE_URL &&
        process.env.FSM_IDENTITY_DATABASE_URL
    );
    db = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
    identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
    admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
    worker = new Pool({
      connectionString: process.env.FSM_TEST_DATABASE_URL,
      options: '-c role=fsm_worker_runtime'
    });
    api = await buildServer({ appPool: db, identityPool: identity });
    await admin.query(
      "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Wallet Business','US','USD')",
      [t]
    );
    await admin.query(
      `INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
      VALUES($1,'Core',1,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),4900)`,
      [t]
    );
    await admin.query('INSERT INTO identities(id,email) VALUES($1,$2)', [
      ownerIdentity,
      ownerIdentity + '@example.test'
    ]);
    await admin.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Owner','owner','active')",
      [t, owner.memberId, ownerIdentity]
    );
    await admin.query(
      `INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,device_ref,generation,authenticated_at,expires_at)
       VALUES($1,$2,$3,$4,'device',1,now(),now()+interval '1 day')`,
      [t, owner.sessionId, owner.memberId, randomBytes(32)]
    );
    session = await login(client, contact);
    otherSession = await login(other, randomUUID());
    const conn = await db.connect();
    try {
      await conn.query('BEGIN');
      await conn.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
      preview = (await startHubPreview(conn, owner, { clientId: client, contactId: contact })).sessionToken;
      await conn.query('COMMIT');
    } finally {
      conn.release();
    }
  });
  after(async () => {
    await api?.close();
    await Promise.all([db?.end(), identity?.end(), admin?.end(), worker?.end()]);
  });
  it('requires eligible processor and verified nonpreview principal and rejects unknown card fields', async () => {
    assert.equal((await get()).statusCode, 403);
    await admin.query(
      `INSERT INTO payment_gateways(tenant_id,id,provider,country,merchant_ref,credential_ref,enabled)
      VALUES($1,$2,'stripe_connect','US','acct_local','simulator:wallet',true)`,
      [t, g]
    );
    assert.equal((await get(preview)).statusCode, 403);
    assert.equal((await post('setup', { commandId: randomUUID(), consent: true }, preview)).statusCode, 403);
    assert.equal((await api.inject({ method: 'GET', url })).statusCode, 401);
    assert.equal((await post('setup', { commandId: randomUUID(), consent: false })).statusCode, 400);
    assert.equal(
      (await post('setup', { commandId: randomUUID(), consent: true, cardNumber: 'unaccepted-field' }))
        .statusCode,
      400
    );
    const res = await get();
    assert.deepEqual(res.json(), { mode: 'simulator', methods: [] });
  });
  it('persists only successful, processor-verified setup and isolates each customer', async () => {
    for (const outcome of ['decline', 'cancel']) {
      const start = await submit('setup', { commandId: randomUUID(), consent: true });
      assert.equal((await post('complete', { setupId: start.setupId })).statusCode, 409);
      assert.equal(
        (await post('simulate', { setupId: start.setupId, outcome }, otherSession)).statusCode,
        404
      );
      assert.equal(
        (await submit('simulate', { setupId: start.setupId, outcome })).state,
        outcome === 'cancel' ? 'cancelled' : 'failed'
      );
      assert.equal((await post('complete', { setupId: start.setupId })).statusCode, 409);
      assert.equal((await post('simulate', { setupId: start.setupId, outcome: 'visa' })).statusCode, 409);
    }
    assert.deepEqual((await get()).json().methods, []);
  });
  it('serializes concurrent setup, protects active mandates, audits explicit reassignment and durably detaches', async () => {
    async function add(outcome: string) {
      const commandId = randomUUID();
      const [first, again] = await Promise.all(
        [1, 2].map(() => submit('setup', { commandId, consent: true }))
      );
      assert.deepEqual(first, again);
      assert.equal(first.checkoutUrl, null);
      await submit('simulate', { setupId: first.setupId, outcome });
      const [saved, retry] = await Promise.all(
        [1, 2].map(() => submit('complete', { setupId: first.setupId }))
      );
      assert.deepEqual(saved, retry);
      return saved.methodId as string;
    }
    const first = await add('visa'),
      second = await add('mastercard');
    const cards = (await get()).json().methods;
    assert.equal(cards.length, 2);
    assert.deepEqual(cards[0], {
      id: first,
      brand: 'visa',
      lastFour: '4242',
      expiryMonth: 12,
      expiryYear: 2099,
      isDefault: true,
      autopayCount: 0
    });
    assert.deepEqual((await get(otherSession)).json().methods, []);
    assert.equal(
      (await post('remove', { methodId: first, commandId: randomUUID() }, otherSession)).statusCode,
      404
    );
    const prop = (
      await admin.query(
        "INSERT INTO properties(tenant_id,client_id,address_line,city,country_code) VALUES($1,$2,'Main','Boston','US') RETURNING id",
        [t, client]
      )
    ).rows[0].id;
    const job = (
      await admin.query(
        `INSERT INTO jobs(tenant_id,client_id,property_id,job_number,kind,title,status,currency)
       VALUES($1,$2,$3,1,'recurring','Weekly','active','USD') RETURNING id`,
        [t, client, prop]
      )
    ).rows[0].id;
    await admin.query(
      "INSERT INTO autopay_instructions(tenant_id,job_id,client_id,payment_method_id,state,consent_ref) VALUES($1,$2,$3,$4,'active','initial')",
      [t, job, client, first]
    );
    assert.equal((await post('remove', { methodId: first, commandId: randomUUID() })).statusCode, 409);
    await assert.rejects(
      admin.query('UPDATE payment_methods SET disabled_at=now() WHERE tenant_id=$1 AND id=$2', [t, first]),
      /replace active/
    );
    await submit('default', { methodId: second, commandId: randomUUID(), replaceAutopay: false });
    assert.equal((await post('remove', { methodId: first, commandId: randomUUID() })).statusCode, 409);
    const changeId = randomUUID(),
      change = { methodId: second, sourceMethodId:first, commandId: changeId, replaceAutopay: true };
    assert.deepEqual(await submit('change-default', change), await submit('change-default', change));
    assert.equal((await post('change-default', { ...change, replaceAutopay: false })).statusCode, 409);
    assert.deepEqual(
      (
        await admin.query(
          'SELECT payment_method_id,consent_ref FROM autopay_instructions WHERE tenant_id=$1',
          [t]
        )
      ).rows,
      [{ payment_method_id: second, consent_ref: 'wallet:' + changeId }]
    );
    const removal = { methodId: first, commandId: randomUUID() };
    assert.deepEqual(await submit('remove', removal), await submit('remove', removal));
    const pending = await admin.query('SELECT id,detached_at FROM wallet_detachments WHERE tenant_id=$1', [
      t
    ]);
    assert.deepEqual(pending.rows, [{ id: first, detached_at: null }]);
    assert.equal(await drainWalletDetachment(worker, t), true);
    assert.equal(await drainWalletDetachment(worker, t), false);
    const simulated = await admin.query(
      "SELECT detached FROM wallet_sim_setups WHERE tenant_id=$1 AND outcome='visa'",
      [t]
    );
    assert(simulated.rows[0].detached);
    assert.equal((await get()).json().methods[0].autopayCount, 1);
  });
  it('resolves previously vaulted cards from the connected merchant before assigning or detaching them', async () => {
    const setupId = randomUUID(),
      customerRef = 'cus_simlegacy',
      methodId = randomUUID();
    await admin.query(
      `INSERT INTO wallet_sim_setups(tenant_id,id,customer_ref,gateway_id,outcome) VALUES($1,$2,$3,$4,'mastercard')`,
      [t, setupId, customerRef, g]
    );
    await admin.query(
      `INSERT INTO payment_methods(tenant_id,id,client_id,gateway_id,type,provider_token,last_four,brand,consented_at)
      VALUES($1,$2,$3,$4,'card',$5,'4444','mastercard',now())`,
      [t, methodId, other, g, 'pm_sim' + setupId.replaceAll('-', '')]
    );
    const change = await post(
      'default',
      { methodId, commandId: randomUUID(), replaceAutopay: false },
      otherSession
    );
    assert.equal(change.statusCode, 200, change.body);
    assert.equal(
      (
        await admin.query('SELECT customer_ref FROM wallet_customers WHERE tenant_id=$1 AND client_id=$2', [
          t,
          other
        ])
      ).rows[0].customer_ref,
      customerRef
    );
    await assert.rejects(
      admin.query('UPDATE payment_methods SET disabled_at=now() WHERE tenant_id=$1 AND id=$2', [t, methodId]),
      /clear the default/
    );
    assert.equal((await post('remove', { methodId, commandId: randomUUID() }, otherSession)).statusCode, 200);
    assert.equal(await drainWalletDetachment(worker, t), true);
    assert.deepEqual((await get(otherSession)).json().methods, []);
  });
});

it('production wallet uses connected-account Checkout setup and rejects an inconsistent remote owner', async () => {
  const old = global.fetch,
    key = process.env.FSM_STRIPE_SECRET_KEY_WALLET_TEST;
  process.env.FSM_STRIPE_SECRET_KEY_WALLET_TEST = 'sk_test_wire_contract';
  const merchant = {
    id: randomUUID(),
    tenantId: randomUUID(),
    country: 'US',
    provider: 'stripe_connect',
    credentialRef: 'env:FSM_STRIPE_SECRET_KEY_WALLET_TEST',
    merchantRef: 'acct_123'
  };
  const rail = walletRail({} as PoolClient, merchant),
    setup = randomUUID();
  let remoteOwner = 'cus_123',
    detaches = 0;
  const expected = new Set<string>();
  global.fetch = async (input, init) => {
    const request = new URL(String(input)),
      p = request.pathname,
      b = new URLSearchParams(String(init?.body));
    const h = new Headers(init?.headers);
    assert.equal(request.origin, 'https://api.stripe.com');
    assert.equal(h.get('stripe-account'), 'acct_123');
    assert.equal(h.get('stripe-version'), '2024-06-20');
    assert.equal(h.get('authorization'), 'Bearer sk_test_wire_contract');
    if (init?.method === 'POST') assert.match(h.get('idempotency-key') ?? '', /^[0-9a-f]{64}$/);
    expected.add(p);
    if (p === '/v1/customers') return Response.json({ id: 'cus_123' });
    if (p === '/v1/checkout/sessions') {
      assert.equal(b.get('mode'), 'setup');
      assert.equal(b.get('customer'), 'cus_123');
      assert.equal(b.get('payment_method_types[0]'), 'card');
      assert.equal(b.get('success_url'), 'https://portal.example.test/wallet/return?setup=' + setup);
      return Response.json({
        id: 'cs_test_123',
        url: 'https://checkout.stripe.com/c/pay/test',
        expires_at: Date.now() / 1000 + 3600
      });
    }
    if (p === '/v1/checkout/sessions/cs_test_123')
      return Response.json({
        mode: 'setup',
        status: 'complete',
        client_reference_id: setup,
        customer: 'cus_123',
        setup_intent: {
          status: 'succeeded',
          customer: 'cus_123',
          id: 'seti_123',
          metadata: { fsm_setup: setup },
          payment_method: {
            id: 'pm_123',
            type: 'card',
            customer: remoteOwner,
            card: { last4: '4242', brand: 'visa', exp_month: 1, exp_year: 2030 }
          }
        }
      });
    if (p === '/v1/payment_methods/pm_123') return Response.json({ customer: detaches ? null : remoteOwner });
    if (p === '/v1/payment_methods/pm_123/detach') {
      detaches++;
      return Response.json({ id: 'pm_123', customer: null });
    }
    throw Error('Unexpected provider path');
  };
  try {
    assert.equal(await rail.createCustomer(randomUUID()), 'cus_123');
    assert.equal(
      (await rail.createSetup(setup, 'cus_123', 'https://portal.example.test')).sessionRef,
      'cs_test_123'
    );
    assert.equal((await rail.verifiedCard(setup, 'cus_123', 'cs_test_123')).lastFour, '4242');
    remoteOwner = 'cus_other';
    await assert.rejects(rail.verifiedCard(setup, 'cus_123', 'cs_test_123'), /not completed/);
    await assert.rejects(rail.detach('pm_123', 'cus_123', setup));
    remoteOwner = 'cus_123';
    await rail.detach('pm_123', 'cus_123', setup);
    await rail.detach('pm_123', 'cus_123', setup);
    assert.equal(detaches, 1);
    assert.equal(expected.size, 5);
  } finally {
    global.fetch = old;
    if (key === undefined) delete process.env.FSM_STRIPE_SECRET_KEY_WALLET_TEST;
    else process.env.FSM_STRIPE_SECRET_KEY_WALLET_TEST = key;
  }
});
