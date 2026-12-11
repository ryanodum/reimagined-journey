import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { Pool } from 'pg';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { supportGuides, supportGuideIndex } from '../../packages/domains/src/support-guides.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { drainRetention } from '../../services/worker/src/retention.ts';

async function workspace(tc: TestContext, plan: 'Solo' | 'Crew' = 'Solo') {
  const tenant = randomUUID();
  const sql = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  const app = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
  const identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const server = await buildServer({ appPool: app, identityPool: identity });
  const origin = await server.listen({ host: '127.0.0.1', port: 0 });
  tc.after(async () => {
    await server.close();
    await Promise.all([sql.end(), app.end(), identity.end()]);
  });
  await sql.query("INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Oak Heating','US','USD','UTC')", [tenant]);
  await sql.query(`INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
    VALUES($1,$2,$3,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),$4)`,
    [tenant, plan, plan === 'Solo' ? 1 : 10, plan === 'Solo' ? 3900 : 9900]);
  async function staff(role: string) {
    const member = randomUUID(), identityId = randomUUID(), session = randomUUID();
    const token = 'fs1.' + tenant + '.' + randomBytes(32).toString('base64url');
    const email = identityId + '@example.test';
    await sql.query('INSERT INTO identities(id,email) VALUES($1,$2)', [identityId, email]);
    await sql.query(`INSERT INTO members(tenant_id,id,identity_id,display_name,state,role_key)
      VALUES($1,$2,$3,'Test member','active',$4)`, [tenant, member, identityId, role]);
    await sql.query(`INSERT INTO access_sessions(tenant_id,id,member_id,access_digest,device_ref,generation,authenticated_at,expires_at)
      VALUES($1,$2,$3,$4,'browser',1,now(),now()+interval '1 day')`,
      [tenant, session, member, createHash('sha256').update(token).digest()]);
    return { member, token, session, email };
  }
  const owner = await staff('owner');
  async function graph(query: string, variables: object = {}, token = owner.token) {
    const response = await server.inject({ method: 'POST', url: '/api/graphql/2026-11-01',
      headers: { authorization: 'Bearer ' + token }, payload: { query, variables } });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  }
  async function read(query: string, variables: object = {}) {
    const result = await graph(query, variables);
    assert.equal(result.errors, undefined, JSON.stringify(result.errors));
    return result.data;
  }
  async function mutate(name: string, type: string, input: object, fields = '{id}') {
    const result = await read(`mutation($i:${type}!){${name}(input:$i)${fields}}`, { i: input });
    return result[name];
  }
  const direct = (url: string, commandId = randomUUID()) =>
    mutate('saveDirectReviewUrl', 'DirectReviewUrlInput', { businessName: 'Oak Heating', reviewUrl: url, commandId }, '{id name}');
  const home = async () => (await read(`{staffWorkspaceHome{setup{account business clients pricebook crew payments quote
    tenantId reviews accounting mobile stripePayments firstWork completedSteps totalSteps}}}`)).staffWorkspaceHome.setup;
  const clock = async (at: string) => sql.query(`INSERT INTO retention_sim_clock(tenant_id,as_of) VALUES($1,$2)
    ON CONFLICT(tenant_id) DO UPDATE SET as_of=excluded.as_of`, [tenant, at]);
  async function drain() {
    for (let n=0; n<64; n++) if (!await drainRetention(sql, tenant, { apiOrigin: origin })) return;
    assert.fail('Retention worker did not drain');
  }
  return { tenant, sql, server, staff, owner, read, graph, mutate, direct, home, clock, drain };
}

