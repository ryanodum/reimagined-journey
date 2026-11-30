import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { seedFieldDay } from '../../apps/mobile/tests/seed-field-day.ts';
import { runPartnerWork } from '../../packages/domains/src/partner-work.ts';
test('Curated marketplace installations scope data, deliver signed callbacks and suppress revoked work', async (t) => {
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
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now(),NULL,'[)'),49900)",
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
    manager = await member('admin'),
    crew = await member('field_crew'),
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
  async function view(provider: string) {
    const out = await graph('query($p:String!){providerWorkspace(provider:$p)}', { p: provider });
    assert.equal(out.errors, undefined, JSON.stringify(out.errors));
    return out.data.providerWorkspace;
  }
  const catalog = await graph('{marketplaceListings}');
  assert.match(JSON.stringify(catalog.data), /\/integrations\/docusign/);
  const denied = await graph(
    'mutation($input:ProviderConsentInput!){beginProviderConsent(input:$input)}',
    { input: { provider: 'gusto', mode: 'simulator' } },
    crew.token,
  );
  assert.equal(denied.errors?.[0].extensions.code, 'FORBIDDEN');
  const install = async (provider: string, token = owner.token) => {
    const pending = await value(
      'beginProviderConsent',
      'ProviderConsentInput',
      { provider, mode: 'simulator' },
      token,
    );
    if (provider === 'docusign') {
      const wrong = await graph(
        'mutation($input:ProviderInstallInput!){completeProviderConsent(input:$input)}',
        { input: { provider, state: pending.state } },
        manager.token,
      );
      assert.equal(wrong.errors?.[0].extensions.code, 'FORBIDDEN');
    }
    return value(
      'completeProviderConsent',
      'ProviderInstallInput',
      { provider, state: pending.state, businessPro: true },
      token,
    );
  };
  const doc = await install('docusign'),
    gusto = await install('gusto'),
    fleet = await install('azuga', manager.token),
    leads = await install('thumbtack');
  const next = async (
    provider: string,
    operation: string,
    inputs: Record<string, unknown>,
    key = randomUUID(),
  ) => {
    const i = { provider, commandId: key, operation, inputs };
    await value('queueProviderWork', 'ProviderWorkInput', i);
    assert.equal(await runPartnerWork(worker, tenant), true);
    const row = (
      await fixtures.query(
        'SELECT status,last_error_detail FROM connector_jobs WHERE tenant_id=$1 AND id=$2',
        [tenant, key],
      )
    ).rows[0];
    assert.equal(row.status, 'done', JSON.stringify(row));
    return key;
  };
  const contact = randomUUID(),
    template = randomUUID();
  await fixtures.query('INSERT INTO contacts(tenant_id,id,client_id,display_name) VALUES($1,$2,$3,$4)', [
    tenant,
    contact,
    seed.client,
    'Customer Signer',
  ]);
  await fixtures.query(
    "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email','signer@example.test',true)",
    [tenant, contact],
  );
  await next('docusign', 'agreement.draft', {
    sourceKind: 'job',
    sourceId: seed.job,
    revision: 1,
    templateId: template,
    signerRole: 'Customer',
    documentKind: 'service_contract',
    includeWorkDetails: true,
  });
  const envelope = (await view('docusign')).envelopes[0];
  assert.equal(envelope.state, 'draft');
  await next('docusign', 'agreement.send', { envelopeId: envelope.id });
  assert.equal((await view('docusign')).envelopes[0].state, 'sent');
  const badCallback = await fetch(host + '/v1/partner-callbacks/' + tenant + '/docusign/' + doc.id, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-fieldwork-signature': 'bad' },
    body: '{}',
  });
  assert.equal(badCallback.status, 403);
  for (let i = 0; i < 2; i++) {
    const result = await value('simulatePartnerEvent', 'PartnerSimInput', {
      provider: 'docusign',
      inputs: { envelopeId: envelope.id, outcome: 'signed' },
    });
    assert.equal(result.state, 'signed');
  }
  const file = await fetch(host + '/v1/partners/docusign/agreements/' + envelope.id + '/document', {
    headers: { Authorization: 'Bearer ' + owner.token },
  });
  assert.equal(file.status, 200);
  assert.equal(
    Buffer.from(await file.arrayBuffer())
      .subarray(0, 5)
      .toString(),
    '%PDF-',
  );
  const lead = {
    externalId: 'tt-100',
    name: 'Morgan Green',
    phone: '+12065550135',
    description: 'Seasonal lawn service',
    city: 'Tacoma',
  };
  const first = await value('simulatePartnerEvent', 'PartnerSimInput', {
    provider: 'thumbtack',
    inputs: lead,
  });
  const replay = await value('simulatePartnerEvent', 'PartnerSimInput', {
    provider: 'thumbtack',
    inputs: lead,
  });
  assert.equal(replay.requestId, first.requestId);
  const again = await value('simulatePartnerEvent', 'PartnerSimInput', {
    provider: 'thumbtack',
    inputs: { ...lead, externalId: 'tt-101', description: 'Second inquiry' },
  });
  assert.equal(again.clientId, first.clientId);
  assert.notEqual(again.requestId, first.requestId);
  assert.equal(
    (
      await fixtures.query('SELECT property_id,origin FROM requests WHERE tenant_id=$1 AND id=$2', [
        tenant,
        first.requestId,
      ])
    ).rows[0].property_id,
    null,
  );
  await value('linkProviderMember', 'ProviderMemberInput', {
    provider: 'azuga',
    memberId: crew.member,
    externalKey: 'truck-17',
  });
  await value('simulatePartnerEvent', 'PartnerSimInput', {
    provider: 'azuga',
    inputs: {
      vehicle: 'truck-17',
      latitude: 47.25,
      longitude: -122.44,
      motion: 'moving',
      observedAt: '2026-11-15T10:00:00Z',
    },
  });
  await next('azuga', 'fleet.refresh', {});
  assert.equal((await view('azuga')).positions[0].memberId, crew.member);
  for (const provider of ['angi', 'callrail']) {
    await install(provider);
    const inbound = await value('simulatePartnerEvent', 'PartnerSimInput', {
      provider,
      inputs: {
        externalId: 'vendor-17',
        name: 'Sam Lane',
        phone: '+12065550191',
        description: 'Site maintenance',
        category: 'Service',
        campaign: 'Late fall',
        keyword: 'yard cleanup',
      },
    });
    assert.ok(inbound.requestId);
    if (provider === 'angi') assert.equal(inbound.status, 'success');
    else {
      const stored = (
        await fixtures.query('SELECT answers FROM requests WHERE tenant_id=$1 AND id=$2', [
          tenant,
          inbound.requestId,
        ])
      ).rows[0].answers;
      assert.equal(stored.attribution.campaign, 'Late fall');
      assert.match(stored.recording, /app[.]callrail[.]com/);
    }
  }
  for(const provider of ['fleetsharp','force']){
    await install(provider);
    await value('linkProviderMember','ProviderMemberInput',{provider,memberId:crew.member,externalKey:'unit-'+provider});
    await value('simulatePartnerEvent','PartnerSimInput',{provider,inputs:{vehicle:'unit-'+provider,latitude:47.25,longitude:-122.44,motion:'moving'}});
    await next(provider,'fleet.refresh',{});
    assert.equal((await view(provider)).positions[0].memberId,crew.member);
  }
  const markers=await graph('{fleetMapMarkers}');assert.equal(markers.errors,undefined,JSON.stringify(markers.errors));assert.ok(markers.data.fleetMapMarkers.some((p:{vehicle:string})=>p.vehicle==='unit-fleetsharp'));
  await fixtures.query("UPDATE contacts SET communication_preferences=$3 WHERE tenant_id=$1 AND id=$2",[tenant,contact,{smsAllowed:true,emailAllowed:true}]);
  await fixtures.query("INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'phone','+12065550207',true)",[tenant,contact]);
  await fixtures.query('INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[tenant,seed.today.item,crew.member]);
  const current=(await fixtures.query('SELECT version::int FROM schedule_items WHERE tenant_id=$1 AND id=$2',[tenant,seed.today.item])).rows[0].version;
  const notice=await value('sendForceArrivalLink','FleetArrivalInput',{commandId:randomUUID(),visitId:seed.today.id,contactId:contact,memberId:crew.member,revision:current,etaMinutes:15});
  const token=(await fixtures.query("SELECT body_override AS body FROM appointment_notices WHERE tenant_id=$1 AND body_override LIKE '%/arrival/%' ORDER BY due_at DESC LIMIT 1",[tenant])).rows[0].body.match(/arrival\/([A-Za-z0-9_-]{43})/)[1];
  const arrival=await fetch(host+'/public/arrival/'+token);assert.equal(arrival.status,200);assert.equal((await arrival.json()).motion,'moving');
  await fixtures.query('UPDATE schedule_items SET version=version+1 WHERE tenant_id=$1 AND id=$2',[tenant,seed.today.item]);assert.equal((await fetch(host+'/public/arrival/'+token)).status,404);
  const yelp = await install('yelp');
  await next('yelp', 'lead.subscribe', {});
  const yelpLead = await value('simulatePartnerEvent', 'PartnerSimInput', {
    provider: 'yelp',
    inputs: {
      externalId: 'yelp-416',
      name: 'Chris Seattle',
      phone: '+12065550197',
      description: 'Quote for lawn service',
    },
  });
  assert.equal(yelpLead.results.length, 1);
  assert.ok(yelpLead.results[0].requestId);
  await install('deep_lawn');
  await next('deep_lawn', 'property.measure', { propertyId: seed.property, revision: 1 });
  const measured = (await view('deep_lawn')).measurements[0];
  assert.equal(measured.propertyId, seed.property);
  assert.ok(Number(measured.lawn) > 0);
  const quoteId = randomUUID();
  await fixtures.query(
    "INSERT INTO quotes(tenant_id,id,client_id,property_id,quote_number,currency,status) VALUES($1,$2,$3,$4,$5,'USD','draft')",
    [tenant, quoteId, seed.client, seed.property, randomUUID()],
  );
  const link = await value('applyQuoteMeasurement', 'QuoteMeasurementInput', {
    commandId: randomUUID(),
    quoteId,
    measurementId: measured.id,
    revision: 1,
  });
  assert.equal(link.revision, 2);
  assert.match(
    (
      await fixtures.query('SELECT client_message FROM quotes WHERE tenant_id=$1 AND id=$2', [
        tenant,
        quoteId,
      ])
    ).rows[0].client_message,
    /square feet/,
  );
  const ads = await install('google_local_services');
  const booking = await graph(
    'mutation($i:PublishBookingFormInput!){publishBookingForm(input:$i){formId token version}}',
    {
      i: {
        commandId: randomUUID(),
        name: 'Ad assessment',
        slug: 'ad-assessment',
        bookingType: 'assessment',
        approvalRequired: true,
        timezone: 'Etc/UTC',
        accentColor: '#284d36',
        slotIntervalMinutes: 30,
        leadMinutes: 0,
        workWindows: [{ memberId: crew.member, isoWeekday: 1, localStart: '09:00', localEnd: '13:00' }],
        serviceArea: {
          type: 'Polygon',
          coordinates: [
            [
              [0, 0],
              [1, 0],
              [1, 1],
              [0, 1],
              [0, 0],
            ],
          ],
        },
        pages: [
          {
            heading: 'Service request',
            questions: [{ id: randomUUID(), label: 'Project', kind: 'text', required: false }],
          },
        ],
      },
    },
  );
  assert.equal(booking.errors, undefined, JSON.stringify(booking.errors));
  const form = booking.data.publishBookingForm;
  await value('configureGoogleBookingMerchant', 'GoogleBookingMerchantInput', {
    formId: form.formId,
    displayName: 'Service merchant',
    street: '101 Main St',
    city: 'Tacoma',
    region: 'WA',
    postalCode: '98402',
    latitude: 47.25,
    longitude: -122.44,
  });
  const feed = await next('google_local_services', 'booking.publish', {});
  const receipt = (
    await fixtures.query('SELECT result FROM provider_operations WHERE tenant_id=$1 AND id=$2', [
      tenant,
      feed,
    ])
  ).rows[0].result;
  assert.equal(receipt.files.length, 4);
  const action = new URL(receipt.bookingUrl);
  assert.equal(action.searchParams.get('utm_medium'), 'local_services_ads');
  assert.ok(action.pathname.endsWith('/' + form.token));
  const frm = await fetch(host + '/public/forms/' + form.token);
  assert.equal(frm.status, 200);
  assert.equal(
    (
      await fixtures.query(
        "SELECT count(*)::int n FROM provider_sim_objects WHERE tenant_id=$1 AND connection_id=$2 AND remote_key LIKE 'reservewithgoogle.%'",
        [tenant, ads.id],
      )
    ).rows[0].n,
    4,
  );
  const period = randomUUID(),
    payroll = randomUUID(),
    employee = randomUUID(),
    job = randomUUID(),
    category = randomUUID(),
    entry = randomUUID();
  await value('linkProviderMember', 'ProviderMemberInput', {
    provider: 'gusto',
    memberId: crew.member,
    externalKey: employee,
    externalJob: job,
  });
  await fixtures.query(
    "INSERT INTO pay_periods(tenant_id,id,starts_on,ends_on,cadence,status,approved_by) VALUES($1,$2,'2026-10-01','2026-10-07','weekly','approved',$3)",
    [tenant, period, owner.member],
  );
  await fixtures.query(
    "INSERT INTO time_categories(tenant_id,id,code,label,is_payable) VALUES($1,$2,'general','Export labor',true)",
    [tenant, category],
  );
  await fixtures.query(
    "INSERT INTO time_entries(tenant_id,id,member_id,category_id,label_snapshot,is_payable,source,started_at,ended_at,frozen_hourly_minor,currency,approved_by,approved_at,pay_period_id) VALUES($1,$2,$3,$4,'Labor',true,'manual','2026-10-02 08:00Z','2026-10-02 10:00Z',2100,'USD',$5,now(),$6)",
    [tenant, entry, crew.member, category, owner.member, period],
  );
  await fixtures.query(
    "INSERT INTO payroll_extras(tenant_id,member_id,kind,source_id,amount_minor,currency,earned_on,pay_period_id) VALUES($1,$2,'expense_reimbursement',$3,1289,'USD','2026-10-02',$4)",
    [tenant, crew.member, randomUUID(), period],
  );
  await next('gusto', 'payroll.sync', { periodId: period, payrollId: payroll });
  const exported = (
    await fixtures.query(
      'SELECT content FROM provider_sim_objects WHERE tenant_id=$1 AND connection_id=$2 AND remote_key=$3',
      [tenant, gusto.id, 'payroll/' + payroll],
    )
  ).rows[0].content;
  assert.equal(exported.input.employees[0].hours.regular, 7200);
  assert.equal(exported.input.employees[0].reimbursements[0].amount, '12.89');
  assert.equal(exported.processed, false);
  const queued = await value('queueProviderWork', 'ProviderWorkInput', {
    provider: 'azuga',
    commandId: randomUUID(),
    operation: 'fleet.refresh',
    inputs: {},
  });
  const deactivated=await graph('mutation($i:TeamStateInput!){deactivateTeamMember(input:$i){id state}}',{i:{requestId:randomUUID(),memberId:manager.member}});
  assert.equal(deactivated.errors,undefined,JSON.stringify(deactivated.errors));
  assert.equal(
    (
      await fixtures.query('SELECT status FROM connector_jobs WHERE tenant_id=$1 AND id=$2', [
        tenant,
        queued.id,
      ])
    ).rows[0].status,
    'dead',
  );
  assert.equal((await view('azuga')).connection, null);
  await graph('mutation{disconnectProvider(provider:"thumbtack")}');
  const revoked = await fetch(host + '/v1/partner-callbacks/' + tenant + '/thumbtack/' + leads.id, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(revoked.status, 404);
});
