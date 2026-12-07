import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import { hashPassword } from '../../../packages/domains/src/identity.ts';
import { buildServer } from '../../../services/api/src/server.ts';
import { GRAPHQL_PATH } from '../../../services/api/src/budget.ts';
export async function salesFixture(context: TestContext) {
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    db = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const worker = new Pool({
      connectionString: process.env.FSM_TEST_DATABASE_URL,
      options: '-c role=fsm_worker_runtime',
    }),
    api = await buildServer({ appPool: db, identityPool: identity });
  const t = id(),
    owner = id(),
    ident = id(),
    client = id(),
    contact = id(),
    otherContact = id(),
    property = id(),
    gateway = id(),
    email = ident + '@example.test',
    password = 'Recurring test ' + id();
  let access = '',
    hub = '';
  async function rest(path: string, data?: object, bearer?: string, code = 200) {
    const r = await api.inject({
      method: data ? 'POST' : 'GET',
      url: path,
      headers: bearer ? { authorization: 'Bearer ' + bearer } : {},
      payload: data,
    });
    assert.equal(r.statusCode, code, r.body);
    return r.body ? r.json() : null;
  }
  async function graph(query: string, variables: object = {}) {
    const r = await rest(GRAPHQL_PATH, { query, variables }, access);
    assert(!r.errors, JSON.stringify(r.errors));
    return r.data;
  }
  async function command(name: string, type: string, input: object, fields: string) {
    return (await graph('mutation($i:' + type + '!){' + name + '(input:$i){' + fields + '}}', { i: input }))[
      name
    ];
  }
  async function wallet(outcome: string) {
    const setup = await rest('/hub/wallet/setup', { commandId: id(), consent: true }, hub);
    await rest('/hub/wallet/simulate', { setupId: setup.setupId, outcome }, hub);
    return (await rest('/hub/wallet/complete', { setupId: setup.setupId }, hub)).methodId;
  }
  async function login(contactId: string) {
    const email = contactId + '@example.test';
    await rest('/hub/access/request', { tenantId: t, email }, undefined, 202);
    const msg = (
      await admin.query(
        "SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2 AND subject='Your secure Client Hub sign-in link' ORDER BY delivered_at DESC LIMIT 1",
        [t, email],
      )
    ).rows[0];
    return (await rest('/hub/access/exchange', { token: /#verify=([^\s]+)/.exec(msg.body_text)![1] }))
      .sessionToken;
  }
  context.after(async () => {
    await api.close();
    await Promise.all([admin.end(), db.end(), identity.end(), worker.end()]);
  });
  await api.listen({ port: 0, host: '127.0.0.1' });
  await admin.query(
    "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Orchard Services','US','USD','America/New_York')",
    [t],
  );
  await admin.query(
    "INSERT INTO subscriptions(tenant_id,plan,state,commitment,valid_during,included_seats,regular_monthly_equivalent) VALUES($1,'Plus','paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),15,9900)",
    [t],
  );
  await admin.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
    ident,
    email,
    await hashPassword(password),
  ]);
  await admin.query(
    "INSERT INTO members(tenant_id,id,identity_id,role_key,state,display_name) VALUES($1,$2,$3,'owner','active','Owner')",
    [t, owner, ident],
  );
  access = (await rest('/v1/session/login', { tenantId: t, email, password })).accessToken;
  await admin.query(
    "INSERT INTO clients(tenant_id,id,display_name,kind,created_by) VALUES($1,$2,'Alder House','person',$3)",
    [t, client, owner],
  );
  await admin.query(
    "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'18 Orchard St','Albany','US')",
    [t, property, client],
  );
  for (const c of [contact, otherContact]) {
    await admin.query(
      "INSERT INTO contacts(tenant_id,id,client_id,display_name,billing_contact,hub_access) VALUES($1,$2,$3,'Billing contact',true,true)",
      [t, c, client],
    );
    await admin.query(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)",
      [t, c, c + '@example.test'],
    );
  }
  await admin.query(
    "INSERT INTO payment_gateways(tenant_id,id,provider,country,merchant_ref,credential_ref,enabled) VALUES($1,$2,'stripe_connect','US','acct_demo','simulator:wallet',true)",
    [t, gateway],
  );

  hub = await login(contact);
  const today = (await admin.query("SELECT (now() AT TIME ZONE 'America/New_York')::date::text AS day"))
    .rows[0].day;
  return {
    admin,
    db,
    identity,
    worker,
    api,
    t,
    owner,
    password,
    otherContact,
    client,
    property,
    contact,
    gateway,
    access,
    hub,
    today,
    rest,
    graph,
    command,
    wallet,
  };
}
