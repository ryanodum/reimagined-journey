import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes, randomUUID as id } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire, registerHooks } from 'node:module';
import { before, after, test } from 'node:test';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import {
  assignTeamRole,
  deactivateTeamMember,
  reactivateTeamMember,
  setMemberPermission,
  type TeamActor,
} from '../../packages/domains/src/team.ts';
import { recurringTransaction as tx } from '../../packages/domains/src/recurring-transaction.ts';
import { staffLoginAccount } from '../../services/api/src/source.ts';
import {
  requireProductionIngress,
  verifiedIngressSource,
} from '../../packages/contracts/src/ingress.ts';
import { readFaqHTML } from '../../packages/connectors/src/receptionist-faq.ts';
import { readBid } from '../../packages/connectors/src/responsibid.ts';
import { getConn, readyRail } from '../../packages/domains/src/accounting-access.ts';
import { partnerCredentialContext } from '../../packages/domains/src/partner-credential-context.ts';
import { drainCommunicationTexts } from '../../services/worker/src/communications.ts';
import { phoneOrigin, providerPath, signPhone } from '../../packages/connectors/src/telephony.ts';
import { seedFieldDay } from '../../apps/mobile/tests/seed-field-day.ts';
import { getGateway, processFacts } from '../../packages/domains/src/processor-settlement.ts';
import { issueInvoiceDocument } from '../../packages/domains/src/financial-invoices.ts';
import { drainRetention } from '../../services/worker/src/retention.ts';

const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
const appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
const identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
const worker = new Pool({
  connectionString: process.env.FSM_TEST_DATABASE_URL,
  options: '-c role=fsm_worker_runtime',
});
const tenant = id(),
  ownerEmail = id() + '@example.test',
  password = id(),
  today = new Date().toISOString().slice(0, 10);
const owner = { tenantId: tenant, memberId: id(), sessionId: id() },
  admin = { ...owner, memberId: id(), sessionId: id() },
  peer = { ...owner, memberId: id(), sessionId: id() };
let server: Awaited<ReturnType<typeof buildServer>>,
  token: string,
  field: Awaited<ReturnType<typeof seedFieldDay>>;
