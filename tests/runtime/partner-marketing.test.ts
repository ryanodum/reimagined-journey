import { runMarketingDelivery } from '../../packages/domains/src/partner-marketing.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { seedFieldDay } from '../../apps/mobile/tests/seed-field-day.ts';
test('SendJim and NiceJob install, respect source permissions and publish single partner effects for real customer work', async (t) => {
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
  const crew = await member('field_crew');
  const link = async (provider: string) => {
    const auth = await value('beginProviderConsent', 'ProviderConsentInput', { provider, mode: 'simulator' });
    return value('completeProviderConsent', 'ProviderInstallInput', { provider, state: auth.state });
  };
  for (const key of ['sendjim', 'nicejob', 'nicejob_sites']) await link(key);
  const rule = (provider: string, topic: string, action: string, template = '', count = 1) =>
    value('configureMarketingPartner', 'MarketingPartnerRuleInput', {
      provider,
      topic,
      action,
      template,
      count,
      active: true,
    });
  const nj = await rule('nicejob', 'job.closed', 'review', 'campaign-autumn'),
    mailRule = await rule('sendjim', 'payment.settled', 'customer_mail', 'thank-you');
  await rule('sendjim', 'job.closed', 'neighbor_mail', 'walking-route', 4);
  const cr = await rule('sendjim', 'client.changed', 'contact');
  const no = await graph('{marketingPartnerWorkspace(provider:"sendjim")}', {}, crew.token);
  assert.ok(no.errors?.length);
  const all = await graph('{marketplaceListings}');
  assert.ok(all.data.marketplaceListings.some((i: any) => i.connectRoute === '/integrations/nicejob_sites'));
  const contact = randomUUID();
  await fixtures.query(
    "INSERT INTO contacts(tenant_id,id,client_id,display_name,billing_contact) VALUES($1,$2,$3,'Taylor Worker',true)",
    [tenant, contact, seed.client],
  );
  await fixtures.query(
    "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email','taylor@example.test',true)",
    [tenant, contact],
  );
  await fixtures.query(
    "UPDATE properties SET address_line='604 Cedar St',city='Austin',region='TX',postal_code='78703',country_code='US' WHERE tenant_id=$1 AND id=$2",
    [tenant, seed.property],
  );
  const pre = async (q: string, variables: Record<string, unknown>) => {
    const r = await graph(q, variables);
    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
    return Object.values(r.data)[0] as any;
  };
  const def = await pre('mutation($o:String!){configureNiceJobSite(origin:$o)}', {
    o: 'https://landscape.example.test',
  });
  const url = host + '/v1/nicejob/forms/' + def.token;
  const form = {
    submissionId: randomUUID(),
    name: 'Garden client',
    email: 'garden@example.test',
    description: 'Replace mulch',
    campaign: 'autumn',
  };
  const submit = (data: Record<string, unknown>, origin = 'https://landscape.example.test') =>
    fetch(url + '/submissions', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
  assert.equal((await fetch(url + '/embed.js')).status, 200);
  assert.equal((await submit(form, 'https://unauthorized.example.test')).status, 403);
  for (let n = 0; n < 2; n++) {
    const r = await submit(form);
    assert.equal(r.status, 202, await r.clone().text());
    assert.deepEqual(await r.json(), { accepted: true });
  }
  assert.equal((await submit({ ...form, name: 'Different' })).status, 409);
  const recorded = await pre('mutation($i:Answers!){importNiceJobSubmission(input:$i)}', { i: form });
  const data = (
    await fixtures.query(
      'SELECT r.origin,r.summary,r.answers FROM requests r WHERE r.tenant_id=$1 AND r.id=$2',
      [tenant, recorded.requestId],
    )
  ).rows[0];
  assert.equal(data.origin, 'integration');
  assert.equal(data.summary, 'Replace mulch');
  assert.equal(data.answers.provider, 'nicejob_sites');
  const rev = (
    await fixtures.query('SELECT version FROM jobs WHERE tenant_id=$1 AND id=$2', [tenant, seed.job])
  ).rows[0].version;
  await pre('mutation($i:JobStatusInput!){setJobStatus(input:$i){id status}}', {
    i: {
      requestId: randomUUID(),
      jobId: seed.job,
      expectedVersion: Number(rev),
      status: 'closed',
      cancelOpenVisits: true,
    },
  });
  const issued = await value('issueFinancialInvoice', 'FinancialIssue', {
    commandId: randomUUID(),
    clientId: seed.client,
    propertyId: seed.property,
    issuedOn: '2026-11-30',
    dueOn: '2026-12-31',
    currency: 'USD',
    lines: [{ description: 'Inspection', quantity: '1', unitPriceMinor: '5400', taxable: false }],
  });
  await value('recordFinancialPayment', 'FinancialRecordPayment', {
    commandId: randomUUID(),
    invoiceId: issued.id,
    amountMinor: '5400',
    method: 'cash',
    receivedOn: '2026-11-30',
  });
  const payment = (
    await fixtures.query('SELECT id FROM payments WHERE tenant_id=$1 AND client_id=$2', [tenant, seed.client])
  ).rows[0];
  await pre('mutation($r:ID!,$s:ID!){scheduleSendJimMail(ruleId:$r,sourceId:$s)}', {
    r: cr.id,
    s: seed.client,
  });
  const q = 'mutation($r:ID!,$s:ID!){enrollNiceJobReview(ruleId:$r,sourceId:$s)}';
  assert.equal(
    (
      await fixtures.query(
        'SELECT count(*)::int n FROM partner_marketing_deliveries WHERE tenant_id=$1 AND rule_id=$2 AND source_id=$3',
        [tenant, nj.id, seed.job],
      )
    ).rows[0].n,
    1,
  );
  const before = await pre(q, { r: nj.id, s: seed.job });
  assert.equal((await pre(q, { r: nj.id, s: seed.job })).id, before.id);
  const mail = (
    await fixtures.query(
      'SELECT id,state FROM partner_marketing_deliveries WHERE tenant_id=$1 AND rule_id=$2 AND source_id=$3',
      [tenant, mailRule.id, payment.id],
    )
  ).rows[0];
  assert.ok(mail, 'A verified payment queues the customer rule automatically');
  for (let n = 0; n < 10 && (await runMarketingDelivery(worker, tenant)); n++) {}
  const outcomes = (
    await fixtures.query(
      'SELECT r.action,d.state,d.detail FROM partner_marketing_deliveries d JOIN partner_marketing_rules r ON (r.tenant_id,r.id)=(d.tenant_id,d.rule_id) WHERE d.tenant_id=$1 ORDER BY r.action',
      [tenant],
    )
  ).rows;
  assert.equal(outcomes.length, 4, JSON.stringify(outcomes));
  assert.ok(
    outcomes.every((r) => r.state === 'simulated'),
    JSON.stringify(outcomes),
  );
  const effects = (
    await fixtures.query(
      "SELECT content FROM provider_sim_objects WHERE tenant_id=$1 AND remote_key LIKE 'delivered/%'",
      [tenant],
    )
  ).rows.map((r) => r.content);
  assert.equal(effects.find((r) => r.action === 'neighbor_mail').count, 4);
  assert.equal(effects.find((r) => r.action === 'customer_mail').person.address.line, '604 Cedar St');
  assert.equal(effects.find((r) => r.action === 'review').template, 'campaign-autumn');
  assert.ok(effects.every((r) => r.person.email === 'taylor@example.test'));
  await pre('mutation{disconnectProvider(provider:"nicejob_sites")}', {});
  assert.equal((await submit({ ...form, submissionId: randomUUID() })).status, 403);
  const second = randomUUID();
  await fixtures.query(
    "INSERT INTO contacts(tenant_id,id,client_id,display_name) VALUES($1,$2,$3,'Morgan Chen')",
    [tenant, second, seed.client],
  );
  await fixtures.query(
    "INSERT INTO audit_events(tenant_id,actor_type,actor_id,event_type,object_type,object_id,safe_diff,request_id) VALUES($1,'member',$2,'contact.edited','client',$3,'{}',$4)",
    [tenant, owner.member, seed.client, randomUUID()],
  );
  await runMarketingDelivery(worker, tenant);
  await runMarketingDelivery(worker, tenant);
  const contacts = (
    await fixtures.query(
      "SELECT DISTINCT content->'person'->>'contactId' ref FROM provider_sim_objects WHERE tenant_id=$1 AND remote_key LIKE 'delivered/%' AND content->>'action'='contact'",
      [tenant],
    )
  ).rows
    .map((x) => x.ref)
    .sort();
  assert.deepEqual(contacts, [contact, second].sort());
  await fixtures.query(
    "INSERT INTO audit_events(tenant_id,actor_type,actor_id,event_type,object_type,object_id,safe_diff,request_id) VALUES($1,'member',$2,'contact.edited','client',$3,'{}',$4)",
    [tenant, owner.member, seed.client, randomUUID()],
  );
  await pre('mutation{disconnectProvider(provider:"sendjim")}', {});
  assert.equal(await runMarketingDelivery(worker, tenant), true);
  const blocked = (
    await fixtures.query(
      "SELECT state FROM partner_marketing_deliveries WHERE tenant_id=$1 AND rule_id=$2 AND state='blocked' LIMIT 1",
      [tenant, cr.id],
    )
  ).rows[0];
  assert.equal(blocked.state, 'blocked');
  await fixtures.query("UPDATE tenants SET country='CA',currency='CAD' WHERE id=$1", [tenant]);
  const refused = await graph('mutation{beginProviderConsent(input:{provider:"sendjim",mode:"simulator"})}');
  assert.ok(refused.errors?.length);
});
