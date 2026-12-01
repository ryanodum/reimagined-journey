import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { drainRoofOrders } from '../../packages/domains/src/roof-orders.ts';
import { BidContactLive, BidSandbox } from '../../packages/connectors/src/responsibid.ts';
import { ProviderError } from '../../packages/connectors/src/partner-rails.ts';
import { drainResponsibidContacts } from '../../packages/domains/src/responsibid.ts';
test('AP119 and AP124 | roof order consent, measured property revision, bid transfer, CrewCal and bidirectional contact sync', async (t) => {
  const fixtures = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    apiPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    ident = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL }),
    worker = new Pool({
      connectionString: process.env.FSM_WORKER_DATABASE_URL ?? process.env.FSM_TEST_DATABASE_URL,
      options: process.env.FSM_WORKER_DATABASE_URL ? undefined : '-c role=fsm_worker_runtime',
    });
  const api = await buildServer({ appPool: apiPool, identityPool: ident }),
    host = await api.listen({ host: '127.0.0.1', port: 0 });
  const prior = process.env.FSM_PUBLIC_API_ORIGIN;
  process.env.FSM_PUBLIC_API_ORIGIN = host;
  t.after(async () => {
    if (prior === undefined) delete process.env.FSM_PUBLIC_API_ORIGIN;
    else process.env.FSM_PUBLIC_API_ORIGIN = prior;
    await api.close();
    await Promise.all([fixtures.end(), apiPool.end(), worker.end(), ident.end()]);
  });
  const tenant = randomUUID();
  await fixtures.query(
    "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Partner operations','US','USD')",
    [tenant]
  );
  await fixtures.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,extra_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Core',1,1,'paid','month_to_month',tstzrange(now(),NULL,'[)'),49900)",
    [tenant]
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
      [tenant, member, identity, role]
    );
    const res = await fetch(host + '/v1/session/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: tenant, email, password }),
    });
    assert.equal(res.status, 200);
    return { member, token: (await res.json()).accessToken as string };
  }
  const owner = await member('owner');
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
  const crew = await member('field_crew');
  const link = async (provider: string) => {
    const auth = await value('beginProviderConsent', 'ProviderConsentInput', { provider, mode: 'simulator' });
    return value('completeProviderConsent', 'ProviderInstallInput', { provider, state: auth.state });
  };
  const refuse = await graph('mutation($i:ProviderConsentInput!){beginProviderConsent(input:$i)}', {
    i: { provider: 'eagleview', mode: 'simulator' },
  });
  assert(refuse.errors);
  await fixtures.query("UPDATE subscriptions SET plan='Connect',included_seats=5 WHERE tenant_id=$1", [tenant]);
  await link('eagleview');
  await link('responsibid');
  const client = randomUUID(),
    property = randomUUID(),
    contact = randomUUID(),
    foreign = randomUUID();
  await fixtures.query(
    "INSERT INTO clients(tenant_id,id,kind,display_name,created_by) VALUES($1,$2,'person','Alice Hale',$3)",
    [tenant, client, owner.member]
  );
  await fixtures.query(
    "INSERT INTO properties(tenant_id,id,client_id,address_line,city,region,postal_code,country_code) VALUES($1,$2,$3,'12 Elm Avenue','Boston','MA','02108','US'),($1,$4,$3,'2 Oak Way','Camden','London','NW1','GB')",
    [tenant, property, client, foreign]
  );
  await fixtures.query(
    "INSERT INTO contacts(tenant_id,id,client_id,display_name) VALUES($1,$2,$3,'Alice Hale')",
    [tenant, contact, client]
  );
  const data = async (name: string, query: string, variables: Record<string, unknown> = {}) => {
    const res = await graph(query, variables);
    assert.equal(res.errors, undefined, JSON.stringify(res.errors));
    return res.data[name];
  };
  const workspace = async () =>
    data('eagleviewProperty', 'query($p:ID!){eagleviewProperty(propertyId:$p)}', { p: property });
  const est = await value('estimateRoofReport', 'RoofEstimateInput', {
    commandId: randomUUID(),
    propertyId: property,
    revision: (await workspace()).revision,
    product: 11,
    delivery: 4,
  });
  assert.equal(est.maximum, '8500');
  const order = {
    commandId: randomUUID(),
    estimateId: est.id,
    maxChargeMinor: est.maximum,
    acceptCharge: true,
  };
  assert(
    (
      await graph('mutation($i:RoofOrderInput!){orderEagleviewReport(input:$i)}', {
        i: { ...order, acceptCharge: false },
      })
    ).errors
  );
  assert((await graph('query($p:ID!){eagleviewProperty(propertyId:$p)}', { p: foreign })).errors);
  assert((await graph('query($p:ID!){eagleviewProperty(propertyId:$p)}', { p: property }, crew.token)).errors);
  assert.deepEqual(
    await value('orderEagleviewReport', 'RoofOrderInput', order),
    await value('orderEagleviewReport', 'RoofOrderInput', order)
  );
  for (let n = 0; n < 8; n++) if (!(await drainRoofOrders(worker, tenant))) break;
  const completed = (await workspace()).orders[0];
  assert.equal(completed.phase, 'complete', JSON.stringify(completed));
  const pdf = await data('eagleviewReportFile', 'query($o:ID!){eagleviewReportFile(orderId:$o)}', {
    o: est.id,
  });
  assert.equal(Buffer.from(pdf.contents, 'base64').subarray(0, 5).toString(), '%PDF-');
  assert((await graph('query($o:ID!){eagleviewReportFile(orderId:$o)}', { o: est.id }, crew.token)).errors);
  assert.match(completed.report, /^\d+$/);
  assert.equal(completed.roofData.facets, 8);
  assert.equal(
    (
      await fixtures.query(
        'SELECT count(*)::int n FROM property_measurements WHERE tenant_id=$1 AND property_id=$2 AND source=$3',
        [tenant, property, 'eagleview/' + completed.report]
      )
    ).rows[0].n,
    2
  );
  const interrupted = await value('estimateRoofReport', 'RoofEstimateInput', {
    commandId: randomUUID(),
    propertyId: property,
    revision: (await workspace()).revision,
    product: 11,
    delivery: 4,
  });
  await value('orderEagleviewReport', 'RoofOrderInput', {
    ...order,
    commandId: randomUUID(),
    estimateId: interrupted.id,
  });
  assert(await drainRoofOrders(worker, tenant));
  const accepted = (await workspace()).orders.find((r: { id: string }) => r.id === interrupted.id);
  // Model a local commit lost after a remote acknowledgement. The separate simulator retains the provider receipt.
  await fixtures.query(
    "UPDATE roof_orders SET phase='sending',report_ref=NULL,check_after=now() WHERE tenant_id=$1 AND id=$2",
    [tenant, interrupted.id]
  );
  assert(await drainRoofOrders(worker, tenant));
  assert.equal(
    (await workspace()).orders.find((r: { id: string }) => r.id === interrupted.id).phase,
    'unknown'
  );
  assert.equal(await drainRoofOrders(worker, tenant), false);
  const mismatch = await graph('mutation($i:RoofReconcileInput!){reconcileEagleviewOrder(input:$i)}', {
    i: { commandId: randomUUID(), id: interrupted.id, report: completed.report },
  });
  assert(mismatch.errors);
  const recover = await value('reconcileEagleviewOrder', 'RoofReconcileInput', {
    commandId: randomUUID(),
    id: interrupted.id,
    report: accepted.report,
  });
  assert.equal(recover.phase, 'ordered');
  for (let n = 0; n < 4; n++) if (!(await drainRoofOrders(worker, tenant))) break;
  assert.equal(
    (await workspace()).orders.find((r: { id: string }) => r.id === interrupted.id).phase,
    'complete'
  );
  const stale = await value('estimateRoofReport', 'RoofEstimateInput', {
    commandId: randomUUID(),
    propertyId: property,
    revision: (await workspace()).revision,
    product: 11,
    delivery: 4,
  });
  await fixtures.query('UPDATE properties SET revision=revision+1 WHERE tenant_id=$1 AND id=$2', [
    tenant,
    property,
  ]);
  assert(
    (
      await graph('mutation($i:RoofOrderInput!){orderEagleviewReport(input:$i)}', {
        i: { ...order, commandId: randomUUID(), estimateId: stale.id },
      })
    ).errors
  );
  const feed = (await data('rotateResponsibidFeed', 'mutation{rotateResponsibidFeed}')).url;
  const payload = {
    CompanyBid: {
      bidId: '2006',
      bid_name: 'Exterior cleaning',
      status: 'Scheduled',
      booking_date: '2032-09-06',
      booking_arrival_start_time: '10:00:00',
      job_duration_hours: '1',
      job_duration_minutes: '30',
    },
    Contact: {
      id: '312',
      first_name: 'Alice',
      last_name: 'Hale',
      email: 'alice@example.test',
      phone1: '+16175550101',
      country: 'USA',
    },
    Property: {
      id: '37',
      contact_id: '312',
      street1: '12 Elm Avenue',
      city: 'Boston',
      state: 'MA',
      zip: '02108',
    },
    SelectedServices: 'House washing $125.25\nGutter cleaning $40.00',
    SelectedServicesTotalAmount: '165.25',
  };
  const post = (url: string, v: object) =>
    fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(v) });
  assert.equal((await post(feed.replace(/[^/]+$/, 'a'.repeat(43)), payload)).status, 403);
  const received = await post(feed, payload);
  assert.equal(received.status, 200, await received.clone().text());
  const incoming = await received.json();
  assert.equal((await (await post(feed, payload)).json()).replay, true);
  const proposal = {
    commandId: randomUUID(),
    bidId: incoming.id,
    revision: 1,
    contactId: contact,
    propertyId: property,
    memberId: crew.member,
    acceptContactSync: true,
  };
  assert(
    (
      await graph('mutation($i:TransferBidInput!){importResponsiBidProposal(input:$i)}', {
        i: { ...proposal, propertyId: foreign },
      })
    ).errors
  );
  const job = await value('importResponsiBidProposal', 'TransferBidInput', proposal);
  assert.deepEqual(await value('importResponsiBidProposal', 'TransferBidInput', proposal), job);
  assert.deepEqual(
    (
      await fixtures.query(
        'SELECT description,round(unit_price_minor)::int price FROM job_lines WHERE tenant_id=$1 AND job_id=$2 ORDER BY position',
        [tenant, job.jobId]
      )
    ).rows.map((x) => [x.description, x.price]),
    [
      ['House washing', 12525],
      ['Gutter cleaning', 4000],
    ]
  );
  assert.equal(
    (
      await fixtures.query(
        'SELECT s.duration_minutes FROM visits v JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id) JOIN schedule_assignments a ON(a.tenant_id,a.schedule_item_id)=(s.tenant_id,s.id) WHERE v.tenant_id=$1 AND v.job_id=$2 AND a.member_id=$3',
        [tenant, job.jobId, crew.member]
      )
    ).rows[0].duration_minutes,
    90
  );
  const dupe = structuredClone(payload);
  dupe.CompanyBid.bidId = '2007';
  const id2 = (await (await post(feed, dupe)).json()).id;
  const occupied = await graph('mutation($i:TransferBidInput!){importResponsiBidProposal(input:$i)}', {
    i: { ...proposal, commandId: randomUUID(), bidId: id2 },
  });
  assert.match(occupied.errors[0].message, /conflict/i);
  const original = structuredClone(payload);
  payload.Contact.last_name = 'Dale';
  const rename = await post(feed, payload);
  assert.equal(rename.status, 200, await rename.clone().text());
  assert.equal(
    (await fixtures.query('SELECT display_name FROM contacts WHERE tenant_id=$1 AND id=$2', [tenant, contact]))
      .rows[0].display_name,
    'Alice Dale'
  );
  assert.equal((await (await post(feed, original)).json()).replay, true);
  assert.equal(
    (await fixtures.query('SELECT display_name FROM contacts WHERE tenant_id=$1 AND id=$2', [tenant, contact]))
      .rows[0].display_name,
    'Alice Dale'
  );
  await fixtures.query("UPDATE contacts SET display_name='Alice Oaks' WHERE tenant_id=$1 AND id=$2", [
    tenant,
    contact,
  ]);
  const keys: string[] = [];
  const deliver = BidSandbox.prototype.update;
  t.mock.method(
    BidSandbox.prototype,
    'update',
    async function (this: BidSandbox, ...args: Parameters<typeof deliver>) {
      keys.push(args[2]);
      if (keys.length === 1) throw new ProviderError('transient', 'Provider temporarily unavailable.');
      return deliver.apply(this, args);
    },
  );
  assert(await drainResponsibidContacts(worker, tenant));
  const retry = (
    await fixtures.query(
      'SELECT last_error, outbound_due, next_attempt_at>now() AS delayed FROM responsibid_contact_links WHERE tenant_id=$1 AND contact_id=$2',
      [tenant, contact],
    )
  ).rows[0];
  assert.deepEqual(retry, { last_error: null, outbound_due: true, delayed: true });
  assert.equal(await drainResponsibidContacts(worker, tenant), false);
  await fixtures.query(
    'UPDATE responsibid_contact_links SET next_attempt_at=now() WHERE tenant_id=$1 AND contact_id=$2',
    [tenant, contact],
  );
  const claims = await Promise.all([
    drainResponsibidContacts(worker, tenant),
    drainResponsibidContacts(worker, tenant),
  ]);
  assert.deepEqual(claims.sort(), [false, true]);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1], 'the delayed retry must preserve the outstanding provider command');
  const synced = (
    await fixtures.query(
      "SELECT content FROM provider_sim_objects WHERE tenant_id=$1 AND remote_key='contact/312'",
      [tenant],
    )
  ).rows[0];
  assert.equal(synced.content.person.last, 'Oaks');
  assert.equal(await drainResponsibidContacts(worker, tenant), false);
  for (const name of ['Alice Dale', 'Alice Oaks']) {
    await fixtures.query('UPDATE contacts SET display_name=$3 WHERE tenant_id=$1 AND id=$2', [
      tenant,
      contact,
      name,
    ]);
    assert.equal(await drainResponsibidContacts(worker, tenant), true);
  }
  assert.notEqual(keys[1], keys[3], 'reverting to a prior contact value must issue a new provider command');
  const outage = t.mock.method(BidSandbox.prototype, 'update', async () => {
    throw new ProviderError('transient', 'Temporarily unavailable.');
  });
  await fixtures.query("UPDATE contacts SET display_name='Alice Woods' WHERE tenant_id=$1 AND id=$2", [
    tenant,
    contact,
  ]);
  for (let attempt = 0; attempt < 8; attempt++) {
    await fixtures.query(
      'UPDATE responsibid_contact_links SET next_attempt_at=now() WHERE tenant_id=$1 AND contact_id=$2',
      [tenant, contact],
    );
    assert.equal(await drainResponsibidContacts(worker, tenant), true);
  }
  assert.equal(await drainResponsibidContacts(worker, tenant), false);
  const parked = (
    await fixtures.query(
      'SELECT outbound_attempts,last_error FROM responsibid_contact_links WHERE tenant_id=$1 AND contact_id=$2',
      [tenant, contact],
    )
  ).rows[0];
  assert.deepEqual(parked, { outbound_attempts: 8, last_error: 'Temporarily unavailable.' });
  outage.mock.restore();
  const bid = (
    await fixtures.query('SELECT version FROM responsibid_bids WHERE tenant_id=$1 AND id=$2', [
      tenant,
      incoming.id,
    ])
  ).rows[0];
  assert.equal(
    (
      await value('syncResponsibidContact', 'BidContactInput', {
        commandId: randomUUID(),
        bidId: incoming.id,
        version: bid.version,
        direction: 'outbound',
      })
    ).contactId,
    contact,
  );
  const resolved = (
    await fixtures.query(
      'SELECT outbound_due,outbound_attempts,last_error FROM responsibid_contact_links WHERE tenant_id=$1 AND contact_id=$2',
      [tenant, contact],
    )
  ).rows[0];
  assert.deepEqual(resolved, { outbound_due: false, outbound_attempts: 0, last_error: null });
  await data('rotateResponsibidFeed', 'mutation{rotateResponsibidFeed}');
  assert.equal((await post(feed, payload)).status, 403);
});