before(async () => {
  await fixture.query(
    "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Audit Services','US','USD','UTC')",
    [tenant]
  );
  await fixture.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',15,'paid','month_to_month',tstzrange(now()-interval '1 day',null),9900)",
    [tenant]
  );
  for (const actor of [owner, admin, peer]) {
    const identity = id(),
      role = actor === owner ? 'owner' : 'admin';
    await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      identity,
      actor === owner ? ownerEmail : id() + '@example.test',
      await hashPassword(password),
    ]);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at) VALUES($1,$2,$3,$4,$4,'active',now())",
      [tenant, actor.memberId, identity, role]
    );
    await fixture.query(
      "INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,device_ref,generation,authenticated_at,expires_at) VALUES($1,$2,$3,$4,'fixture',1,now(),now()+interval '1 hour')",
      [tenant, actor.sessionId, actor.memberId, randomBytes(32)]
    );
  }
  server = await buildServer({ appPool, identityPool });
  field = await seedFieldDay(fixture, tenant);
  const login = await server.inject({
    method: 'POST',
    url: '/v1/session/login',
    payload: { tenantId: tenant, email: ownerEmail, password },
  });
  assert.equal(login.statusCode, 200, login.body);
  token = login.json().accessToken;
});
after(async () => {
  await server?.close();
  await Promise.all([fixture.end(), appPool.end(), identityPool.end(), worker.end()]);
});
async function graph(name: string, type: string, input: object, selection = '') {
  const res = await server.inject({
    method: 'POST',
    url: '/api/graphql/2026-11-01',
    headers: { authorization: 'Bearer ' + token },
    payload: { query: `mutation($i:${type}!){${name}(input:$i)${selection}}`, variables: { i: input } },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().errors, undefined, res.body);
  return res.json().data[name];
}

test('AUTH-01 owner controls administrator roles, restrictions and activation', async () => {
  const role = (actor: TeamActor, subject: string, role: string) =>
    tx(appPool, tenant, (db) => assignTeamRole(db, actor, { requestId: id(), memberId: subject, role }));
  const perm = (actor: TeamActor, subject: string, effect: 'deny' | 'inherit') =>
    tx(appPool, tenant, (db) =>
      setMemberPermission(db, actor, {
        requestId: id(),
        memberId: subject,
        capability: 'schedule',
        action: 'read',
        effect,
      })
    );
  await perm(owner, admin.memberId, 'deny');
  await assert.rejects(perm(admin, admin.memberId, 'inherit'), { code: 'FORBIDDEN' });
  await assert.rejects(perm(admin, peer.memberId, 'deny'), { code: 'FORBIDDEN' });
  await assert.rejects(role(admin, peer.memberId, 'manager'), { code: 'FORBIDDEN' });
  await role(owner, peer.memberId, 'manager');
  await assert.rejects(role(admin, peer.memberId, 'admin'), { code: 'FORBIDDEN' });
  await role(owner, peer.memberId, 'admin');
  for (const fn of [deactivateTeamMember, reactivateTeamMember]) {
    await assert.rejects(
      tx(appPool, tenant, (db) => fn(db, admin, { memberId: peer.memberId, requestId: id() })),
      { code: 'FORBIDDEN' }
    );
    await tx(appPool, tenant, (db) => fn(db, owner, { memberId: peer.memberId, requestId: id() }));
  }
  await perm(owner, admin.memberId, 'inherit');
});

// Seed a full window directly, so the boundary check needs only one HTTP request.
async function fullAccount(subject: string) {
  await fixture.query(
    "INSERT INTO fsm_api_guard.buckets(kind,key_digest,admitted,capacity) VALUES('login_account',$1,array_fill(clock_timestamp(),ARRAY[15]),0) ON CONFLICT(kind,key_digest) DO UPDATE SET admitted=excluded.admitted,capacity=0,updated_at=now()",
    [createHash('sha256').update(subject).digest('hex')]
  );
}
test('AUTH-02 bookkeeper sign-in and phone recovery honor normalized account capacity', async () => {
  const source = '192.0.2.51';
  await fullAccount('bookkeeper/' + ownerEmail);
  await fullAccount(staffLoginAccount(tenant, ownerEmail, source));
  for (const [url, payload] of [
    ['/v1/bookkeepers/login', { email: ' ' + ownerEmail.toUpperCase() + ' ', password }],
    [
      '/v1/security/recover-phone',
      {
        tenantId: tenant,
        email: ownerEmail.toUpperCase(),
        password,
        phone: '+12025550190',
        recoveryCode: 'a'.repeat(43),
      },
    ],
  ] as const) {
    const res = await server.inject({ method: 'POST', remoteAddress: source, url, payload });
    assert.equal(res.statusCode, 429, res.body);
    assert.ok(res.headers['retry-after']);
  }
});
test('AUTH-04 a full staff account window on one source leaves another source available', async () => {
  const source = '192.0.2.57',
    payload = { tenantId: tenant, email: ownerEmail, password };
  await fullAccount(staffLoginAccount(tenant, ownerEmail, source));
  assert.equal(
    (await server.inject({ method: 'POST', url: '/v1/session/login', remoteAddress: source, payload }))
      .statusCode,
    429
  );
  const other = await server.inject({
    method: 'POST',
    url: '/v1/session/login',
    remoteAddress: '192.0.2.58',
    payload,
  });
  assert.equal(other.statusCode, 200, other.body);
  assert.ok(other.json().accessToken);
});
test('AUTH-03 production validates ingress and the Backoffice login proxy signs its upstream request', async (t) => {
  const startup = spawnSync(process.execPath, ['services/api/src/main.ts'], {
    env: { ...process.env, NODE_ENV: 'production', FSM_INGRESS_HMAC_KEY: '' },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(startup.status, 1, startup.stderr);
  assert.match(startup.stderr, /Production ingress requires/);
  const settings = {
    FSM_TRUST_INGRESS_CLIENT_HEADER: 'true',
    FSM_INGRESS_HMAC_KEY: randomBytes(32).toString('hex'),
    FSM_TRUSTED_BFF_IPS: '127.0.0.1',
    FSM_BACKOFFICE_ORIGIN: 'https://books.example.test',
  };
  requireProductionIngress({ ...settings, NODE_ENV: 'production' });
  const previous = { ...process.env };
  Object.assign(process.env, settings);
  t.after(() => {
    for (const key of Object.keys(settings)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });

  const route = new URL('../../apps/backoffice/app/api/books/[...path]/route.ts', import.meta.url);
  // Next.js resolves these extensionless imports when bundling the route.
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL && decodeURI(context.parentURL) === decodeURI(route.href)) {
        if (specifier === 'next/server') return next('next/server.js', context);
        if (specifier.endsWith('/ingress') || specifier.endsWith('/proxy-fetch')) return next(specifier + '.ts', context);
      }
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { POST } = await import(route.href);
  const { NextRequest } = createRequire(route)('next/server');
  const ip = '192.0.2.77';
  const upstream = t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    assert.equal(url.pathname, '/v1/bookkeepers/login');
    const headers = Object.fromEntries(new Headers(options.headers));
    assert.equal(verifiedIngressSource(headers, '127.0.0.1', 'POST', url.pathname), ip);
    return Response.json({ error: { message: 'Sign-in required.' } }, { status: 401 });
  });
  const request = new NextRequest(settings.FSM_BACKOFFICE_ORIGIN + '/api/books/login', {
    method: 'POST',
    headers: { origin: settings.FSM_BACKOFFICE_ORIGIN, 'x-fsm-client-ip': ip },
    body: JSON.stringify({ email: ownerEmail, password }),
  });
  const response = await POST(request, { params: Promise.resolve({ path: ['login'] }) });
  assert.equal(response.status, 401);
  assert.equal(upstream.mock.callCount(), 1);
});
test('HUB-01 only the requesting browser or an explicit confirmation redeems the grant', async () => {
  for (const sameBrowser of [false, true]) {
    const contact = id(),
      email = 'k' + contact + '@example.test',
      nonce = randomBytes(32).toString('hex');
    await fixture.query(
      "INSERT INTO contacts(tenant_id,id,client_id,display_name,hub_access) VALUES($1,$2,$3,'Customer',true)",
      [tenant, contact, field.client]
    );
    await fixture.query(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)",
      [tenant, contact, email]
    );
    const request = await server.inject({
      method: 'POST',
      url: '/hub/access/request',
      headers: { 'x-hub-browser': nonce },
      payload: { tenantId: tenant, email },
    });
    assert.equal(request.statusCode, 202, request.body);
    const mail = (
      await fixture.query(
        'SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2',
        [tenant, email]
      )
    ).rows[0];
    const link = /#verify=([^\s]+)/.exec(mail.body_text)![1];
    const exchange = (confirmDifferentBrowser = false) =>
      server.inject({
        method: 'POST',
        url: '/hub/access/exchange',
        headers: { 'x-hub-browser': sameBrowser ? nonce : '0'.repeat(64) },
        payload: { token: link, confirmDifferentBrowser },
      });
    let result = await exchange();
    if (!sameBrowser) {
      assert.deepEqual(result.json(), { confirmationRequired: true, account: 'k***@example.test' });
      assert.equal(
        (
          await fixture.query('SELECT FROM portal_sessions WHERE tenant_id=$1 AND contact_id=$2', [
            tenant,
            contact,
          ])
        ).rowCount,
        0
      );
      result = await exchange(true);
    }
    assert.equal(result.statusCode, 200, result.body);
    assert.ok(result.json().sessionToken);
  }
});
test('INT-02 bounded parsers accept normal FAQ markup and promptly handle large inputs', () => {
  assert.deepEqual(
    readFaqHTML('<details><summary>Where?</summary>Here.</details><h2>When?</h2><p>Today.</p>'),
    ['Where?\nHere.', 'When?\nToday.']
  );
  const page = '<script ' + ' '.repeat(749992);
  let start = performance.now();
  assert.deepEqual(readFaqHTML(page), []);
  assert.ok(performance.now() - start < 100);
  const bid = { CompanyBid: { status: 'accepted' }, SelectedServices: 'Service'.padEnd(240000, ' ') };
  start = performance.now();
  assert.throws(() => readBid(bid), /service/i);
  assert.ok(performance.now() - start < 50);
});

