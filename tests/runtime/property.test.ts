import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import {
  rentCastPropertyData,
  openAiPropertyResearch,
  propertyAdapters,
} from '../../packages/connectors/src/property.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';

const address = {
  addressLine: '12 Garden Lane',
  city: 'Burlington',
  region: 'VT',
  postalCode: '05401',
  countryCode: 'US',
};
const now = new Date('2026-11-30T12:00:00.000Z');

test('RentCast transport checks the matched parcel, strips owner data, converts units and records provenance', async () => {
  const calls: string[] = [];
  let subject = 'one',
    missing = false;
  const data = rentCastPropertyData('example-key', async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.rentcast.io');
    assert.equal(url.searchParams.get('address'), '12 Garden Lane, Burlington, VT 05401');
    assert.equal(new Headers(init?.headers).get('X-Api-Key'), 'example-key');
    assert.equal(init?.redirect, 'error');
    calls.push(url.pathname);
    if (missing) return new Response(null, { status: 404 });
    if (url.pathname === '/v1/properties')
      return Response.json([{ id: 'one', yearBuilt: 1995, lotSize: 1000, squareFootage: 1500, owner: 'Private Owner' }]);
    return Response.json({ price: 600000.44, subjectProperty: { id: subject } });
  });
  const fact = await data.lookup(address, now);
  assert.deepEqual(calls.sort(), ['/v1/avm/value', '/v1/properties']);
  assert.deepEqual(fact, {
    provider: 'RentCast',
    reference: 'one',
    builtYear: 1995,
    lotAreaSqm: 92.9,
    livingAreaSqm: 139.35,
    homeValueMinor: '60000044',
    observedAt: now.toISOString(),
  });
  subject = 'two';
  assert.equal((await data.lookup(address, now))?.homeValueMinor, null);
  missing = true;
  assert.equal(await data.lookup(address, now), null);
  await assert.rejects(data.lookup({ ...address, countryCode: 'CA' }, now), /US properties/);
});

test('grounded research sends only known facts and returns provider provenance; local answers are deterministic', async () => {
  const adapters = propertyAdapters({ FSM_PROPERTY_MODE: 'simulator' });
  const fact = await adapters.data.lookup(address, now);
  assert.ok(fact);
  assert.deepEqual(await adapters.data.lookup(address, now), fact);
  assert.match(
    (await adapters.research.answer('When was this property built?', fact)).text,
    new RegExp(String(fact.builtYear))
  );
  assert.match((await adapters.research.answer('Who lives there?', fact)).text, /does not establish/);
  const llm = openAiPropertyResearch('example-key', 'example-model', async (input, init) => {
    assert.equal(String(input), 'https://api.openai.com/v1/responses');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer example-key');
    const payload = JSON.parse(String(init?.body));
    assert.equal(payload.store, false);
    const question = JSON.parse(payload.input);
    assert.deepEqual(Object.keys(question.source).sort(), [
      'builtYear',
      'estimatedValueMinorUSD',
      'livingAreaSqm',
      'lotAreaSqm',
      'observedAt',
      'provider',
    ]);
    return Response.json({
      status: 'completed',
      id: 'resp_example',
      model: 'example-model-100',
      output: [
        {
          type: 'message',
          content: [{ type: 'output_text', text: 'The source reports ' + fact.builtYear + '.' }],
        },
      ],
    });
  });
  assert.equal((await llm.answer('When was this property built?', fact)).reference, 'resp_example');
});

