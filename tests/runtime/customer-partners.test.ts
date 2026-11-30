import { runCustomerPartner } from '../../packages/domains/src/customer-partners.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { seedFieldDay } from '../../apps/mobile/tests/seed-field-day.ts';
test('Hatch communication history, LoyalAs referrals and hourly Broadly review requests honor active grants, source identity and idempotency', async (t) => {
  const fixtures = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    apiPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    ident = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL }),
    worker = new Pool({
      connectionString: process.env.FSM_WORKER_DATABASE_URL ?? process.env.FSM_TEST_DATABASE_URL,
      options: process.env.FSM_WORKER_DATABASE_URL ? undefined : '-c role=fsm_worker_runtime',
    });
  const api = await buildServer({ appPool: apiPool, identityPool: ident }),
    host = await api.listen({ host: '127.0.0.1', port: 0 });
  const prior = process.env.FSM_PARTNER_SIM_ORIGIN;
  process.env.FSM_PARTNER_SIM_ORIGIN = host;
  t.after(async () => {
    if (prior === undefined) delete process.env.FSM_PARTNER_SIM_ORIGIN;
    else process.env.FSM_PARTNER_SIM_ORIGIN = prior;
    await api.close();
    await Promise.all([fixtures.end(), apiPool.end(), worker.end(), ident.end()]);
  });
  const tenant = randomUUID();
  await fixtures.query(
    "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Partner operations','US','USD')",
    [tenant],
  );
  await fixtures.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,extra_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Core',1,1,'paid','month_to_month',tstzrange(now(),NULL,'[)'),49900)",
    [tenant],
  );
  async function member(role: string) {
    const identity = randomUUID(),
      member = randomUUID(),
      email = identity + '@example.test',
      password = 'Marketplace test credential';
    await fixtures.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      identity,
      email,
      await hashPassword(password),
    ]);
    await fixtures.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Partner operator',$4,'active')",
      [tenant, member, identity, role],
    );
    const res = await fetch(host + '/v1/session/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: tenant, email, password }),
    });
    assert.equal(res.status, 200);
    return { member, token: (await res.json()).accessToken as string };
  }
  const owner = await member('owner'),
    seed = await seedFieldDay(fixtures, tenant);
  async function graph(query: string, variables: Record<string, unknown> = {}, token = owner.token) {
    const res = await fetch(host + '/api/graphql/2026-11-01', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    return data;
  }
  async function value(op: string, type: string, input: Record<string, unknown>, token = owner.token) {
    const out = await graph('mutation($input:' + type + '!){' + op + '(input:$input)}', { input }, token);
    assert.equal(out.errors, undefined, JSON.stringify(out.errors));
    return out.data[op];
  }
  const domainBefore = process.env.FSM_PARTNER_MAIL_DOMAIN;
  process.env.FSM_PARTNER_MAIL_DOMAIN = 'inbound.example.test';
  t.after(() => {
    if (domainBefore) process.env.FSM_PARTNER_MAIL_DOMAIN = domainBefore;
    else delete process.env.FSM_PARTNER_MAIL_DOMAIN;
  });
  const crew = await member('field_crew');
  async function cmd(q: string, vs: Record<string, unknown> = {}) {
    const r = await graph(q, vs);
    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
    return Object.values(r.data)[0] as any;
  }
  const connections: Record<string, { key: string; id: string; mailbox: string }> = {};
  for (const k of ['hatch', 'loyalas', 'broadly']) {
    const start = await value('beginProviderConsent', 'ProviderConsentInput', {
      provider: k,
      mode: 'simulator',
    });
    await value('completeProviderConsent', 'ProviderInstallInput', { provider: k, state: start.state });
    const conf = await cmd('mutation($k:String!){setCustomerPartner(provider:$k,enabled:true)}', { k });
    const conn = (
      await fixtures.query('SELECT id FROM connector_connections WHERE tenant_id=$1 AND provider_key=$2', [
        tenant,
        k,
      ])
    ).rows[0].id;
    connections[k] = { id: conn, key: conf.callbackKey, mailbox: conf.mailbox };
  }
  const contact = randomUUID(),
    email = 'taylor-' + randomUUID() + '@example.test';
  await fixtures.query(
    "INSERT INTO contacts(tenant_id,id,client_id,display_name) VALUES($1,$2,$3,'Taylor Chen')",
    [tenant, contact, seed.client],
  );
  await fixtures.query(
    "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)",
    [tenant, contact, email],
  );
  const sync = 'mutation($id:ID!){syncHatchContacts(commandId:$id)}',
    command = { id: randomUUID() };
  assert.equal((await cmd(sync, command)).queued, 1);
  assert.equal((await cmd(sync, command)).queued, 0);
  assert.ok(await runCustomerPartner(worker, tenant));
  const local = (
    await fixtures.query(
      "SELECT content FROM provider_sim_objects WHERE tenant_id=$1 AND connection_id=$2 AND remote_key LIKE 'customer/%'",
      [tenant, connections.hatch.id],
    )
  ).rows;
  assert.equal(
    local.length,
    1,
    JSON.stringify(
      (await fixtures.query('SELECT state,detail FROM customer_partner_activity WHERE tenant_id=$1', [tenant]))
        .rows,
    ),
  );
  assert.equal(local[0].content.client.email, email);
  const callback = (k: string, kind: string, payload: Record<string, unknown>, auth: string) =>
    fetch(host + '/v1/customer-partners/' + tenant + '/' + connections[k].id + '/' + k + '/' + kind, {
      method: 'POST',
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  for (const [direction, channel] of [
    ['inbound', 'sms'],
    ['outbound', 'email'],
  ]) {
    const e = {
      eventId: randomUUID(),
      contactId: contact,
      email,
      channel,
      direction,
      body: 'Message with the agreed service time',
      occurredAt: '2026-11-03T18:30:00Z',
    };
    const sim = await cmd('mutation($i:Answers!){simulateCustomerPartnerEvent(provider:"hatch",input:$i)}', {
      i: e,
    });
    assert.equal(sim.status, 'applied');
    const replay = await callback('hatch', 'events', e, 'Bearer ' + connections.hatch.key);
    assert.equal(replay.status, 200);
    assert.equal(
      (await callback('hatch', 'events', { ...e, body: 'different' }, 'Bearer ' + connections.hatch.key))
        .status,
      409,
    );
    assert.equal((await callback('hatch', 'events', e, 'Bearer unauthorized')).status, 403);
  }
  const notes = (
    await fixtures.query(
      "SELECT n.body,n.author_id,n.carry_forward FROM field_notes n JOIN note_links l ON(l.tenant_id,l.note_id)=(n.tenant_id,n.id) WHERE n.tenant_id=$1 AND l.record_id=$2 AND n.body LIKE 'Hatch%' ORDER BY n.body",
      [tenant, seed.client],
    )
  ).rows;
  assert.equal(notes.length, 2);
  assert.match(notes[0].body, /inbound SMS/);
  assert.match(notes[1].body, /outbound EMAIL/);
  assert.ok(notes.every((n) => n.author_id === owner.member && n.carry_forward));
  const denied = await graph('{customerPartnerWorkspace(provider:"loyalas")}', {}, crew.token);
  assert.ok(denied.errors?.length);
  const l = connections.loyalas,
    report = {
      referralId: 'loyal-' + randomUUID(),
      referrerEmail: email,
      name: 'Kai Garden',
      email: 'guest-' + randomUUID() + '@example.test',
      description: 'Landscape edging',
      credit: '$35 credit after first paid invoice',
    };
  const notification = {
    MessageID: randomUUID(),
    From: 'forwarded@example.test',
    OriginalRecipient: l.mailbox + '@inbound.example.test',
    TextBody: 'Referral ID ' + report.referralId + '; request ' + report.description,
  };
  const postmark = 'Basic ' + Buffer.from('fieldwork:' + l.key).toString('base64');
  assert.equal((await callback('loyalas', 'mail', notification, postmark)).status, 200);
  let v = await cmd('{customerPartnerWorkspace(provider:"loyalas")}');
  assert.equal(v.inbound[0].status, 'review');
  assert.equal(v.inbound[0].requestId, null);
  const intake = await cmd('mutation($i:Answers!,$m:ID){importLoyalAsReferral(input:$i,mailId:$m)}', {
    i: report,
    m: v.inbound[0].id,
  });
  assert.equal(intake.status, 'applied');
  assert.equal(intake.referrerId, seed.client);
  assert.notEqual(intake.clientId, seed.client);
  const again = await callback('loyalas', 'events', report, 'Bearer ' + l.key);
  assert.equal(again.status, 200);
  assert.equal(
    (await cmd('mutation($i:Answers!){importLoyalAsReferral(input:$i)}', { i: report })).requestId,
    intake.requestId,
  );
  const saved = (
    await fixtures.query(
      "SELECT r.answers,r.summary,n.body,n.carry_forward FROM requests r JOIN note_links l ON(l.tenant_id,l.record_kind,l.record_id)=(r.tenant_id,'request',r.id) JOIN field_notes n ON(n.tenant_id,n.id)=(l.tenant_id,l.note_id) WHERE r.tenant_id=$1 AND r.id=$2",
      [tenant, intake.requestId],
    )
  ).rows[0];
  assert.equal(saved.answers.provider, 'loyalas');
  assert.equal(saved.summary, 'Landscape edging');
  assert.match(saved.body, /\$35 credit/);
  assert.equal(saved.carry_forward, true);
  await fixtures.query(
    "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'phone','+15125550123',true)",
    [tenant, contact],
  );
  const selfViaPhone = {
    ...report,
    referralId: randomUUID(),
    email: 'unknown-' + randomUUID() + '@example.test',
    phone: '(512) 555-0123',
  };
  const beforeRequests = Number(
    (await fixtures.query('SELECT count(*) n FROM requests WHERE tenant_id=$1', [tenant])).rows[0].n,
  );
  assert.ok(
    (await graph('mutation($i:Answers!){importLoyalAsReferral(input:$i)}', { i: selfViaPhone })).errors?.length,
  );
  assert.equal(
    Number((await fixtures.query('SELECT count(*) n FROM requests WHERE tenant_id=$1', [tenant])).rows[0].n),
    beforeRequests,
  );
  const close = async (visit: { id: string; item: string }) => {
    const version = Number(
      (
        await fixtures.query('SELECT version FROM schedule_items WHERE tenant_id=$1 AND id=$2', [
          tenant,
          visit.item,
        ])
      ).rows[0].version,
    );
    await cmd('mutation($i:CompleteJobVisitInput!){completeJobVisit(input:$i){visitId}}', {
      i: { visitId: visit.id, requestId: randomUUID(), expectedVersion: version, acceptWarnings: true },
    });
  };
  await close(seed.today);
  await close(seed.tomorrow);
  const first = await cmd('mutation($v:ID!){sendBroadlyReviewRequest(visitId:$v)}', { v: seed.today.id });
  assert.equal(
    first.id,
    (await cmd('mutation($v:ID!){sendBroadlyReviewRequest(visitId:$v)}', { v: seed.today.id })).id,
  );
  const from = new Date(first.dueAt);
  assert.equal(from.getUTCMinutes(), 0);
  assert.equal(await runCustomerPartner(worker, tenant, new Date(from.valueOf() - 1)), false);
  await runCustomerPartner(worker, tenant, from);
  await runCustomerPartner(worker, tenant, from);
  const broad = (await cmd('{customerPartnerWorkspace(provider:"broadly")}')).jobs;
  assert.deepEqual(broad.map((x: any) => x.state).sort(), ['simulated', 'suppressed']);
  const duplicate = randomUUID(),
    secondContact = randomUUID();
  await fixtures.query(
    "INSERT INTO clients(tenant_id,id,kind,display_name,lifecycle,converted_at) VALUES($1,$2,'person','Second matching account','client',now())",
    [tenant, duplicate],
  );
  await fixtures.query(
    "INSERT INTO contacts(tenant_id,id,client_id,display_name) VALUES($1,$2,$3,'Other matching email')",
    [tenant, secondContact, duplicate],
  );
  await fixtures.query(
    "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)",
    [tenant, secondContact, email],
  );
  const pending = await cmd('mutation($i:Answers!){logHatchCommunication(input:$i)}', {
    i: {
      eventId: randomUUID(),
      email,
      direction: 'inbound',
      channel: 'sms',
      occurredAt: '2026-11-30T12:00:00Z',
      body: 'Choose the correct account',
    },
  });
  assert.equal(pending.status, 'review');
  const later = (await cmd('{customerPartnerWorkspace(provider:"hatch")}')).inbound.find(
    (v: any) => v.id === pending.id,
  );
  assert.deepEqual(later.matches.map((m: any) => m.id).sort(), [duplicate, seed.client].sort());
  const selection =
    'mutation($e:ID!,$c:ID){matchCustomerPartnerEvent(provider:"hatch",eventId:$e,clientId:$c)}';
  assert.ok((await graph(selection, { e: pending.id, c: intake.clientId })).errors?.length);
  const resolved = await cmd(selection, { e: pending.id, c: duplicate });
  assert.equal(resolved.clientId, duplicate);
  assert.equal(resolved.status, 'applied');
  await cmd('mutation{disconnectProvider(provider:"hatch")}');
  assert.equal(
    (await callback('hatch', 'events', { eventId: 'new' }, 'Bearer ' + connections.hatch.key)).status,
    404,
  );
});
