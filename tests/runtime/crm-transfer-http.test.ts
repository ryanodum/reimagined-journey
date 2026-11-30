import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';

test('staff GraphQL imports, exports and merges through versioned production entrypoints', async (t) => {
  assert(
    process.env.FSM_TEST_DATABASE_URL &&
      process.env.FSM_IDENTITY_DATABASE_URL &&
      process.env.FSM_DATABASE_URL,
  );
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  const identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const app = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
  const server = await buildServer({ identityPool: identity, appPool: app });
  t.after(async () => {
    await server.close();
    await Promise.all([admin.end(), identity.end(), app.end()]);
  });
  const origin = await server.listen({ host: '127.0.0.1', port: 0 });
  const tenantId = randomUUID(),
    identityId = randomUUID(),
    email = identityId + '@example.test',
    password = 'A long password for CRM transfer testing';
  await admin.query(
    "INSERT INTO tenants(id,display_name,country,currency) VALUES ($1,'Transfers','CA','CAD')",
    [tenantId],
  );
  await admin.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
    identityId,
    email,
    await hashPassword(password),
  ]);
  await admin.query(
    "INSERT INTO members(tenant_id,identity_id,display_name,role_key,state) VALUES($1,$2,'Owner','owner','active')",
    [tenantId, identityId],
  );
  await admin.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Connect',1,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),13900)",
    [tenantId],
  );
  const login = await fetch(origin + '/v1/session/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tenantId, email, password }),
  });
  assert.equal(login.status, 200);
  const { accessToken } = (await login.json()) as { accessToken: string };
  async function gql<T>(query: string, variables: object): Promise<T> {
    const res = await fetch(origin + GRAPHQL_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + accessToken },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    const result = (await res.json()) as { data?: T; errors?: unknown[] };
    assert.equal(result.errors, undefined, JSON.stringify(result.errors));
    assert.ok(result.data);
    return result.data;
  }
  const importDoc =
    'mutation Import($input:ImportClientsInput!){importClients(input:$input){transferId createdCount}}';
  const csv =
    'Customer,email,addressLine,city,countryCode\r\nFirst,first@example.test,1 Oak,Medford,US\r\nSecond,second@example.test,2 Oak,Medford,US\r\n';
  const input = {
    requestId: randomUUID(),
    format: 'csv',
    contentBase64: Buffer.from(csv).toString('base64'),
    mapping: [{ header: 'Customer', field: 'displayName' }],
  };
  const added = await gql<{ importClients: { transferId: string; createdCount: number } }>(importDoc, {
    input,
  });
  assert.equal(added.importClients.createdCount, 2);
  assert.deepEqual(await gql(importDoc, { input }), added);
  const exportDoc =
    'mutation Export($input:ExportClientsInput!){exportClients(input:$input){clientCount files{name contentBase64}}}';
  const contacts = await gql<{
    exportClients: { clientCount: number; files: { name: string; contentBase64: string }[] };
  }>(exportDoc, { input: { format: 'vcard', requestId: randomUUID() } });
  assert.equal(contacts.exportClients.clientCount, 2);
  assert.match(
    Buffer.from(contacts.exportClients.files[0].contentBase64, 'base64').toString('utf8'),
    /BEGIN:VCARD/,
  );
  const people = await gql<{ clientDirectory: { id: string; revision: number; displayName: string }[] }>(
    'query{clientDirectory{id revision displayName}}',
    {},
  );
  const first = people.clientDirectory.find((p) => p.displayName === 'First')!,
    second = people.clientDirectory.find((p) => p.displayName === 'Second')!;
  const mergeDoc =
    'mutation Merge($input:MergeClientsInput!){mergeClients(input:$input){mergeId primaryId contactsCopied propertiesCopied}}';
  const mergeInput = {
    requestId: randomUUID(),
    primaryClientId: first.id,
    secondaryClientId: second.id,
    expectedPrimaryRevision: first.revision,
    expectedSecondaryRevision: second.revision,
  };
  const merged = await gql<{
    mergeClients: { mergeId: string; primaryId: string; contactsCopied: number; propertiesCopied: number };
  }>(mergeDoc, { input: mergeInput });
  assert.equal(merged.mergeClients.primaryId, first.id);
  assert.equal(merged.mergeClients.propertiesCopied, 1);
  assert.deepEqual(await gql(mergeDoc, { input: mergeInput }), merged);
  const detail = await gql<{ clientDetail: { properties: { id: string; revision: number }[] } }>(
    'query Detail($id:ID!){clientDetail(clientId:$id){properties{id revision}}}',
    { id: first.id },
  );
  const [a, b] = detail.clientDetail.properties;
  assert.ok(a && b);
  const p = await gql<{ mergeProperties: { primaryId: string; secondaryId: string } }>(
    'mutation Props($input:MergePropertiesInput!){mergeProperties(input:$input){primaryId secondaryId}}',
    {
      input: {
        requestId: randomUUID(),
        clientId: first.id,
        primaryPropertyId: a.id,
        secondaryPropertyId: b.id,
        expectedPrimaryRevision: a.revision,
        expectedSecondaryRevision: b.revision,
      },
    },
  );
  assert.equal(p.mergeProperties.secondaryId, b.id);
});