test('OPS020–021 restrict reports by country, entitlement, permission and tenant, and preserve the exact research source', async (t) => {
  assert.ok(
    process.env.FSM_TEST_DATABASE_URL && process.env.FSM_DATABASE_URL && process.env.FSM_IDENTITY_DATABASE_URL
  );
  process.env.FSM_PROPERTY_MODE = 'simulator';
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const server = await buildServer({ appPool, identityPool });
  t.after(async () => {
    await server.close();
    await Promise.all([admin.end(), appPool.end(), identityPool.end()]);
  });
  const origin = await server.listen({ host: '127.0.0.1', port: 0 });
  const identity = randomUUID(),
    email = identity + '@example.test',
    password = 'Property entitlement test password';
  await admin.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
    identity,
    email,
    await hashPassword(password),
  ]);
  async function account(country: string, plan: string) {
    const tenant = randomUUID(),
      client = randomUUID(),
      us = randomUUID(),
      ca = randomUUID(),
      member = randomUUID();
    await admin.query(
      "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Property business',$2,$3)",
      [tenant, country, country==='CA'?'CAD':'USD']
    );
    await admin.query(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,$2,$3,'paid','month_to_month',tstzrange(now()-interval '1 hour',null,'[)'),9900)",
      [tenant, plan, plan === 'Plus' ? 5 : 1]
    );
    await admin.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Owner','owner','active')",
      [tenant, member, identity]
    );
    await admin.query("INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,'Client','person')", [
      tenant,
      client,
    ]);
    await admin.query(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,region,country_code) VALUES($1,$2,$4,'12 Garden Lane','Burlington','VT','US'),($1,$3,$4,'12 Garden Lane','Toronto','ON','CA')",
      [tenant, us, ca, client]
    );
    const response = await fetch(origin + '/v1/session/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: tenant, email, password }),
    });
    assert.equal(response.status, 200);
    const token = ((await response.json()) as { accessToken: string }).accessToken;
    return { tenant, client, member, us, ca, token };
  }
  async function gql<T>(
    token: string,
    query: string,
    variables: object
  ): Promise<{ data: T; errors?: { message: string; extensions: { code: string } }[] }> {
    const response = await fetch(origin + GRAPHQL_PATH, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(response.status, 200);
    return (await response.json()) as {
      data: T;
      errors?: { message: string; extensions: { code: string } }[];
    };
  }
  const us = await account('US', 'Core'),
    ca = await account('CA', 'Plus'),
    plus = await account('US', 'Plus');
  const links = 'query($id:ID!){propertyIntelligenceLinks(clientId:$id)}';
  const report = 'query($id:ID!){propertyEnrichment(propertyId:$id){facts{id} answers{id} canResearch}}';
  const lookup =
    'mutation($id:ID!){refreshPropertyEnrichment(propertyId:$id){id provider reference homeValueMinor builtYear lotAreaSqm}}';
  const research =
    'mutation($id:ID!,$q:String!,$key:ID!){researchProperty(propertyId:$id,question:$q,commandId:$key){id answer source{id reference} provider model reference}}';
  assert.deepEqual((await gql(us.token, links, { id: us.client })).data, { propertyIntelligenceLinks: [] });
  assert.equal((await gql(us.token, lookup, { id: us.us })).errors?.[0].extensions.code, 'FORBIDDEN');
  assert.deepEqual((await gql(ca.token, links, { id: ca.client })).data, { propertyIntelligenceLinks: [] });
  assert.deepEqual((await gql(plus.token, links, { id: plus.client })).data, {
    propertyIntelligenceLinks: [plus.us],
  });
  assert.equal((await gql(plus.token, report, { id: us.us })).errors?.[0].extensions.code, 'NOT_FOUND');
  await admin.query(
    "INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount) VALUES($1,'sales_pipeline',tstzrange(now()-interval '1 hour',null,'[)'),4900)",
    [us.tenant]
  );
  assert.deepEqual((await gql(us.token, links, { id: us.client })).data, {
    propertyIntelligenceLinks: [us.us],
  });
  assert.equal((await gql(us.token, lookup, { id: us.ca })).errors?.[0].extensions.code, 'FORBIDDEN');
  const first = await gql<{
    refreshPropertyEnrichment: { id: string; reference: string; provider: string; builtYear: number };
  }>(us.token, lookup, { id: us.us });
  assert.ifError(first.errors?.[0]?.message);
  const fact = first.data.refreshPropertyEnrichment;
  assert.equal(fact.provider, 'RentCast simulator');
  assert.deepEqual(await gql(us.token, lookup, { id: us.us }), first);
  const command = { id: us.us, q: 'What year was it built?', key: randomUUID() };
  const generated = await gql<{
    researchProperty: {
      id: string;
      answer: string;
      source: { id: string; reference: string };
      model: string;
    };
  }>(us.token, research, command);
  assert.ifError(generated.errors?.[0]?.message);
  const answer = generated.data.researchProperty;
  assert.match(answer.answer, new RegExp(String(fact.builtYear)));
  assert.deepEqual(answer.source, { id: fact.id, reference: fact.reference });
  assert.equal(answer.model, 'local-property-v1');
  assert.deepEqual(await gql(us.token, research, command), generated);
  assert.equal(
    (await gql(us.token, research, { ...command, q: 'Other question' })).errors?.[0].extensions.code,
    'CONFLICT'
  );
  assert.deepEqual((await gql(us.token, report, { id: us.us })).data, {
    propertyEnrichment: { facts: { id: fact.id }, answers: [{ id: answer.id }], canResearch: true },
  });
  await admin.query(
    "UPDATE properties SET address_line='14 Other Lane',revision=revision+1 WHERE tenant_id=$1 AND id=$2",
    [us.tenant, us.us]
  );
  assert.deepEqual((await gql(us.token, report, { id: us.us })).data, {
    propertyEnrichment: { facts: null, answers: [], canResearch: true },
  });
  await admin.query(
    "INSERT INTO member_permissions(tenant_id,member_id,capability,action,scope,effect,changed_by) VALUES($1,$2,'pipeline','read','all','deny',$2)",
    [us.tenant, us.member]
  );
  assert.equal((await gql(us.token, report, { id: us.us })).errors?.[0].extensions.code, 'FORBIDDEN');
});
