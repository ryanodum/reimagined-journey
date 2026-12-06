import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { seedFieldDay } from '../../apps/mobile/tests/seed-field-day.ts';
import { runPartnerWork } from '../../packages/domains/src/partner-work.ts';
test('Partner agreement revisions, scoped delivery and signed change-order traceability', async (t) => {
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
    contact = randomUUID(),
    template = randomUUID();
  await fixtures.query('INSERT INTO contacts(tenant_id,id,client_id,display_name) VALUES($1,$2,$3,$4)', [
    tenant,
    contact,
    seed.client,
    'Change Signer',
  ]);
  await fixtures.query(
    "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email','scope@example.test',true)",
    [tenant, contact],
  );
  const base = {
    commandId: randomUUID(),
    jobId: seed.job,
    revision: 1,
    templateId: template,
    signerRole: 'Customer',
    contactId: contact,
    includeWorkDetails: true,
  };
  const load = async (kind: string) => {
    const g = await graph('query($j:ID!,$k:String!){jobPartnerAgreements(jobId:$j,kind:$k)}', {
      j: seed.job,
      k: kind,
    });
    assert.equal(g.errors, undefined, JSON.stringify(g.errors));
    return g.data.jobPartnerAgreements;
  };
  const drain = async (cmd: string, expect = 'done') => {
    assert.equal(await runPartnerWork(worker, tenant), true);
    const r = (
      await fixtures.query(
        'SELECT status,last_error_detail FROM connector_jobs WHERE tenant_id=$1 AND id=$2',
        [tenant, cmd],
      )
    ).rows[0];
    assert.equal(r?.status, expect, JSON.stringify(r));
  };
  await value('draftRecurringAgreement', 'JobAgreementInput', base);
  await drain(base.commandId);
  assert.equal((await load('service_contract')).records.length, 1);
  const revised = {
    ...base,
    commandId: randomUUID(),
    scopeMessage: 'Add two drainage trenches on the north approach.',
  };
  await value('requestChangeOrderSignature', 'JobAgreementInput', revised);
  await drain(revised.commandId);
  const change = (await load('change_order')).records[0];
  assert.equal(change.scopeMessage, revised.scopeMessage);
  const send = randomUUID();
  await value('queueProviderWork', 'ProviderWorkInput', {
    provider: 'docusign',
    commandId: send,
    operation: 'agreement.send',
    inputs: { envelopeId: change.id },
  });
  await drain(send);
  await value('simulatePartnerEvent', 'PartnerSimInput', {
    provider: 'docusign',
    inputs: { envelopeId: change.id, outcome: 'signed' },
  });
  const signed = (await load('change_order')).records[0];
  assert.equal(signed.signed, true);
  const pdf = await fetch(host + '/v1/partners/docusign/agreements/' + signed.id + '/document', {
    headers: { authorization: 'Bearer ' + owner.token },
  });
  assert.equal(pdf.status, 200);
  assert.equal(
    Buffer.from(await pdf.arrayBuffer())
      .subarray(0, 5)
      .toString(),
    '%PDF-',
  );
  const denied = await graph(
    'query($j:ID!){jobPartnerAgreements(jobId:$j,kind:"change_order")}',
    { j: seed.job },
    crew.token,
  );
  assert.equal(denied.errors?.[0].extensions.code, 'FORBIDDEN');
  await install('quo');
  const mailInstall = await install('mailchimp');
  const sim = async (kind: string, eventId: string, callId: string, extra: Record<string, string>) =>
    value('simulatePartnerEvent', 'PartnerSimInput', {
      provider: 'quo',
      inputs: { kind, eventId, callId, ...extra },
    });
  const callId = 'abc123',
    phone = '+12065550177';
  await sim('call.summary.completed', 'ev-a', callId, { text: 'Trim garden; return next week.' });
  const result = await sim('call.completed', 'ev-b', callId, { phone });
  assert.ok(result.clientId);
  assert.ok(result.requestId);
  await sim('call.transcript.completed', 'ev-c', callId, { text: 'Please trim the hedge.' });
  await sim('call.transcript.completed', 'ev-c', callId, { text: 'Please trim the hedge.' });
  const notes = await fixtures.query(
    'SELECT n.body,(SELECT count(*) FROM note_links l WHERE(l.tenant_id,l.note_id)=(n.tenant_id,n.id))::int links FROM partner_calls c JOIN field_notes n ON(n.tenant_id,n.id)=(c.tenant_id,c.note_id) WHERE c.tenant_id=$1 AND call_ref=$2',
    [tenant, callId],
  );
  assert.match(notes.rows[0].body, /Please trim the hedge/);
  assert.match(notes.rows[0].body, /return next week/);
  assert.equal(notes.rows[0].links, 2);
  const same = await sim('call.completed', 'ev-d', 'call-two', { phone });
  assert.equal(same.requestId, result.requestId);
  await fixtures.query("UPDATE requests SET status='archived' WHERE tenant_id=$1 AND id=$2", [
    tenant,
    result.requestId,
  ]);
  const later = await sim('call.completed', 'ev-e', 'call-three', { phone });
  assert.notEqual(later.requestId, result.requestId);
  const method = (
    await fixtures.query(
      "SELECT m.id FROM contact_methods m JOIN contacts c ON(c.tenant_id,c.id)=(m.tenant_id,m.contact_id) WHERE c.tenant_id=$1 AND c.client_id=$2 AND m.kind='phone'",
      [tenant, result.clientId],
    )
  ).rows[0].id;
  const ready = await value('startQuoCall', 'QuoDialInput', { clientId: result.clientId, methodId: method });
  assert.equal(ready.uri, 'tel:' + phone);
  const dial = await graph(
    'mutation($c:ID!,$m:ID!,$k:ID!){confirmSimulatedQuoCall(clientId:$c,methodId:$m,commandId:$k)}',
    { c: result.clientId, m: method, k: randomUUID() },
  );
  assert.equal(dial.errors, undefined, JSON.stringify(dial.errors));
  const userTag = randomUUID();
  await fixtures.query("INSERT INTO client_tags(tenant_id,id,label) VALUES($1,$2,'Contract clients')", [
    tenant,
    userTag,
  ]);
  await fixtures.query('INSERT INTO client_tag_assignments(tenant_id,client_id,tag_id) VALUES($1,$2,$3)', [
    tenant,
    seed.client,
    userTag,
  ]);
  await fixtures.query(
    "UPDATE contacts SET communication_preferences=jsonb_build_object('marketingAllowed',true,'emailAllowed',true) WHERE tenant_id=$1 AND id=$2",
    [tenant, contact],
  );
  async function audience() {
    const a = await value('syncMailchimpAudience', 'MailAudienceInput', {
      audience: 'customers',
      commandId: randomUUID(),
    });
    await drain(a.id);
    return (
      await fixtures.query(
        "SELECT content FROM provider_sim_objects WHERE tenant_id=$1 AND connection_id=$2 AND remote_key LIKE 'audience/customers/%'",
        [tenant, mailInstall.id],
      )
    ).rows
      .map((r) => r.content)
      .find((v) => v.email === 'scope@example.test');
  }
  const subscribed = await audience();
  assert.equal(subscribed.status, 'subscribed');
  assert.deepEqual(subscribed.tags, ['Contract clients']);
  await fixtures.query(
    'DELETE FROM client_tag_assignments WHERE tenant_id=$1 AND client_id=$2 AND tag_id=$3',
    [tenant, seed.client, userTag],
  );
  assert.deepEqual((await audience()).tags, []);
  await fixtures.query(
    "INSERT INTO channel_suppressions(tenant_id,address,channel,scope,suppressed_at,reason) VALUES($1,'scope@example.test','email','marketing',now(),'customer')",
    [tenant],
  );
  assert.equal((await audience()).status, 'unsubscribed');
  const zapInstall = await install('zapier'),
    keyResult = await graph('mutation{rotateZapierKey}');
  assert.equal(keyResult.errors, undefined);
  const zapKey = keyResult.data.rotateZapierKey.key;
  async function zap(path: string, method = 'GET', body?: unknown, key = zapKey) {
    const res = await fetch(host + '/v1/partners/zapier' + path, {
      method,
      headers: {
        authorization: 'Bearer ' + key,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }
  async function zapAction(action: string, inputs: Record<string, unknown>, commandId = randomUUID()) {
    const r = await zap('/actions/' + action, 'POST', { commandId, inputs });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  }
  assert.equal((await zap('/me')).status, 200);
  const hook = await zap('/hooks', 'POST', {
    topic: 'client.created',
    targetUrl: 'simulator://zapier/changes',
  });
  assert.equal(hook.status, 200, JSON.stringify(hook.body));
  assert.equal(
    (await zap('/hooks', 'POST', { topic: 'client.created', targetUrl: 'https://example.test/testing' }))
      .status,
    422,
  );
  const create = await zapAction('createClient', { name: 'Zapier customer', phone: '+12065550199' });
  await drain(
    (
      await fixtures.query(
        "SELECT id FROM connector_jobs WHERE tenant_id=$1 AND connection_id=$2 AND operation='zap.deliver' AND status='ready'",
        [tenant, zapInstall.id],
      )
    ).rows[0].id,
  );
  const events = await zap('/events/client.created');
  assert.equal(events.body[0].recordId, create.id);
  assert.equal(events.body[0].fields.name, 'Zapier customer');
  const deliveries = (
    await fixtures.query(
      "SELECT count(*)::int n FROM provider_sim_objects WHERE tenant_id=$1 AND connection_id=$2 AND remote_key LIKE 'zap-event/%'",
      [tenant, zapInstall.id],
    )
  ).rows[0];
  assert.equal(deliveries.n, 1);
  assert.equal((await zapAction('findClient', { search: 'Zapier customer' }))[0].id, create.id);
  await zapAction('addTags', { clientId: create.id, tags: ['Zapier tracked'] });
  const propertyOne = randomUUID(),
    propertyTwo = randomUUID();
  for (const [p, address] of [
    [propertyOne, '100 First Road'],
    [propertyTwo, '101 Second Road'],
  ])
    await fixtures.query(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,$4,'Austin','US')",
      [tenant, p, create.id, address],
    );
  const request = await zapAction('createRequest', {
    clientId: create.id,
    summary: 'Service the first address',
  });
  await zapAction('requestNote', { requestId: request.id, body: 'From customer success.' });
  const quote = await zapAction('createQuote', {
      clientId: create.id,
      summary: 'Share a maintenance estimate',
    }),
    jobKey = randomUUID(),
    job = await zapAction('createJob', { clientId: create.id, title: 'Initial inspection' }, jobKey);
  assert.equal(
    (await zapAction('createJob', { clientId: create.id, title: 'Initial inspection' }, jobKey)).id,
    job.id,
  );
  for (const [table, subject] of [
    ['requests', request.id],
    ['quotes', quote.id],
    ['jobs', job.id],
  ])
    assert.equal(
      (
        await fixtures.query('SELECT property_id FROM ' + table + ' WHERE tenant_id=$1 AND id=$2', [
          tenant,
          subject,
        ])
      ).rows[0].property_id,
      propertyOne,
    );
  assert.equal((await zap('/hooks/' + hook.body.id, 'DELETE')).status, 200);
  const rotated = await graph('mutation{rotateZapierKey}');
  assert.ok(rotated.data.rotateZapierKey.key);
  assert.equal((await zap('/me')).status, 403);

  // The second address has no other work. Archiving its inspection pauses photo delivery.
  const inspection = await graph('mutation($i:CreateJobInput!){createJob(input:$i){id}}', {
    i: {
      requestId: randomUUID(),
      clientId: create.id,
      propertyId: propertyTwo,
      kind: 'one_off',
      title: 'Roof inspection',
    },
  });
  assert.equal(inspection.errors, undefined, JSON.stringify(inspection.errors));
  const inspectionId = inspection.data.createJob.id;
  const camera = await install('companycam');
  async function photoView(jobId: string | null = inspectionId) {
    const data = await graph('query($j:ID){companyCamera(jobId:$j)}', { j: jobId });
    assert.equal(data.errors, undefined, JSON.stringify(data.errors));
    return data.data.companyCamera;
  }
  await value('syncCompanyCamPhoto', 'CameraSyncInput', {
    propertyId: propertyTwo,
    commandId: randomUUID(),
  });
  async function cameraDrain() {
    const due = (
      await fixtures.query(
        "SELECT id FROM connector_jobs WHERE tenant_id=$1 AND connection_id=$2 AND status='ready' AND run_at<=now() ORDER BY run_at,id LIMIT 1",
        [tenant, camera.id],
      )
    ).rows[0];
    if (due) await drain(due.id);
  }
  await cameraDrain();
  const projects = (await photoView()).projects;
  assert.deepEqual(projects.map((p: { id: string }) => p.id), [propertyTwo]);
  const cameraProject = projects[0].remoteId;
  assert.ok(cameraProject);
  const capture = {
    project: cameraProject,
    photoId: 'inspection-a',
    caption: 'Roof valley measured',
    latitude: 30.2672,
    longitude: -97.7431,
    annotated: true,
    capturedAt: '2026-11-21T11:43:14Z',
  };
  async function photo(input: Record<string, unknown>) {
    const d = await value('simulatePartnerEvent', 'PartnerSimInput', {
      provider: 'companycam',
      inputs: input,
    });
    assert.equal(d.accepted, true);
    await cameraDrain();
  }
  await photo(capture);
  await photo(capture);
  let gallery = (await photoView()).files;
  assert.equal(gallery.length, 1);
  assert.ok(gallery[0].original);
  assert.ok(gallery[0].annotated);
  assert.equal(gallery[0].caption, capture.caption);
  assert.equal(gallery[0].longitude, capture.longitude);
  await photo({ ...capture, photoId: 'inspection-b', annotated: false, caption: 'Downspout inspected' });
  assert.equal(
    (
      await fixtures.query(
        'SELECT count(DISTINCT note_id)::int n FROM partner_camera_files WHERE tenant_id=$1',
        [tenant],
      )
    ).rows[0].n,
    1,
  );
  await fixtures.query("UPDATE jobs SET status='archived' WHERE tenant_id=$1 AND id=$2", [tenant, inspectionId]);
  await cameraDrain();
  await photo({ ...capture, photoId: 'inspection-c', capturedAt: '2026-11-22T12:00:00Z' });
  assert.equal((await photoView()).files.length, 2);
  await fixtures.query("UPDATE jobs SET status='active' WHERE tenant_id=$1 AND id=$2", [tenant, inspectionId]);
  await cameraDrain();
  gallery = (await photoView()).files;
  assert.equal(gallery.length, 3);
  assert.equal(
    (
      await fixtures.query(
        'SELECT count(DISTINCT note_id)::int n FROM partner_camera_files WHERE tenant_id=$1',
        [tenant],
      )
    ).rows[0].n,
    2,
  );
  // A newer open inquiry at the same property receives the next photo, while the job keeps its prior three.
  const inquiry = await graph('mutation($i:RecordInquiryInput!){recordInquiry(input:$i){id}}', {
    i: {
      commandId: randomUUID(),
      clientId: create.id,
      propertyId: propertyTwo,
      summary: 'Inspect the roof leak',
    },
  });
  assert.equal(inquiry.errors, undefined, JSON.stringify(inquiry.errors));
  await cameraDrain();
  await photo({ ...capture, photoId: 'leak-detail', annotated: false });
  const routed = (await photoView(null)).files.find((file: { id: string }) => file.id === 'leak-detail');
  assert.equal(routed?.kind, 'request');
  assert.equal(routed.parentId, inquiry.data.recordInquiry.id);
  assert.equal((await photoView()).files.length, 3);
  const foreign = await fetch(host + '/v1/partner-callbacks/' + tenant + '/companycam/' + camera.id, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-fieldwork-signature': 'bad' },
    body: '{}',
  });
  assert.equal(foreign.status, 403);

  await fixtures.query(
    "UPDATE members SET state='deactivated',deactivated_at=now() WHERE tenant_id=$1 AND id<>$2",
    [tenant, owner.member],
  );
  await fixtures.query("UPDATE subscriptions SET plan='Core',included_seats=1 WHERE tenant_id=$1", [tenant]);
  const gated = await graph('mutation($i:QuoDialInput!){startQuoCall(input:$i)}', {
    i: { clientId: result.clientId, methodId: method },
  });
  assert.equal(gated.errors?.[0].extensions.code, 'FORBIDDEN');
  assert.equal((await graph('{mailchimpAudiences}')).errors?.[0].extensions.code, 'FORBIDDEN');
  const allowed = await sim('call.completed', 'ev-f', 'core-call', { phone });
  assert.equal(allowed.clientId, result.clientId);
});