test('All 22 guides expose their reading time, category and action in Solo and Crew support', async tc => {
  assert.deepEqual(Object.keys(supportGuides), [
    'getting-started','switching-imports','team-roles','account-security','clients','pricebook','quotes','deposits',
    'online-booking','client-hub','schedule','recurring-jobs','memberships','mobile-offline','job-costing-expenses',
    'timesheets-payroll','billing','stripe-connect','quickbooks-sync','email-sms-10dlc','google-reviews','reports',
  ]);
  for (const guide of Object.values(supportGuides)) {
    assert.ok(guide.readMinutes >= 1 && guide.readMinutes <= 3);
    assert.ok(guide.steps.length >= 4 && guide.steps.length <= 5);
    assert.ok(guide.summary && guide.heading && guide.page && guide.tip && guide.href.startsWith('/'));
  }
  const billing = JSON.stringify(supportGuides.billing);
  assert.doesNotMatch(billing, /progress installment/i);
  assert.match(billing, /deposit/i);
  assert.match(billing, /autopay/i);
  for (const plan of ['Solo','Crew'] as const) {
    const { read } = await workspace(tc, plan);
    const support = (await read('{supportAvailability}')).supportAvailability;
    assert.deepEqual(support.guides, supportGuideIndex);
    assert.equal(support.plan, plan);
    assert.equal(support.asyncTickets, true);
    assert.equal(support.live, false);
    assert.deepEqual(support.channels, ['self_service', 'email']);
  }
});

test('Direct Google links are owner/admin commands with stable profile IDs, strict validation and tenant-scoped setup progress', async tc => {
  const { sql, tenant, staff, graph, direct, owner, home, read } = await workspace(tc, 'Crew');
  const first = await home();
  assert.deepEqual(first, { account: true, business: true, clients: false, pricebook: false, crew: false,
    payments: false, quote: false, tenantId: tenant, reviews: false, accounting: false, mobile: false,
    stripePayments: false, firstWork: false, completedSteps: 1, totalSteps: 8 });
  const command = randomUUID(), initialUrl = 'https://g.page/r/shop/review';
  const listing = await direct(initialUrl, command);
  assert.deepEqual(await direct(initialUrl, command), listing);
  const query = 'mutation($i:DirectReviewUrlInput!){saveDirectReviewUrl(input:$i){id name}}';
  const submit = (url: string, token = owner.token, commandId = randomUUID()) => graph(query, {
    i: { businessName: 'Oak Heating', reviewUrl: url, commandId },
  }, token);
  const admin = await staff('admin'), crew = await staff('field_crew');
  for (const url of ['https://search.google.com/local/writereview?placeid=ChIJ42',
    'https://maps.app.goo.gl/Shop42', 'https://www.google.com/maps/place/Oak', 'https://google.com/maps?q=Oak',
    'https://g.page/r/Caf%C3%A9%20Oak/review']) {
    const result = await submit(url, admin.token);
    assert.deepEqual(result.data.saveDirectReviewUrl, listing);
    assert.equal((await read('{directReviewListing{id reviewUrl}}')).directReviewListing.reviewUrl, url);
  }
  for (const bad of ['http://g.page/r/shop', 'javascript:alert(1)', 'https://evil.example/review','not a URL',
    'https://g.page.evil.example/r/shop', 'https://user:pw@g.page/r/shop', 'https://@g.page/r/shop',
    'https://g.page/nope', 'https://search.google.com/local/writereview', 'https://google.com/mapsBAD',
    'https://maps.app.goo.gl:444/shop', 'https://g.page/r/a b', 'https://g.page/r/a\nb', 'https://g.page/r/%xx',
    'https://g.page/r/%0d%0a', 'https://g.page/r/%00test', 'https://g.page/r/shop?name=%1F', 'https://g.page/r/shop#%7F',
    'https://search.google.com/local/writereview?placeid=%20',
    'https://g.page/r/' + 's'.repeat(500)]) {
    assert.equal((await submit(bad)).errors?.[0]?.extensions.code, 'INVALID_INPUT', JSON.stringify(bad));
  }
  assert.equal((await submit(initialUrl, crew.token)).errors[0].extensions.code, 'FORBIDDEN');
  assert.equal((await submit('https://maps.app.goo.gl/other', owner.token, command)).errors[0].extensions.code, 'CONFLICT');
  assert.deepEqual((await sql.query(`SELECT a.provider_object_id,a.credential_vault_ref,a.verified_at IS NOT NULL verified,
    a.revoked_at,p.verification_state FROM social_accounts a JOIN business_profiles p
    ON (a.tenant_id,a.id)=(p.tenant_id,p.social_account_id) WHERE a.tenant_id=$1`, [tenant])).rows,
    [{provider_object_id: 'direct:' + tenant, credential_vault_ref: 'direct:review-url', verified: true,
      revoked_at: null, verification_state: 'verified'}]);
  const updated = await home();
  assert.equal(updated.reviews, true);
  assert.equal(updated.completedSteps, 2);
  await sql.query(`INSERT INTO accounting_connections(tenant_id,provider,account_ref,credential_ref,country,profile,sync_on,authorized_by)
    VALUES($1,'qbo',$3,'vault:test','US','current','sent',$2)`, [tenant,owner.member,randomUUID()]);
  await sql.query(`UPDATE access_sessions SET device_ref='fieldwork-android',refresh_expires_at=now()+interval '1 month'
    WHERE tenant_id=$1 AND id=$2`, [tenant,owner.session]);
  const connected = await home();
  assert.equal(connected.accounting, true);
  assert.equal(connected.mobile, true);
  assert.equal(connected.completedSteps, 4);
  await sql.query("UPDATE access_sessions SET device_ref='browser' WHERE tenant_id=$1", [tenant]);
  const device = randomUUID();
  await sql.query(`INSERT INTO field_devices(tenant_id,id,member_id,install_key,platform) VALUES($1,$2,$3,$4,'ios')`,
    [tenant,device,owner.member,randomUUID()]);
  await sql.query(`INSERT INTO field_push_subscriptions(tenant_id,device_id,member_id,session_id,mode,token,enabled)
    VALUES($1,$2,$3,$4,'simulator','test-push',true)`, [tenant,device,owner.member,owner.session]);
  assert.equal((await home()).mobile, true);
  const other = await workspace(tc);
  assert.equal((await other.home()).reviews, false);
  assert.equal((await other.read('{directReviewListing{id}}')).directReviewListing, null);
  assert.deepEqual(await read('{retentionAvailable reviewAutomationAvailable}'),
    { retentionAvailable: false, reviewAutomationAvailable: true });
});