test('ResponsiBid distinguishes transport, throttling and upstream errors from conflicts and rejected contact records', async (t) => {
  const before = process.env.FSM_RESPONSIBID_CONTACT_UPDATE;
  t.after(() => {
    if (before === undefined) delete process.env.FSM_RESPONSIBID_CONTACT_UPDATE;
    else process.env.FSM_RESPONSIBID_CONTACT_UPDATE = before;
  });
  process.env.FSM_RESPONSIBID_CONTACT_UPDATE = JSON.stringify({
    method: 'PUT',
    path: '/api/v1/contacts/{id}',
    fields: { first: 'first', last: 'last', email: 'email', phone: 'phone' },
  });
  for (const [status, category] of [
    [0, 'transient'],
    [408, 'transient'],
    [429, 'transient'],
    [503, 'transient'],
    [400, 'invalid'],
    [401, 'authorization'],
    [412, 'conflict'],
  ] as const) {
    const live = new BidContactLive(
      { access: 'local', account: 'test', base: '', expiresAt: Date.now() + 60000 },
      async () => {
        if (status === 0) throw new TypeError('network unavailable');
        return new Response(null, { status });
      },
    );
    await assert.rejects(
      live.update('312', { first: 'A', last: 'B', email: '', phone: '' }, 'command'),
      (e) => e instanceof ProviderError && e.category === category,
    );
  }
});