async function phoneFixture() {
  const number = '+1' + String(parseInt(id().slice(0, 8), 16)).padStart(10, '2'),
    line = id();
  await fixture.query(
    "INSERT INTO phone_numbers(tenant_id,id,e164,provider,provider_number_id,country,registration_state,inbound_target,provisioned_for) VALUES($1,$2,$3,'simulated_twilio',$2::uuid::text,'US','verified','disabled','human')",
    [tenant, line, number]
  );
  const key = (
    await fixture.query(
      'INSERT INTO comms_simulator_keys(tenant_id) VALUES($1) ON CONFLICT(tenant_id) DO UPDATE SET tenant_id=excluded.tenant_id RETURNING secret',
      [tenant]
    )
  ).rows[0].secret;
  async function incoming(text: string, media: Record<string, string> = {}) {
    const sid = 'SM' + id().replaceAll('-', ''),
      path = providerPath(tenant, 'sms');
    const body = new URLSearchParams({
      To: number,
      From: '+12025550158',
      MessageSid: sid,
      Body: text,
      ...media,
    });
    const res = await server.inject({
      method: 'POST',
      url: path,
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-fsm-telephony-signature': signPhone(key, phoneOrigin() + path, body, 'simulator'),
      },
      payload: body.toString(),
    });
    assert.equal(res.statusCode, 200, res.body);
    return (
      await fixture.query(
        'SELECT id,thread_id,inbound_pending,inbound_issue FROM communication_messages WHERE tenant_id=$1 AND provider_message_id=$2',
        [tenant, sid]
      )
    ).rows[0];
  }
  return { line, incoming };
}
test('MSG-01 staff can read the original text after an unsupported MMS attachment', async () => {
  const { incoming } = await phoneFixture();
  const m = await incoming('Please call about the gate.', {
    NumMedia: '1',
    MediaContentType0: 'image/gif',
    MediaUrl0: 'sim:' + id(),
  });
  assert.equal(m.inbound_pending, false);
  assert.equal(m.inbound_issue, 'media_unavailable');
  const res = await server.inject({
    method: 'POST',
    url: '/api/graphql/2026-11-01',
    headers: { authorization: 'Bearer ' + token },
    payload: {
      query: 'query($id:ID!){visibleThreadMessages(id:$id,human:true){id body inboundIssue}}',
      variables: { id: m.thread_id },
    },
  });
  assert.equal(res.json().errors, undefined, res.body);
  const shown = res.json().data.visibleThreadMessages.find((x: { id: string }) => x.id === m.id);
  assert.deepEqual(shown, {
    id: m.id,
    body: 'Please call about the gate.',
    inboundIssue: 'media_unavailable',
  });
});
test('MSG-02 stale worker claims retry only before provider submission', async () => {
  const { line, incoming } = await phoneFixture();
  for (const started of [false, true]) {
    const m = await incoming('Service inquiry');
    await fixture.query(
      `INSERT INTO comms_sms_queue(tenant_id,message_id,local_number,remote_address,state,next_at,submitted_at,send_started_at)
      VALUES($1,$2,$3,'+12025550158','submitting',now()+interval '1 day',now()-interval '4 minutes',CASE WHEN $4 THEN now()-interval '3 minutes' END)`,
      [tenant, m.id, line, started]
    );
    await drainCommunicationTexts(worker, tenant, 1);
    assert.equal(
      (
        await fixture.query('SELECT state FROM comms_sms_queue WHERE tenant_id=$1 AND message_id=$2', [
          tenant,
          m.id,
        ])
      ).rows[0].state,
      started ? 'uncertain' : 'queued'
    );
  }
});
test('INT-01 both accounting providers keep rotated credentials after a downstream rollback', async (t) => {
  const original = { ...process.env },
    vault = randomBytes(32);
  const settings = {
    FSM_ACCOUNTING_VAULT_KEY: vault.toString('base64'),
    FSM_QBO_CLIENT_ID: 'test',
    FSM_QBO_CLIENT_SECRET: 'test',
    FSM_XERO_CLIENT_ID: 'test',
    FSM_XERO_CLIENT_SECRET: 'test',
    FSM_ACCOUNTING_REDIRECT_URI: 'https://example.test/oauth',
  };
  Object.assign(process.env, settings);
  t.after(() => {
    for (const k of Object.keys(settings)) {
      if (original[k] === undefined) delete process.env[k];
      else process.env[k] = original[k];
    }
  });
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: URL, opts: RequestInit) => {
    calls.push(String((opts.body as URLSearchParams).get('refresh_token')));
    return Response.json({ access_token: 'new-access', refresh_token: 'rotated-refresh', expires_in: 3600 });
  });
  for (const provider of ['qbo', 'xero']) {
    const connection = id(),
      account = provider === 'qbo' ? '12345' : id(),
      iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', vault, iv);
    cipher.setAAD(Buffer.from(tenant + '/' + connection));
    const bytes = Buffer.concat([
      cipher.update(JSON.stringify({ access: 'old', refresh: 'initial-refresh', expiresIn: 0, account })),
      cipher.final(),
    ]);
    const encrypted = Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64');
    await fixture.query(
      "INSERT INTO accounting_connections(tenant_id,id,authorized_by,provider,account_ref,credential_ref,country,profile,sync_on) VALUES($1,$2,$3,$4,$5,'vault:oauth','US','current','creation')",
      [tenant, connection, owner.memberId, provider, account]
    );
    await fixture.query(
      'INSERT INTO accounting_tokens(tenant_id,id,encrypted_token,expires_at) VALUES($1,$2,$3,now())',
      [tenant, connection, encrypted]
    );
    const use = (fail: boolean) =>
      partnerCredentialContext.run(appPool, () =>
        tx(appPool, tenant, async (db) => {
          const rail = await readyRail(db, await getConn(db, tenant, connection));
          assert.equal(rail.access, 'new-access');
          if (fail) throw Error('downstream sync failure');
        })
      );
    await assert.rejects(use(true), /downstream sync failure/);
    await fixture.query('UPDATE accounting_tokens SET expires_at=now() WHERE tenant_id=$1 AND id=$2', [
      tenant,
      connection,
    ]);
    await use(false);
  }
  assert.deepEqual(calls, ['initial-refresh', 'rotated-refresh', 'initial-refresh', 'rotated-refresh']);
});
test('BILL-04 enrollment issues the initial invoice once and supports deferral', async () => {
  const offer = await graph(
    'createMembershipOffer',
    'MembershipOfferInput',
    {
      requestId: id(),
      code: 'CARE',
      name: 'Service plan',
      renewalPeriod: '1 year',
      currency: 'USD',
      feeMinor: '2500',
    },
    '{id}'
  );
  for (const deferred of [false, true]) {
    const input = {
      requestId: id(),
      offerId: offer.id,
      clientId: field.client,
      startsOn: today,
      ...(deferred ? { billInitialTerm: false } : {}),
    };
    const m = await graph('enrollClientMembership', 'EnrollMembershipInput', input, '{id}');
    assert.deepEqual(await graph('enrollClientMembership', 'EnrollMembershipInput', input, '{id}'), m);
    const cycles = await fixture.query(
      'SELECT i.state,i.total_minor FROM membership_billing_cycles b JOIN invoices i ON(i.tenant_id,i.id)=(b.tenant_id,b.invoice_id) WHERE b.tenant_id=$1 AND b.membership_id=$2',
      [tenant, m.id]
    );
    assert.deepEqual(cycles.rows, deferred ? [] : [{ state: 'issued', total_minor: '2500' }]);
  }
});
test('BILL-05 group and property resolve replacements as of issue date and preserve issued tax lines', async () => {
  const rate = await graph('createTaxRate', 'TaxRateInput', {
    commandId: id(),
    name: 'City',
    jurisdiction: 'City',
    percent: '5',
    effectiveOn: '2024-01-01',
  });
  await graph('setDocumentTaxes', 'DocumentTaxInput', {
    commandId: id(),
    kind: 'property',
    recordId: field.property,
    profileId: rate.profileId,
  });
  // The job inherits the property's original rate before the successor is configured.
  const job = (await seedFieldDay(fixture, tenant)).job;
  const issue = (date: string, jobId?: string) =>
    graph('issueFinancialInvoice', 'FinancialIssue', {
      commandId: id(),
      clientId: field.client,
      propertyId: field.property,
      jobId,
      currency: 'USD',
      issuedOn: date,
      dueOn: date,
      lines: [{ description: 'Service', quantity: '1', unitPriceMinor: '10000', taxable: true }],
    });
  const historical = await issue('2025-01-01');
  const next = await graph('replaceTaxRate', 'ReplaceTaxRateInput', {
    commandId: id(),
    rateId: rate.rateId,
    effectiveOn: '2025-02-01',
    percent: '7',
  });
  const before = await issue('2025-01-31'),
    after = await issue('2025-02-01'),
    jobInvoice = await issue('2025-02-02', job);
  await graph('retireTaxRate', 'RetireTaxRateInput', {
    commandId: id(),
    rateId: next.rateId,
    effectiveOn: '2025-03-01',
  });
  assert.equal((await issue('2025-03-01')).totalMinor, '10000');
  for (const [inv, expectedRate, expectedTax] of [
    [historical, rate.rateId, '500'],
    [before, rate.rateId, '500'],
    [after, next.rateId, '700'],
    [jobInvoice, next.rateId, '700'],
  ]) {
    assert.deepEqual(
      (
        await fixture.query(
          'SELECT rate_id,tax_minor FROM invoice_tax_lines WHERE tenant_id=$1 AND invoice_id=$2',
          [tenant, inv.id]
        )
      ).rows,
      [{ rate_id: expectedRate, tax_minor: expectedTax }]
    );
  }
});
async function invoice(amount: string, job = false) {
  return tx(appPool, tenant, (db) =>
    issueInvoiceDocument(db, {
      tenantId: tenant,
      clientId: field.client,
      jobId: job ? field.job : undefined,
      propertyId: field.property,
      sourceKey: id(),
      issuedOn: today,
      dueOn: today,
      currency: 'USD',
      allowCard: true,
      lines: [{ description: 'Repair', quantity: '1', unitPriceMinor: amount, taxable: false }],
    })
  );
}
async function terminalDevice() {
  const existing = (
    await fixture.query(
      'SELECT device_id AS device,gateway_id AS gateway FROM field_terminal_devices WHERE tenant_id=$1',
      [tenant]
    )
  ).rows[0];
  if (existing) return existing;
  const device = id(),
    gateway = id();
  await fixture.query(
    "INSERT INTO payment_gateways(tenant_id,id,provider,country,credential_ref,merchant_ref,enabled) VALUES($1,$2,'stripe_connect','US','simulator:field',$3,true)",
    [tenant, gateway, 'acct_' + gateway]
  );
  await fixture.query(
    "INSERT INTO field_devices(tenant_id,id,member_id,install_key,platform) VALUES($1,$2,$3,gen_random_uuid(),'ios')",
    [tenant, device, owner.memberId]
  );
  await fixture.query(
    "INSERT INTO field_terminal_devices(tenant_id,device_id,mode,model,os_version,nfc,approved,location_ref,gateway_id) VALUES($1,$2,'tap','iPhone 15','18.2',true,true,'tml_simtest',$3)",
    [tenant, device, gateway]
  );
  await fixture.query(
    "INSERT INTO terminal_sim_rules(tenant_id,device_id,outcome,available_at) VALUES($1,$2,'approve',now())",
    [tenant, device]
  );
  return { device, gateway };
}
async function collect(device: string, amount: string) {
  const inv = await invoice(amount, true);
  const res = await server.inject({
    method: 'POST',
    url: '/v1/field/visits/' + field.today.id + '/card-present',
    headers: { authorization: 'Bearer ' + token },
    payload: { deviceId: device, invoiceId: inv.id, commandId: id() },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().status, 'succeeded');
  const payment = (
    await fixture.query('SELECT id,external_ref FROM payments WHERE tenant_id=$1 AND attempt_id=$2', [
      tenant,
      res.json().id,
    ])
  ).rows[0];
  return { inv, payment };
}
test('BILL-03 terminal settlement records history and batch settlement reaches retention for both invoices', async () => {
  const { device } = await terminalDevice(),
    { inv, payment } = await collect(device, '1200');
  assert.deepEqual(
    (
      await fixture.query(
        `SELECT i.revision,h.previous_state,h.new_state,e.payload->>'invoiceId' AS invoice FROM invoices i JOIN invoice_changes h ON(h.tenant_id,h.invoice_id,h.revision)=(i.tenant_id,i.id,i.revision)
    JOIN outbox_events e ON e.tenant_id=i.tenant_id AND e.aggregate_id=$3 AND e.topic='payment.settled' WHERE i.tenant_id=$1 AND i.id=$2`,
        [tenant, inv.id, payment.id]
      )
    ).rows,
    [{ revision: inv.revision + 1, previous_state: 'issued', new_state: 'paid', invoice: inv.id }]
  );
  const a = await invoice('1000'),
    b = await invoice('1000');
  const batch = await graph('allocateInvoicePayment', 'InvoicePaymentBatchInput', {
    commandId: id(),
    clientId: field.client,
    currency: 'USD',
    principalMinor: '2000',
    method: 'cash',
    receivedOn: today,
    allocations: [a, b].map((i) => ({ invoiceId: i.id, amountMinor: '1000' })),
  });
  await fixture.query(
    "INSERT INTO referral_programs(tenant_id,reward_kind,reward_minor,currency,effective_at) VALUES($1,'fixed',100,'USD',now())",
    [tenant]
  );
  // Observe only the batch event. Queries still run on the real restricted worker connection.
  await fixture.query(
    `INSERT INTO retention_events(tenant_id,id,processed_at) SELECT tenant_id,id,now() FROM outbox_events WHERE tenant_id=$1 AND aggregate_id<>$2 ON CONFLICT DO NOTHING`,
    [tenant, batch.paymentId]
  );
  const visited: string[] = [];
  const observed = new Pool({
    connectionString: process.env.FSM_TEST_DATABASE_URL,
    options: '-c role=fsm_worker_runtime',
  });
  observed.on('connect', (db) => {
    const query = db.query.bind(db);
    db.query = ((sql: string, args: unknown[]) => {
      if (typeof sql === 'string' && sql.includes('SELECT DISTINCT a.job_id,d.approved_by'))
        visited.push(String(args[1]));
      return query(sql, args);
    }) as typeof db.query;
  });
  try {
    await drainRetention(observed, tenant);
  } finally {
    await observed.end();
  }
  assert.deepEqual(visited.sort(), [a.id, b.id].sort());
});

test('BILL-06 refund-only and offsetting payouts post balanced signed journals once', async () => {
  const { device, gateway } = await terminalDevice();
  for (const expected of ['0', '-1400']) {
    const { payment } = await collect(device, '1400');
    const allocation = (
      await fixture.query('SELECT id FROM payment_allocations WHERE tenant_id=$1 AND payment_id=$2', [
        tenant,
        payment.id,
      ])
    ).rows[0].id;
    const refund = await graph('requestRefund', 'RefundRequestInput', {
      commandId: id(),
      paymentId: payment.id,
      allocationId: allocation,
      principalMinor: '1400',
      tipMinor: '0',
    });
    assert.equal(refund.state, 'submitted');
    async function process(kind: string, reference: string) {
      return tx(appPool, tenant, async (db) => {
        const g = await getGateway(db, tenant, gateway);
        const event = (
          await db.query(
            'SELECT id FROM processor_sim_settlements WHERE tenant_id=$1 AND gateway_id=$2 AND provider_ref=$3',
            [tenant, gateway, reference]
          )
        ).rows[0];
        return processFacts(db, g, {
          id: event.id,
          type: 'simulator.' + kind,
          account: g.merchantRef,
          data: { object: { id: reference } },
        });
      });
    }
    await process('refund', refund.reference);
    const payout = await graph('simulateProcessorSettlement', 'SimSettlementInput', {
      kind: 'payout',
      commandId: id(),
      day: today,
      paymentIds: expected === '0' ? [payment.id] : [],
      refundIds: [refund.id],
    });
    assert.equal(await process('payout', payout.reference), true);
    assert.equal(await process('payout', payout.reference), false);
    const row = (
      await fixture.query(
        `SELECT p.net_minor,j.posted,sum(l.debit_minor-l.credit_minor)::text balance,
      coalesce(sum(l.debit_minor-l.credit_minor) FILTER(WHERE a.control_role='settlement_bank'),0)::text bank,count(*)::int lines
      FROM payouts p JOIN journal_entries j ON(j.tenant_id,j.id)=(p.tenant_id,p.entry_id) JOIN journal_lines l ON(l.tenant_id,l.entry_id)=(j.tenant_id,j.id)
      JOIN chart_accounts a ON(a.tenant_id,a.id)=(l.tenant_id,l.account_id) WHERE p.tenant_id=$1 AND p.provider_ref=$2 GROUP BY p.net_minor,j.posted`,
        [tenant, payout.reference]
      )
    ).rows[0];
    assert.deepEqual(row, { net_minor: expected, posted: true, balance: '0', bank: expected, lines: 2 });
  }
});
