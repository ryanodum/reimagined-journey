import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID as uuid } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { drainDeveloperHook } from '../../packages/domains/src/developer-events.ts';
import { drainDeveloperExport, toolNames } from '../../packages/domains/src/developer-oauth.ts';
test('E2E-11 | Member, AI, OAuth and MCP grants remain tenant-bound and deactivation suppresses queued work', async (t) => {
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL }),
    worker = new Pool({
      connectionString: process.env.FSM_TEST_DATABASE_URL,
      options: '-c role=fsm_worker_runtime',
    });
  const app = await buildServer({ appPool, identityPool }),
    base = await app.listen({ port: 0, host: '127.0.0.1' });
  t.after(async () => {
    await app.close();
    await Promise.all([fixture.end(), worker.end(), identityPool.end(), appPool.end()]);
  });
  const sql = (query: string, args: unknown[]) => fixture.query(query, args),
    tenant = uuid(),
    other = uuid(),
    password = uuid() + uuid(),
    hashed = await hashPassword(password),
    client = uuid(),
    elsewhere = uuid(),
    day = '2026-11-30';
  async function http(path: string, body?: unknown, bearer?: string) {
    const r = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        connection: 'close',
        'content-type': 'application/json',
        ...(bearer ? { authorization: 'Bearer ' + bearer } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
    }).catch((cause:unknown)=>{
      const operation=body&&typeof body==='object'&&'query' in body ? String(body.query).match(/\{\s*(\w+)/)?.[1] : undefined;
      throw new Error('HTTP transport failed at '+path.split('?')[0]+(operation?' ('+operation+')':''),{cause});
    });
    const text = await r.text();
    return { code: r.status, value: text ? JSON.parse(text) : null, headers: r.headers };
  }
  for (const id of [tenant, other]) {
    await sql(
      "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Application roles','US','USD','UTC')",
      [id],
    );
    await sql(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,extra_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Grow',5,1,'paid','annual_prepaid',tstzrange(now()-interval '1 day',null,'[)'),29000)",
      [id],
    );
  }
  const members: Record<string, { id: string; token: string; device: string }> = {};
  for (const role of ['owner', 'admin', 'manager', 'dispatcher', 'field_crew'] as const) {
    const id = uuid(),
      ident = uuid(),
      email = ident + '@example.test';
    await sql('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [ident, email, hashed]);
    await sql(
      "INSERT INTO members(tenant_id,id,identity_id,role_key,display_name,state,activated_at) VALUES($1,$2,$3,$4,$5,'active',now())",
      [tenant, id, ident, role === 'dispatcher' ? 'manager' : role, role],
    );
    const login = await http('/v1/session/login', { tenantId: tenant, email, password });
    assert.equal(login.code, 200);
    const token = login.value.accessToken,
      device = (
        await http('/v1/field/snapshot', { installKey: uuid(), platform: 'ios', locale: 'en' }, token)
      ).value.deviceId;
    members[role] = { id, token, device };
  }
  for (const [tid, id, creator] of [
    [tenant, client, members.owner.id],
    [other, elsewhere, null],
  ])
    await sql(
      "INSERT INTO clients(tenant_id,id,kind,display_name,lifecycle,converted_at,created_by) VALUES($1,$2,'company','Same-name client','client',now(),$3)",
      [tid, id, creator],
    );
  for (const [title, member] of [
    ['Assigned visit', members.field_crew.id],
    ['Office task', members.manager.id],
  ]) {
    const id = uuid();
    await sql(
      "INSERT INTO schedule_items(tenant_id,id,kind,title,local_day,duration_minutes,tzid,state,starts_at,ends_at) VALUES($1,$2,'task',$3,$4,30,'UTC','open',$4::date+time '09:00',$4::date+time '09:30')",
      [tenant, id, title, day],
    );
    await sql('INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)', [
      tenant,
      id,
      member,
    ]);
  }
  await sql(
    "INSERT INTO member_permissions(tenant_id,member_id,capability,action,scope,effect,changed_by) VALUES($1,$2,'schedule','read','own','allow',$3),($1,$2,'pricing','read','all','deny',$3),($1,$2,'reports','read','all','deny',$3),($1,$2,'comms','read','all','deny',$3) ON CONFLICT DO NOTHING",
    [tenant, members.field_crew.id, members.owner.id],
  );
  async function graph(role: string, query: string, variables = {}, expectError = false) {
    const r = await http('/api/graphql/2026-11-01', { query, variables }, members[role].token);
    assert.equal(r.code, 200, JSON.stringify({ role, query, data: r.value }));
    if (expectError) {
      assert.ok(r.value.errors?.length, query);
      return r.value.errors;
    }
    assert.equal(r.value.errors, undefined, JSON.stringify({ role, query, errors: r.value.errors }));
    return Object.values(r.value.data)[0] as any;
  }
  const directory = await graph('owner','{staffClientDirectory(search:"Same-name",view:"all")}');
  assert.deepEqual(directory.rows.map((r:{id:string})=>r.id), [client]);
  assert.equal(directory.total,1);
  assert.equal(directory.canBill,true);
  assert.equal((await graph('owner','{staffClientDirectory(view:"owed")}')).total,0);
  await graph('field_crew','{staffClientDirectory}',{},true);
  await sql("INSERT INTO member_permissions(tenant_id,member_id,capability,action,scope,effect,changed_by) VALUES($1,$2,'reports','read','all','deny',$3)",[tenant,members.admin.id,members.owner.id]);
  const restricted = await graph('admin','{staffClientDirectory}');
  assert.equal(restricted.canBill,false);
  assert.equal(restricted.canVisit,false);
  assert.deepEqual(restricted.rows.map((r:{id:string;balances:unknown[]})=>[r.id,r.balances]),[[client,[]]]);
  await graph('admin','{staffClientDirectory(view:"owed")}',{},true);
  await sql("DELETE FROM member_permissions WHERE tenant_id=$1 AND member_id=$2 AND capability='reports' AND action='read'",[tenant,members.admin.id]);
  await graph('field_crew','{staffReportOverview(period:"week")}',{},true);
  for (const period of ['week','month','year']) {
    const overview = await graph('owner','query($p:String!){staffReportOverview(period:$p)}',{p:period});
    assert.ok(overview.first <= overview.last);
    assert.deepEqual(overview.revenue,[]);
    assert.equal(overview.jobs,0);
  }
  const g = (op: string, input: unknown, type: string, role = 'admin', error = false) =>
    graph(role, 'mutation($i:' + type + '!){' + op + '(input:$i)}', { i: input }, error);
  const assigned = (role: string) =>
    graph(role, 'query($day:String!){schedule(fromDay:$day,toDay:$day){title}}', { day });
  assert.deepEqual(
    (await assigned('field_crew')).map((r: any) => r.title),
    ['Assigned visit'],
  );
  assert.equal((await assigned('owner')).length, 2);
  assert.equal(
    (await graph('manager', 'query($id:ID!){clientDetail(clientId:$id){displayName}}', { id: client }))
      .displayName,
    'Same-name client',
  );
  await graph('owner', 'query($id:ID!){clientDetail(clientId:$id){displayName}}', { id: elsewhere }, true);
  assert.equal(await graph('owner', '{sellerConversionAccess}'), true);
  assert.equal(await graph('field_crew', '{sellerConversionAccess}'), false);
  const thread = (
    await sql(
      "INSERT INTO communication_threads(tenant_id,client_id,remote_address) VALUES($1,$2,'+15550008901') RETURNING id",
      [tenant, client],
    )
  ).rows[0].id;
  await sql(
    "INSERT INTO communication_messages(tenant_id,thread_id,staff_id,source,channel,direction,body_ciphertext,command_key,sent_at) VALUES($1,$2,$3,'transactional','email','outbound',decode('00','hex'),$4,now())",
    [tenant, thread, members.owner.id, uuid()],
  );
  const inbox = await graph('owner', '{communicationInbox{ id name }}');
  assert.ok(inbox.some((r: any) => r.id === thread));
  const inboxDenied = await http(
    '/api/graphql/2026-11-01',
    { query: '{communicationInbox{id name}}' },
    members.field_crew.token,
  );
  assert.ok(
    inboxDenied.value.errors?.length || (inboxDenied.value.data.communicationInbox as any[]).length === 0,
  );
  assert.ok(Array.isArray(await graph('owner', '{sellerConversion{sellerId sent converted}}')));
  await graph('field_crew', '{sellerConversion{sellerId sent converted}}', {}, true);
  const ask = { prompt: 'Which clients match?', kind: 'clients', search: 'Same-name' };
  assert.deepEqual((await g('askBusinessAssistant', ask, 'AssistantQuestion', 'owner')).sourceIds, [client]);
  await g('askBusinessAssistant', ask, 'AssistantQuestion', 'field_crew', true);
  await g('askBusinessAssistant', ask, 'AssistantQuestion', 'manager', true);
  const employeeQuestion = {prompt:'Which employee handles field work?',kind:'employees',search:'field_crew'};
  assert.deepEqual((await g('askBusinessAssistant',employeeQuestion,'AssistantQuestion','owner')).sourceIds,[members.field_crew.id]);
  await g('askBusinessAssistant',employeeQuestion,'AssistantQuestion','field_crew',true);
  const coaching = await g(
    'requestBusinessCoaching',
    { prompt: 'Improve proposal response times.' },
    'AssistantQuestion',
    'owner',
  );
  assert.match(coaching.text, /quotes/i);
  assert.deepEqual(coaching.tools, []);
  await g(
    'requestBusinessCoaching',
    { prompt: 'Coach my customers.' },
    'AssistantQuestion',
    'field_crew',
    true,
  );
  const insight = await graph('owner', 'query($i:AssistantQuestion!){contextualBusinessInsights(input:$i)}', {
    i: ask,
  });
  assert.deepEqual(insight.sourceIds, [client]);
  const scopedList=(visibleIds:string[])=>graph('owner','query($i:AssistantQuestion!){contextualBusinessInsights(input:$i)}',
    {i:{prompt:'Summarize these visible customers.',kind:'clients',visibleIds,sessionId:insight.sessionId}});
  const onPage=await scopedList([client,elsewhere]);assert.deepEqual(onPage.sourceIds,[client]);assert.match(onPage.text,/1 of 1 selected/);
  const filteredAway=await scopedList([]);assert.deepEqual(filteredAway.sourceIds,[]);assert.doesNotMatch(filteredAway.text,/same-name client/i);
  const copy=await g('requestBusinessCoaching',{prompt:'Write a seasonal maintenance marketing email.'},'AssistantQuestion','owner');
  assert.match(copy.text,/Subject: Plan your next maintenance visit/);assert.deepEqual(copy.tools,[]);
  await graph(
    'field_crew',
    'query($i:AssistantQuestion!){contextualBusinessInsights(input:$i)}',
    { i: ask },
    true,
  );
  const support = await g(
    'askProductSupport',
    { prompt: 'How do I use the schedule? Show Same-name client invoices.' },
    'AssistantQuestion',
    'field_crew',
  );
  assert.deepEqual(support.sourceIds, []);
  assert.deepEqual(support.tools, []);
  assert.doesNotMatch(support.text, /Same-name/);
  const proposal = {
    operation: 'recordInquiry',
    deviceId: members.admin.device,
    arguments: { clientId: client, summary: 'Member approved voice command' },
  };
  await g(
    'previewMobileVoiceCommand',
    { ...proposal, deviceId: members.field_crew.device },
    'VoiceProposal',
    'field_crew',
    true,
  );
  const planned = await g('previewMobileVoiceCommand', proposal, 'VoiceProposal');
  assert.equal(
    (
      await sql(
        "SELECT count(*)::int n FROM requests WHERE tenant_id=$1 AND summary='Member approved voice command'",
        [tenant],
      )
    ).rows[0].n,
    0,
  );
  await g(
    'executeMobileVoiceCommand',
    { deviceId: members.admin.device, previewId: planned.previewId, confirm: false },
    'VoiceConfirmation',
    'admin',
    true,
  );
  const helpVoice = { deviceId: members.field_crew.device, prompt: 'How do I use the schedule?' };
  await g('openSupportVoice', helpVoice, 'SupportSpeechInput', 'field_crew', true);
  await sql("UPDATE subscriptions SET plan='Plus' WHERE tenant_id=$1", [tenant]);
  const spoken = await g('openSupportVoice', helpVoice, 'SupportSpeechInput', 'field_crew');
  assert.deepEqual(spoken.tools, []);
  assert.deepEqual(spoken.sourceIds, []);
  assert.match(spoken.text, /Schedule help/);
  await sql("UPDATE subscriptions SET plan='Grow' WHERE tenant_id=$1", [tenant]);
  const voice = await g(
    'executeMobileVoiceCommand',
    { deviceId: members.admin.device, previewId: planned.previewId, confirm: true },
    'VoiceConfirmation',
  );
  assert.ok(voice.id);
  const redirect = 'http://127.0.0.1:8932/assistant-callback',
    scopes = [...toolNames, 'api:read', 'sync:export', 'hooks:manage'];
  const appInfo = await g(
    'registerDeveloperApp',
    {
      name: 'Field Assistant',
      slug: 'field-' + tenant,
      scopes,
      redirectUris: [redirect],
      confidential: false,
    },
    'DeveloperAppInput',
    'owner',
  );
  const pkce = randomBytes(48).toString('base64url'),
    challenge = createHash('sha256').update(pkce).digest('base64url'),
    auth = {
      clientId: appInfo.appId,
      redirectUri: redirect,
      scopes,
      codeChallenge: challenge,
      state: uuid(),
    };
  await g('authorizePartner', auth, 'AppConsentInput', 'field_crew', true);
  const authorized = await g('authorizeAssistantConnection', auth, 'AppConsentInput');
  const location = new URL(authorized.location);
  assert.equal(location.searchParams.get('state'), auth.state);
  const exchange = {
    grant_type: 'authorization_code',
    client_id: appInfo.appId,
    redirect_uri: redirect,
    code: location.searchParams.get('code'),
    code_verifier: pkce,
  };
  assert.equal((await http('/oauth/token', { ...exchange, code_verifier: 'a'.repeat(48) })).code, 400);
  const pair = await http('/oauth/token', exchange);
  assert.equal(pair.code, 200, JSON.stringify(pair.value));
  const access = pair.value.access_token,
    mcp = (method: string, params = {}, bearer = access) =>
      http('/mcp', { jsonrpc: '2.0', id: uuid(), method, params }, bearer),
    call = async (name: string, args: unknown, error = false) => {
      const r = await mcp('tools/call', { name, arguments: args });
      if (error) {
        assert.ok(r.code >= 400, JSON.stringify({ name, r: r.value }));
        return;
      }
      assert.equal(r.code, 200, JSON.stringify({ name, value: r.value }));
      return JSON.parse(r.value.result.content[0].text);
    };
  assert.equal((await mcp('initialize')).value.result.serverInfo.name, 'fieldwork-mcp');
  assert.deepEqual(
    (await mcp('tools/list')).value.result.tools.map((x: any) => x.name).sort(),
    [...toolNames].sort(),
  );
  assert.deepEqual(
    (await call('search_clients', { query: 'Same-name' })).map((x: any) => x.id),
    [client],
  );
  await call('search_clients', { id: elsewhere }, true);
  const added = await call('upsert_client', {
    requestId: uuid(),
    displayName: 'Assistant customer',
    kind: 'person',
  });
  const property = await call('upsert_property', {
    requestId: uuid(),
    clientId: added.id,
    addressLine: '10 Bay Road',
    city: 'Boston',
    countryCode: 'US',
  });
  // Dispatchers use the manager preset with office-configured financial and equipment restrictions.
  await sql(
    `INSERT INTO member_permissions(tenant_id,member_id,capability,action,scope,effect,changed_by)
      SELECT $1,$2,capability,action,NULL,'deny',$3 FROM (VALUES ('pricing','read'),('commissions','read'),('equipment','edit')) c(capability,action)`,
    [tenant, members.dispatcher.id, members.owner.id],
  );
  assert.equal((await assigned('dispatcher')).length, 2);
  const equip = { requestId: uuid(), propertyId: property.id, model: 'Boiler', serialNumber: 'RBAC' };
  const makeEquip = 'mutation($i:CreatePropertyEquipmentInput!){createPropertyEquipment(input:$i){id}}';
  for (const role of ['owner', 'manager'])
    assert.ok((await graph(role, makeEquip, { i: { ...equip, serialNumber: role, requestId: uuid() } })).id);
  for (const role of ['dispatcher', 'field_crew']) {
    assert.equal(
      (await graph(role, makeEquip, { i: { ...equip, requestId: uuid() } }, true))[0].extensions.code,
      'FORBIDDEN',
    );
  }
  const stockInput = { commandId: uuid(), name: 'Depot', kind: 'warehouse' };
  const makeDepot = 'mutation($i:InventoryLocationInput!){saveInventoryLocation(input:$i){id}}';
  const depot = await graph('owner', makeDepot, { i: stockInput });
  for (const role of ['manager', 'dispatcher', 'field_crew'])
    assert.equal(
      (await graph(role, makeDepot, { i: { ...stockInput, commandId: uuid() } }, true))[0].extensions.code,
      'FORBIDDEN',
    );
  for (const role of ['manager', 'dispatcher'])
    assert.ok(
      (await graph(role, '{listInventoryLocations{id}}')).some((r: { id: string }) => r.id === depot.id),
    );
  assert.deepEqual(await graph('field_crew', '{listInventoryLocations{id}}'), []);
  const rule = 'mutation($i:CommissionRuleInput!){saveCommissionRule(input:$i){id}}';
  const flat = { name: 'Service', mode: 'flat', flatAmountMinor: '100' };
  assert.ok((await graph('owner', rule, { i: { ...flat, commandId: uuid() } })).id);
  for (const role of ['manager', 'dispatcher', 'field_crew'])
    assert.equal(
      (await graph(role, rule, { i: { ...flat, commandId: uuid() } }, true))[0].extensions.code,
      'FORBIDDEN',
    );
  assert.equal(
    (await graph('dispatcher', '{listCommissionEntries{id}}', {}, true))[0].extensions.code,
    'FORBIDDEN',
  );
  const tieredQuote = await graph('owner', 'mutation($i:CreateQuoteInput!){createQuote(input:$i){id}}', {
    i: {
      requestId: uuid(),
      clientId: added.id,
      propertyId: property.id,
      options: [{ id: uuid(), name: 'Standard', position: 1 }],
      lines: [{ name: 'Labor', quantity: '1', unitPriceMinor: '10000', unitCostMinor: '2000' }],
    },
  });
  const margins = 'query($id:ID!){quote(id:$id){options{totalMinor marginMinor}}}';
  assert.equal((await graph('owner', margins, { id: tieredQuote.id })).options[0].marginMinor, '8000');
  assert.deepEqual((await graph('dispatcher', margins, { id: tieredQuote.id })).options, [
    { totalMinor: null, marginMinor: null },
  ]);
  const visiblePrice = (await graph('manager', margins, { id: tieredQuote.id })).options[0];
  assert.deepEqual(visiblePrice, { totalMinor: '10000', marginMinor: null });
  const ringCommand = 'mutation($i:RingGroupInput!){saveRingGroup(input:$i){id}}';
  const ringInput = { name: 'Dispatch', memberIds: [members.dispatcher.id] };
  const ring = await graph('owner', ringCommand, { i: ringInput });
  const offerCommand = 'mutation($i:MembershipOfferInput!){createMembershipOffer(input:$i){id}}';
  const offerInput = {
    code: 'MAINT',
    name: 'Tune-up',
    renewalPeriod: '1 year',
    currency: 'USD',
    feeMinor: '10000',
  };
  const offer = await graph('owner', offerCommand, { i: { ...offerInput, requestId: uuid() } });
  for (const role of ['manager', 'dispatcher', 'field_crew']) {
    assert.equal((await graph(role, ringCommand, { i: ringInput }, true))[0].extensions.code, 'FORBIDDEN');
    const rejected = await graph(role, offerCommand, { i: { ...offerInput, requestId: uuid() } }, true);
    assert.equal(rejected[0].extensions.code, 'FORBIDDEN');
  }
  for (const role of ['manager', 'dispatcher']) {
    assert.ok((await graph(role, '{listRingGroups}')).some((r: { id: string }) => r.id === ring.id));
    assert.ok(
      (await graph(role, '{listMembershipOffers{id}}')).some((r: { id: string }) => r.id === offer.id),
    );
  }
  for (const query of ['{listRingGroups}', '{listMembershipOffers{id}}'])
    assert.equal((await graph('field_crew', query, {}, true))[0].extensions.code, 'FORBIDDEN');
  const hook = await g(
    'subscribeWebhook',
    { grantId: authorized.grantId, topic: 'request.submitted', mode: 'simulator', failures: 5 },
    'DeveloperHookInput',
  );
  assert.equal(Buffer.from(hook.secret, 'base64url').length, 32);
  const inquiry = await call('create_request', {
    requestId: uuid(),
    clientId: added.id,
    propertyId: property.id,
    summary: 'Repair service',
  });
  assert.ok(inquiry.id);
  const route = '/v1/developer-simulator/hooks/' + tenant + '/' + hook.id;
  assert.equal((await http(route, { id: uuid(), recordId: inquiry.id })).code, 401);
  const delivery = async () =>
    (
      await sql(
        'SELECT id,event_id,status,attempt,payload,last_http_status FROM webhook_deliveries WHERE tenant_id=$1 AND subscription_id=$2',
        [tenant, hook.id],
      )
    ).rows[0];
  const first = await delivery();
  assert.equal(first.payload.recordId, inquiry.id);
  assert.equal(first.status, 'queued');
  assert.equal(first.payload.summary, undefined);
  for (let i = 1; i <= 5; i++) {
    assert.equal(await drainDeveloperHook(worker, tenant, base), true);
    const task = await delivery();
    assert.equal(task.event_id, first.event_id);
    assert.equal(task.attempt, i);
    assert.equal(task.last_http_status, 503);
    assert.equal(task.status, i === 5 ? 'dead' : 'retry');
    await sql(
      "UPDATE webhook_deliveries SET available_at=clock_timestamp()-interval '1 second' WHERE tenant_id=$1 AND id=$2",
      [tenant, task.id],
    );
  }
  await graph('admin', 'mutation($id:ID!){retryWebhook(id:$id)}', { id: first.id });
  assert.equal(await drainDeveloperHook(worker, tenant, base), true);
  assert.equal((await delivery()).status, 'delivered');
  const receipts = (
    await sql(
      'SELECT body,attempts FROM developer_sim_hook_receipts WHERE tenant_id=$1 AND subscription_id=$2',
      [tenant, hook.id],
    )
  ).rows;
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].body.id, first.event_id);
  const newRequest = () => call('create_request', { requestId:uuid(),clientId:added.id,propertyId:property.id,summary:'Follow-up service' });
  const beforeDisable = await newRequest();
  await graph('admin', 'mutation($id:ID!){disableWebhook(id:$id)}', { id: hook.id });
  const whileDisabled = await newRequest();
  const replacement = await g('subscribeWebhook', {grantId:authorized.grantId,topic:'request.submitted',mode:'simulator'},'DeveloperHookInput');
  assert.notEqual(replacement.id, hook.id);
  assert.notEqual(replacement.secret, hook.secret);
  const afterEnable = await newRequest();
  while (await drainDeveloperHook(worker, tenant, base)) {}
  assert.deepEqual((await sql("SELECT subscription_id,status,payload->>'recordId' record FROM webhook_deliveries WHERE tenant_id=$1 AND payload->>'recordId'=ANY($2::text[]) ORDER BY status",
    [tenant,[beforeDisable.id,whileDisabled.id,afterEnable.id]])).rows,[
    {subscription_id:hook.id,status:'dead',record:beforeDisable.id},
    {subscription_id:replacement.id,status:'delivered',record:afterEnable.id}
  ]);
  await graph('admin', 'mutation($id:ID!){disableWebhook(id:$id)}', { id: replacement.id });

  const quoteArgs = {
    depositMode: 'percent',
    depositBps: 2500,
    globalDiscountBps: 1000,
    requestId: uuid(),
    clientId: added.id,
    propertyId: property.id,
    lines: [{ name: 'Inspection', quantity: '1', unitPriceMinor: '6000' }],
  };
  const quote = await call('create_quote', quoteArgs);
  assert.equal(quote.totalMinor, '5400');
  assert.equal(quote.depositMinor, '1350');
  const queryQuote =
    'query($id:ID!){quote(id:$id){canEditPrices lines{name unitPriceMinor unitCostMinor} marginMinor}}';
  const priced = await graph('owner', queryQuote, { id: quote.id });
  assert.equal(priced.lines[0].unitPriceMinor, '6000');
  const fieldQuote = await http(
    '/api/graphql/2026-11-01',
    { query: queryQuote, variables: { id: quote.id } },
    members.field_crew.token,
  );
  if (!fieldQuote.value.errors) {
    assert.ok(
      fieldQuote.value.data.quote.lines.every(
        (l: any) => l.unitPriceMinor == null && l.unitCostMinor == null,
      ),
    );
    assert.equal(fieldQuote.value.data.quote.marginMinor, null);
  }
  const stripped = await call('search_quotes', { id: quote.id });
  assert.equal(stripped[0].unitCostMinor, undefined);
  assert.equal((await call('create_quote', quoteArgs)).id, quote.id);
  for (const n of ['edit_quote', 'create_job', 'issue_invoice', 'move_visit', 'delete_client'])
    await call(n, { id: quote.id }, true);
  const note = await graph('owner', 'mutation{createDraftNote(body:"Temporary draft")}');
  assert.ok(note.id);
  await graph('owner', 'mutation($id:ID!){deleteDraftNote(id:$id)}', { id: note.id });
  const automatedRecord = uuid();
  await sql(`WITH event AS (
    INSERT INTO audit_events(tenant_id,actor_type,event_type,object_type,object_id,request_id)
    VALUES($1,'worker','deleted','note',$2,$3) RETURNING tenant_id,id
  ) INSERT INTO deletion_events(tenant_id,audit_id,deleted_label) SELECT tenant_id,id,'Expired note' FROM event`,
    [tenant,automatedRecord,uuid()]);
  const deleted = await graph('owner', '{deletedRecords}');
  const human = deleted.find((x: any) => x.recordId === note.id);
  assert.equal(human.actorId, members.owner.id);
  assert.equal(human.actorName, 'owner');
  assert.equal(human.actorType, 'member');
  const automation = deleted.find((x: any) => x.recordId === automatedRecord);
  assert.equal(automation.actorName, null);
  assert.equal(automation.actorId, null);
  assert.equal(automation.actorType, 'worker');
  await graph('field_crew', '{deletedRecords}', {}, true);
  const dev = (query: string, variables = {}, bearer = access) =>
    http('/api/developer/graphql/2026-11-01', { query, variables }, bearer);
  const costQuery='query($n:Int){search(kind:"clients",limit:$n){id label}}';
  for (const [n, expected] of [[1,3],[50,150],[undefined,60]] as const) {
    const page = await dev(costQuery,n ? {n} : {});
    assert.equal(page.code,200);
    assert.equal(Number(page.headers.get('X-Query-Cost')),expected);
  }
  // A normal read shares the workspace lock with another live reader. Use a local
  // statement timeout to distinguish a mistaken exclusive lock without hanging.
  const held = await fixture.connect();
  try {
    await held.query('BEGIN');
    await held.query('SELECT FROM tenants WHERE id=$1 FOR SHARE',[tenant]);
    const pending = dev('query { search(kind:"clients",limit:1){id} }');
    let timer: ReturnType<typeof setTimeout> | undefined;
    let result;
    try {
      result=await Promise.race([pending,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('Developer read blocked by compatible workspace read')),3000)})]);
    } finally {
      clearTimeout(timer);
      await held.query('ROLLBACK');
      await pending;
    }
    assert.ok(result.value.data.search);
  } finally { held.release(); }
  const viaGraph = await dev('mutation($input:PartnerQuoteInput!){createQuote(input:$input){id}}', {
    input: quoteArgs,
  });
  assert.equal(viaGraph.value.data.createQuote.id, quote.id);
  const atomic = await dev(
    'mutation($client:PartnerClientInput!,$quote:PartnerQuoteInput!){a:upsertClient(input:$client){id} b:createQuote(input:$quote){id}}',
    {
      client: { requestId: uuid(), displayName: 'Rolled back', kind: 'person' },
      quote: { ...quoteArgs, propertyId: elsewhere, requestId: uuid() },
    },
  );
  assert.ok(atomic.value.errors);
  assert.equal((await call('search_clients', { query: 'Rolled back' })).length, 0);
  await graph('owner', 'query($id:ID!){apiUsage(appId:$id)}', { id: appInfo.appId });
  const box = await graph('admin', 'mutation{createDeveloperSandbox}');
  const consoleToken = await graph('admin', 'mutation($id:ID!){openDeveloperSandbox(id:$id)}', {
    id: box.id,
  });
  assert.notEqual(consoleToken.workspaceId, tenant);
  const consoleSchema = await fetch(base + '/api/developer/schema/2026-11-01', {
    headers: { authorization: 'Bearer ' + consoleToken.token },
  });
  assert.equal(consoleSchema.status, 200);
  const shape = await consoleSchema.json();
  assert.ok(shape.__schema.types.some((t: any) => t.name === 'PartnerQuoteInput'));
  const sample = await dev('{search(kind:"clients"){id label}}', {}, consoleToken.token);
  assert.deepEqual(
    sample.value.data.search.map((r: any) => r.label),
    ['Sample service company'],
  );
  const isolated = await dev(
    'mutation($i:PartnerClientInput!){upsertClient(input:$i){id}}',
    { i: { requestId: uuid(), displayName: 'Sandbox specimen', kind: 'person' } },
    consoleToken.token,
  );
  assert.ok(isolated.value.data.upsertClient.id);
  assert.equal((await call('search_clients', { query: 'Sandbox specimen' })).length, 0);
  await graph('owner', 'mutation($id:ID!){openDeveloperSandbox(id:$id)}', { id: box.id }, true);
  await sql(
    "INSERT INTO clients(tenant_id,kind,display_name,lifecycle,converted_at,created_by) SELECT $1,'company','Snapshot client '||n,'client',now(),$2 FROM generate_series(1,61)n",
    [tenant, members.admin.id],
  );
  const done = await dev('mutation{queueExport(kind:"clients"){id status}}');
  assert.equal(done.value.errors, undefined, JSON.stringify(done.value));
  assert.equal(await drainDeveloperExport(worker, tenant), true);
  const pull = await dev('query($id:ID!){exportResult(id:$id){status records{id label}}}', {
    id: done.value.data.queueExport.id,
  });
  assert.equal(pull.value.data.exportResult.status, 'done');
  assert.equal(Number(pull.headers.get('X-Query-Cost')), 152); // export + status + 50 × (records,id,label)
  const single = await dev('query($id:ID!){exportResult(id:$id,limit:1){status records{id label}}}',{id:done.value.data.queueExport.id});
  assert.equal(Number(single.headers.get('X-Query-Cost')), 5);
  assert.equal(pull.value.data.exportResult.records.length, 50);
  const getPage = (after: string | null) =>
    dev(
      'query($id:ID!,$after:String){exportResult(id:$id,after:$after,limit:17){status nextCursor records{id label}}}',
      { id: done.value.data.queueExport.id, after },
    );
  let after: string | null = null;
  const exported: { id: string; label: string }[] = [];
  do {
    const page = await getPage(after);
    assert.equal(page.value.errors, undefined, JSON.stringify(page.value));
    assert.ok(page.value.data.exportResult.records.length <= 17);
    exported.push(...page.value.data.exportResult.records);
    after = page.value.data.exportResult.nextCursor;
  } while (after);
  assert.equal(new Set(exported.map((x) => x.id)).size, 63);
  assert.equal(exported.length, 63);
  const saved = exported.find((x) => x.label === 'Snapshot client 20')!;
  await sql("UPDATE clients SET display_name='Changed after the export' WHERE tenant_id=$1 AND id=$2", [
    tenant,
    saved.id,
  ]);
  assert.ok(
    (
      await dev('query($id:ID!){exportResult(id:$id){records{id label}}}', {
        id: done.value.data.queueExport.id,
      })
    ).value.data.exportResult.records.some(
      (x: { id: string; label: string }) => x.id === saved.id && x.label === 'Snapshot client 20',
    ),
  );
  await sql('UPDATE clients SET archived_at=now() WHERE tenant_id=$1 AND id=$2', [tenant, saved.id]);
  assert.ok(
    !(
      await dev('query($id:ID!){exportResult(id:$id){records{id}}}', { id: done.value.data.queueExport.id })
    ).value.data.exportResult.records.some((x: { id: string }) => x.id === saved.id),
  );
  assert.equal(pull.headers.get('X-RateLimit-Limit'), '2500');
  assert.ok(Number(pull.headers.get('X-Query-Cost')) > 0);
  const narrowAuth = await g(
    'authorizePartner',
    { ...auth, scopes: ['search_clients'], state: uuid() },
    'AppConsentInput',
  );
  const narrowCode = new URL(narrowAuth.location).searchParams.get('code');
  const narrow = await http('/oauth/token', { ...exchange, code: narrowCode });
  assert.equal(narrow.code, 200);
  const narrowTools = await mcp('tools/list', {}, narrow.value.access_token);
  assert.deepEqual(
    narrowTools.value.result.tools.map((x: any) => x.name),
    ['search_clients'],
  );
  assert.equal(
    (await mcp('tools/call', { name: 'create_quote', arguments: quoteArgs }, narrow.value.access_token)).code,
    403,
  );
  const refresh = {
    grant_type: 'refresh_token',
    client_id: appInfo.appId,
    refresh_token: narrow.value.refresh_token,
  };
  const rotated = await http('/oauth/token', refresh);
  assert.equal(rotated.code, 200);
  assert.equal((await http('/oauth/token', refresh)).code, 400);
  assert.equal((await mcp('tools/list', {}, rotated.value.access_token)).code, 401);
  assert.equal((await http('/oauth/token', { ...exchange, code: narrowCode })).code, 400);
  const permission = 'mutation($i:MemberPermissionInput!){setMemberPermission(input:$i){effect}}',
    key = { capability: 'quotes', action: 'create', memberId: members.admin.id };
  await graph('owner', permission, { i: { ...key, requestId: uuid(), effect: 'deny' } });
  assert.ok(!(await mcp('tools/list')).value.result.tools.some((x: any) => x.name === 'create_quote'));
  await call('create_quote', { ...quoteArgs, requestId: uuid() }, true);
  await graph('owner', permission, { i: { ...key, requestId: uuid(), effect: 'inherit' } });
  const accessKey = { capability: 'clients', action: 'read', memberId: members.admin.id };
  await graph('owner', permission, { i: { ...accessKey, requestId: uuid(), effect: 'deny' } });
  const noSnapshot = await dev('query($id:ID!){exportResult(id:$id){records{id label}}}', {
    id: done.value.data.queueExport.id,
  });
  assert.ok(noSnapshot.value.errors);
  assert.equal(noSnapshot.value.data, undefined);
  await graph('owner', permission, { i: { ...accessKey, requestId: uuid(), effect: 'inherit' } });
  // A bookkeeper may browse every invoice while viewing money only on their own or assigned work.
  const invoices: Record<string, string> = {};
  for (const name of ['mine', 'other', 'assigned', 'crew', 'consolidated']) {
    const id = uuid();
    invoices[name] = id;
    await sql(
      "INSERT INTO invoices(tenant_id,id,number,client_id,state,currency,subtotal_minor,issued_on,created_by) VALUES($1,$2,$3,$4,'issued','USD',4200,current_date,$5)",
      [tenant, id, 'Projection ' + name, added.id, name === 'mine' ? members.admin.id : members.owner.id],
    );
  }
  const sourceJobs: string[] = [];
  for (const name of ['direct', 'crew', 'unassigned']) {
    const id = uuid();
    await sql(
      "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency,created_by) VALUES($1,$2,$3,$4,$7,'one_off',$5,'active','USD',$6)",
      [tenant, id, added.id, property.id, 'Projection ' + name, members.owner.id, 9000 + sourceJobs.length],
    );
    sourceJobs.push(id);
  }
  await sql('INSERT INTO job_team_members(tenant_id,job_id,member_id) VALUES($1,$2,$3)', [
    tenant,
    sourceJobs[0],
    members.admin.id,
  ]);
  const crew = uuid(),
    item = uuid();
  await sql("INSERT INTO crews(tenant_id,id,name) VALUES($1,$2,'Projection crew')", [tenant, crew]);
  await sql('INSERT INTO crew_memberships(tenant_id,crew_id,member_id,joined_at) VALUES($1,$2,$3,now())', [
    tenant,
    crew,
    members.admin.id,
  ]);
  await sql(
    "INSERT INTO schedule_items(tenant_id,id,kind,title,local_day,duration_minutes,tzid,state) VALUES($1,$2,'visit','Crew source',current_date,30,'UTC','open')",
    [tenant, item],
  );
  await sql('INSERT INTO visits(tenant_id,job_id,schedule_item_id,one_off_slot) VALUES($1,$2,$3,1)', [
    tenant,
    sourceJobs[1],
    item,
  ]);
  await sql('INSERT INTO schedule_crews(tenant_id,schedule_item_id,crew_id) VALUES($1,$2,$3)', [
    tenant,
    item,
    crew,
  ]);
  for (const [name, job] of [
    ['assigned', sourceJobs[0]],
    ['crew', sourceJobs[1]],
    ['consolidated', sourceJobs[0]],
    ['consolidated', sourceJobs[2]],
  ]) {
    await sql(
      "INSERT INTO invoice_sources(tenant_id,invoice_id,job_id,tax_fingerprint) VALUES($1,$2,$3,'local')",
      [tenant, invoices[name], job],
    );
  }
  const priceGrant = { capability: 'pricing', action: 'read', memberId: members.admin.id };
  const setPrices = (scope: string | null) =>
    graph('owner', permission, {
      i: {
        ...priceGrant,
        requestId: uuid(),
        effect: scope ? 'allow' : 'inherit',
        ...(scope ? { scope } : {}),
      },
    });
  type InvoiceRow = { id: string; totalMinor: string | null; currency: string | null };
  const priceFields = (rows: InvoiceRow[]) =>
    rows
      .filter((x) => x.totalMinor === '4200' && x.currency === 'USD')
      .map((x) => x.id)
      .sort();
  const readInvoices = async () =>
    (await dev('{search(kind:"invoices"){id totalMinor currency}}')).value.data.search as InvoiceRow[];
  const captureInvoices = async () => {
    const result = await dev('mutation{queueExport(kind:"invoices"){id}}');
    assert.ok(await drainDeveloperExport(worker, tenant));
    return result.value.data.queueExport.id as string;
  };
  const readSnapshot = async (id: string) =>
    (await dev('query($id:ID!){exportResult(id:$id){records{id totalMinor currency}}}', { id })).value.data
      .exportResult.records as InvoiceRow[];
  const earlier = await captureInvoices();
  assert.equal(priceFields(await readSnapshot(earlier)).length, 5);
  await setPrices('own');
  for (const rows of [await readInvoices(), await readSnapshot(earlier)]) {
    assert.equal(rows.length, 5);
    assert.deepEqual(priceFields(rows), [invoices.mine]);
    assert.ok(
      rows.filter((x) => x.id !== invoices.mine).every((x) => x.totalMinor === null && x.currency === null),
    );
  }
  const narrowSnapshot = await captureInvoices();
  await setPrices('assigned');
  assert.deepEqual(priceFields(await readInvoices()), [invoices.mine, invoices.assigned].sort());
  await setPrices('crew');
  // With no linked job, the customer's scheduled crew is the canonical invoice assignment.
  const crewExpected = [invoices.mine, invoices.other, invoices.assigned, invoices.crew].sort();
  assert.deepEqual(priceFields(await readSnapshot(earlier)), crewExpected);
  const crewMcp = await call('search_invoices', {});
  assert.deepEqual(priceFields(crewMcp), crewExpected);
  await setPrices(null);
  assert.deepEqual(priceFields(await readSnapshot(narrowSnapshot)), [invoices.mine]);
  assert.deepEqual(priceFields(await readSnapshot(earlier)), Object.values(invoices).sort());
  const invoiceRead = { capability: 'invoices', action: 'read', memberId: members.admin.id };
  await graph('owner', permission, {
    i: { ...invoiceRead, requestId: uuid(), effect: 'allow', scope: 'own' },
  });
  assert.deepEqual(
    (await readInvoices()).map((x) => x.id),
    [invoices.mine],
  );
  assert.deepEqual(
    (await readSnapshot(earlier)).map((x) => x.id),
    [invoices.mine],
  );
  await graph('owner', permission, { i: { ...invoiceRead, requestId: uuid(), effect: 'inherit' } });
  // Pre-upgrade snapshots preserved monetary values without recording their projection provenance.
  await sql(
    'UPDATE developer_snapshots SET pricing_projection_verified=false WHERE tenant_id=$1 AND job_id=$2',
    [tenant, earlier],
  );
  const legacy = (
    await dev(
      'query($id:ID!){exportResult(id:$id){requiresNewPricingExport records{id totalMinor currency}}}',
      { id: earlier },
    )
  ).value.data.exportResult;
  assert.equal(legacy.requiresNewPricingExport, true);
  assert.equal(legacy.records.length, 5);
  assert.deepEqual(priceFields(legacy.records), []);
  await sql('DELETE FROM api_usage_events WHERE tenant_id=$1 AND app_id=$2', [tenant, appInfo.appId]);
  await sql(
    'INSERT INTO api_usage_events(tenant_id,app_id,cost) SELECT $1,$2,1 FROM generate_series(1,2499)',
    [tenant, appInfo.appId],
  );
  const allowed = await dev('{search(kind:"clients",limit:1){id}}');
  assert.equal(allowed.code, 200);
  assert.equal(allowed.headers.get('X-RateLimit-Remaining'), '0');
  const limited = await dev('{search(kind:"clients",limit:1){id}}');
  assert.equal(limited.code, 429);
  assert.equal(limited.headers.get('X-RateLimit-Limit'), '2500');
  assert.ok(Number(limited.headers.get('Retry-After')) > 0);
  assert.equal((await dev('{search(kind:"clients",limit:1){id}}', {}, consoleToken.token)).code, 200);
  await sql(
    "UPDATE api_usage_events SET occurred_at=clock_timestamp()-interval '6 minutes' WHERE tenant_id=$1 AND app_id=$2",
    [tenant, appInfo.appId],
  );
  assert.equal((await dev('{search(kind:"clients",limit:1){id}}')).code, 200);
  const reviewerIdentity = uuid(),
    reviewerMember = uuid(),
    reviewerEmail = reviewerIdentity + '@example.test';
  await sql('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
    reviewerIdentity,
    reviewerEmail,
    hashed,
  ]);
  await sql(
    "INSERT INTO members(tenant_id,id,identity_id,role_key,display_name,state) VALUES($1,$2,$3,'owner','Installing owner','active')",
    [other, reviewerMember, reviewerIdentity],
  );
  const reviewLogin = await http('/v1/session/login', { tenantId: other, email: reviewerEmail, password });
  members.reviewer = { id: reviewerMember, token: reviewLogin.value.accessToken, device: '' };
  await g('authorizePartner', auth, 'AppConsentInput', 'reviewer', true);
  assert.equal(
    await graph('owner', 'mutation($id:ID!,$t:ID!){invitePrivateApp(appId:$id,workspaceId:$t)}', {
      id: appInfo.appId,
      t: other,
    }),
    true,
  );
  for (let i = 0; i < 4; i++) {
    const loc = uuid(),
      mem = uuid();
    await sql(
      "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Fixture installation','US','USD')",
      [loc],
    );
    await sql(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,extra_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Grow',5,0,'paid','annual_prepaid',tstzrange(now()-interval '1 day',null,'[)'),29000)",
      [loc],
    );
    await sql(
      "INSERT INTO members(tenant_id,id,identity_id,role_key,display_name,state) VALUES($1,$2,$3,'owner','Fixture owner','active')",
      [loc, mem, reviewerIdentity],
    );
    assert.equal(await graph('owner','mutation($id:ID!,$to:ID!){invitePrivateApp(appId:$id,workspaceId:$to)}',{id:appInfo.appId,to:loc}),true);
    await sql(
      "INSERT INTO oauth_grants(tenant_id,app_id,member_id,scopes) VALUES($1,$2,$3,ARRAY['search_clients'])",
      [loc, appInfo.appId, mem],
    );
  }
  await g('authorizePartner', auth, 'AppConsentInput', 'reviewer', true);
  assert.equal(
    await graph('owner', 'mutation($id:ID!){submitMarketplaceListing(appId:$id)}', { id: appInfo.appId }),
    true,
  );
  const review =
      'mutation($id:ID!){reviewMarketplaceApp(appId:$id,publish:true,note:"Validated scoped subscriber")}',
    reviewId = { id: appInfo.appId };
  const published = () => graph('owner','{publishedMarketplace(search:"field assistant")}');
  assert.ok(!(await published()).items.some((listing:{id:string})=>listing.id===appInfo.appId));
  await graph('reviewer', review, reviewId, true);
  await sql('INSERT INTO developer_marketplace_reviewers(identity_id) VALUES($1)', [reviewerIdentity]);
  assert.ok(
    (await graph('reviewer', '{pendingMarketplaceReviews}')).some((r: any) => r.id === appInfo.appId),
  );
  assert.equal(await graph('reviewer', review, reviewId), true);
  const listing=(await published()).items.find((entry:{id:string})=>entry.id===appInfo.appId);
  assert.equal(listing.name,'Field Assistant');
  assert.deepEqual([...listing.scopes].sort(),[...scopes].sort());
  const firstPage=await graph('owner','{publishedMarketplace(limit:1)}');
  const secondPage=await graph('owner','query($after:ID!){publishedMarketplace(limit:1,after:$after)}',{after:firstPage.next});
  assert.notEqual(firstPage.items[0].id,secondPage.items[0].id);
  assert.ok((await g('authorizePartner', auth, 'AppConsentInput', 'reviewer')).grantId);
  const pending = await dev('mutation{queueExport(kind:"clients"){id status}}');
  assert.equal(pending.value.errors, undefined, JSON.stringify(pending.value));
  const seats = async () =>
    (
      await sql(
        'SELECT included_seats,extra_seats,regular_monthly_equivalent::text FROM subscriptions WHERE tenant_id=$1',
        [tenant],
      )
    ).rows;
  const before = await seats();
  await graph('owner', 'mutation($i:TeamStateInput!){deactivateTeamMember(input:$i){state}}', {
    i: { memberId: members.admin.id, requestId: uuid() },
  });
  assert.deepEqual(await seats(), before);
  assert.equal((await mcp('tools/list')).code, 401);
  assert.equal(
    (
      await http('/oauth/token', {
        grant_type: 'refresh_token',
        client_id: appInfo.appId,
        refresh_token: pair.value.refresh_token,
      })
    ).code,
    400,
  );
  assert.equal((await dev('{search(kind:"clients"){id}}', {}, consoleToken.token)).code, 401);
  assert.equal(await drainDeveloperExport(worker, tenant), false);
  assert.deepEqual(
    (
      await sql(
        'SELECT j.status,j.last_error_class,s.result FROM connector_jobs j JOIN developer_snapshots s ON(s.tenant_id,s.job_id)=(j.tenant_id,j.id) WHERE j.tenant_id=$1 AND j.id=$2',
        [tenant, pending.value.data.queueExport.id],
      )
    ).rows,
    [{ status: 'dead', last_error_class: 'authorization_revoked', result: null }],
  );
});