test('Review setup counts active direct and connected listings and drops when the last listing is revoked', async tc => {
  const { tenant, sql, direct, mutate, home } = await workspace(tc);
  const url = 'https://g.page/r/oak/review';
  const directListing = await direct(url);
  const connectedListing = await mutate('connectReviewListing', 'GoogleListingInput', {
    commandId: randomUUID(), locationId: 'local-main',
  });
  async function revoke(profileId: string) {
    const result = await sql.query(`UPDATE social_accounts a SET revoked_at=now() FROM business_profiles p
      WHERE (a.tenant_id,a.id)=(p.tenant_id,p.social_account_id) AND p.tenant_id=$1 AND p.id=$2`, [tenant, profileId]);
    assert.equal(result.rowCount, 1);
  }
  await revoke(directListing.id);
  assert.equal((await home()).reviews, true, 'The connected Google listing is still active');
  await revoke(connectedListing.id);
  const revoked = await home();
  assert.equal(revoked.reviews, false);
  assert.equal(revoked.completedSteps, 1);
  await direct(url);
  const restored = await home();
  assert.equal(restored.reviews, true);
  assert.equal(restored.completedSteps, 2);
});

test('Direct review rules queue real job, visit and payment events via platform email and verified DB SMS and enforce a six-month cooldown', async tc => {
  const { tenant, owner, sql, server, mutate, direct, clock, drain, home } = await workspace(tc);
  const reviewUrl = 'https://g.page/r/oak-heating/review';
  const listing = await direct(reviewUrl);
  const env = {
    FSM_QUOTE_MESSAGES_MODE: 'production', FSM_QUOTE_MESSAGING_ACCOUNTS: '{}',
    FSM_PLATFORM_FROM_EMAIL: 'service@example.test', RESEND_API_KEY: 'test-only',
    FSM_QUOTE_WEBHOOK_ORIGIN: 'https://callbacks.example.test',
  };
  for (const [key,value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    tc.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  await clock('2027-02-01T12:00:00Z');
  await sql.query(`INSERT INTO communication_settings(tenant_id,company_reply_email,business_timezone,twilio_subaccount_sid,
    sms_from_e164,sms_registration_state) VALUES($1,'office@example.test','UTC',$2,'+16175550100','verified')`,
    [tenant,'AC'+'1'.repeat(32)]);
  const rule = (event: string, channel: string) => mutate('saveReviewRule','RetentionReviewInput', {
    commandId: randomUUID(), event, channel, profileId: listing.id, enabled: true, delayMinutes: 30,
    message: 'How was the service?', followupDays: [], followupMessage: 'Thank you.',
  });
  async function customer(name: string, phone: string) {
    const clientId = randomUUID(), propertyId = randomUUID(), contact = randomUUID();
    await sql.query("INSERT INTO clients(tenant_id,id,kind,display_name,created_by) VALUES($1,$2,'person',$3,$4)",
      [tenant,clientId,name,owner.member]);
    await sql.query(`INSERT INTO contacts(tenant_id,id,client_id,display_name,communication_preferences)
      VALUES($1,$2,$3,$4,'{"emailAllowed":true,"smsAllowed":true}')`, [tenant,contact,clientId,name]);
    await sql.query(`INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary)
      VALUES($1,$2,'email',$3,true),($1,$2,'phone',$4,true)`, [tenant,contact,clientId+'@example.test',phone]);
    await sql.query(`INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code)
      VALUES($1,$2,$3,'8 Main Street','Boston','US')`, [tenant,propertyId,clientId]);
    return { clientId, propertyId };
  }
  async function job(person: Awaited<ReturnType<typeof customer>>, visit = false) {
    return mutate('createJob','CreateJobInput',{ ...person,requestId: randomUUID(),kind:'one_off',title:'Furnace service',
      visits: visit ? [{day:'2027-02-01',durationMinutes:45,tzid:'UTC',memberIds:[owner.member]}] : [] },
    '{id version visits{id version}}');
  }
  async function close(person: Awaited<ReturnType<typeof customer>>) {
    const work = await job(person);
    await mutate('setJobStatus','JobStatusInput',{ requestId:randomUUID(),jobId:work.id,expectedVersion:work.version,status:'closed',cancelOpenVisits:true });
  }
  const asks = async (client: string) => (await sql.query(`SELECT d.channel,d.body,d.state,
    a.next_eligible_at = a.dispatch_reserved_at + interval '6 months' AS cooldown
    FROM retention_deliveries d JOIN review_asks a ON (a.tenant_id,a.id)=(d.tenant_id,d.review_ask_id)
    WHERE d.tenant_id=$1 AND d.client_id=$2 ORDER BY d.due_at`, [tenant,client])).rows;
  const email = await customer('Boiler repair','+16175550101'), sms = await customer('Furnace tune-up','+16175550102');
  await rule('job.closed','email');
  await close(email);
  await drain();
  assert.deepEqual(await asks(email.clientId), [{channel:'email',body:'How was the service?\n\n'+reviewUrl,state:'queued',cooldown:null}]);
  await rule('job.closed','sms');
  await close(sms);
  await drain();
  assert.deepEqual(await asks(sms.clientId), [{channel:'sms',body:'How was the service?\n\n'+reviewUrl,state:'queued',cooldown:null}]);
  assert.equal((await home()).firstWork,true);
  assert.equal((await home()).quote,false);
  // Delivery is due only after switching to the local mailbox. No external provider is contacted.
  process.env.FSM_QUOTE_MESSAGES_MODE = 'simulator';
  await clock('2027-02-01T12:31:00Z');
  await drain();
  for (const person of [email,sms]) {
    const [sent] = await asks(person.clientId);
    assert.equal(sent.state,'delivered');
    assert.equal(sent.cooldown,true);
    await close(person);
    await drain();
    assert.equal((await asks(person.clientId)).length,1);
  }
  const onsite = await customer('Electrical check','+16175550103');
  await rule('visit.completed','email');
  const visit = (await job(onsite, true)).visits[0];
  await mutate('completeJobVisit','CompleteJobVisitInput',{requestId:randomUUID(),visitId:visit.id,expectedVersion:visit.version},'{visitId}');
  await drain();
  assert.equal((await asks(onsite.clientId))[0].body, 'How was the service?\n\n'+reviewUrl);
  const billed = await customer('Cleaning visit','+16175550104');
  await rule('invoice.paid','email');
  const invoice = await mutate('issueFinancialInvoice','FinancialIssue',{ ...billed,commandId:randomUUID(),currency:'USD',
    issuedOn:'2027-02-01',dueOn:'2027-02-01',lines:[{description:'Cleaning',quantity:'1',unitPriceMinor:'9900',taxable:false}] },'');
  await mutate('recordFinancialPayment','FinancialRecordPayment',{commandId:randomUUID(),invoiceId:invoice.id,
    amountMinor:'9900',receivedOn:'2027-02-01',method:'cash'},'');
  await drain();
  assert.equal((await asks(billed.clientId))[0].body, 'How was the service?\n\n'+reviewUrl);

  await sql.query("UPDATE communication_settings SET sms_registration_state='submitted' WHERE tenant_id=$1", [tenant]);
  await assert.rejects(() => rule('job.closed', 'sms'), /Verify a dedicated messaging number/);
  const blocked = await customer('Pending SMS registration','+16175550105');
  await close(blocked);
  await drain();
  assert.deepEqual(await asks(blocked.clientId), []);

  await sql.query("UPDATE communication_settings SET sms_registration_state='verified' WHERE tenant_id=$1", [tenant]);
  await clock('2027-08-01T12:32:00Z');
  await close(sms);
  await drain();
  assert.equal((await asks(sms.clientId)).length, 2, 'The customer becomes eligible six calendar months after dispatch');

  await sql.query(`INSERT INTO payment_gateways(tenant_id,provider,country,merchant_ref,credential_ref,enabled)
    VALUES($1,'stripe_connect','US',$2,'vault:test',true)`, [tenant,'acct_'+randomUUID()]);
  await sql.query(`INSERT INTO catalog_items(tenant_id,kind,name,currency,unit_cost_minor,unit_price_minor)
    VALUES($1,'service','Tune-up','USD',3000,9900)`, [tenant]);
  await sql.query(`INSERT INTO accounting_connections(tenant_id,provider,account_ref,credential_ref,country,profile,sync_on,authorized_by)
    VALUES($1,'qbo',$3,'vault:test','US','current','sent',$2)`, [tenant,owner.member,randomUUID()]);
  const password = randomUUID();
  await sql.query('UPDATE identities SET password_hash=$2 WHERE email=$1', [owner.email, await hashPassword(password)]);
  async function signIn(deviceRef: string) {
    const response = await server.inject({ method: 'POST', url: '/v1/session/login',
      payload: { tenantId: tenant, email: owner.email, password, deviceRef } });
    assert.equal(response.statusCode, 200, response.body);
    assert.ok(response.json().refreshToken);
  }
  await signIn('staff-web');
  await signIn('fieldwork-web');
  const web = await home();
  assert.equal(web.mobile, false);
  assert.equal(web.completedSteps, 7);
  await signIn('fieldwork-ios');
  const ready = await home();
  assert.equal(ready.mobile, true);
  assert.equal(ready.crew, false);
  assert.equal(ready.quote, false);
  assert.equal(ready.completedSteps, 8, 'Solo can finish with a first job and one member');
  assert.equal(ready.totalSteps, 8);
});
