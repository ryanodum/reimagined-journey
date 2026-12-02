import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { buildServer } from '../../services/api/src/server.ts';

test('Office Today uses the active tenant, local day, invoice balance and current reporting permissions', async (t) => {
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const app = await buildServer({ appPool, identityPool });
  t.after(async () => {
    await app.close();
    await Promise.all([fixture.end(), appPool.end(), identityPool.end()]);
  });
  const tenant = randomUUID(),
    other = randomUUID(),
    secret = randomUUID(),
    hash = await hashPassword(secret);
  for (const [id, name] of [
    [tenant, 'Evergreen workshop'],
    [other, 'Private second business'],
  ]) {
    await fixture.query(
      "INSERT INTO tenants(id,display_name,country,currency,timezone,week_start) VALUES($1,$2,'US','USD','Pacific/Honolulu',7)",
      [id, name]
    );
    await fixture.query(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','monthly_12m_term',tstzrange(now()-interval '1 day',NULL,'[)'),49000)",
      [id]
    );
  }
  async function signin(id: string, role: string, name: string) {
    const ident = randomUUID(),
      member = randomUUID(),
      email = ident + '@today.test';
    await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      ident,
      email,
      hash,
    ]);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,$4,$5,'active')",
      [id, member, ident, name, role]
    );
    const result = await app.inject({
      method: 'POST',
      url: '/v1/session/login',
      payload: { tenantId: id, email, password: secret },
    });
    assert.equal(result.statusCode, 200, result.body);
    return { token: result.json().accessToken, member };
  }
  async function read(token: string) {
    const result = await app.inject({
      method: 'POST',
      url: '/api/graphql/2026-11-01',
      headers: { authorization: 'Bearer ' + token },
      payload: {
        query: `{
      staffWorkspaceIdentity{businessName memberName areas actions}
      staffWorkspaceHome{day tomorrowDay requests overdue money{currency invoiced collected owed} setup{clients quote crew} work{upcoming tomorrow}}
    }`,
      },
    });
    assert.equal(result.statusCode, 200);
    const { data, errors } = result.json();
    assert.equal(errors, undefined, JSON.stringify(errors));
    return data;
  }
  const owner = await signin(tenant, 'owner', 'Amelia Shaw'),
    foreign = await signin(other, 'owner', 'Other owner'),
    crew = await signin(tenant, 'field_crew', 'Crew member');
  const first = await read(owner.token);
  assert.equal(first.staffWorkspaceIdentity.memberName, 'Amelia Shaw');
  assert.equal(first.staffWorkspaceIdentity.businessName, 'Evergreen workshop');
  assert.equal(first.staffWorkspaceHome.setup.clients, false);
  const today = (await fixture.query(`SELECT (now() AT TIME ZONE 'Pacific/Honolulu')::date::text AS d`))
    .rows[0].d;
  assert.equal(first.staffWorkspaceHome.day, today);
  const client = randomUUID();
  await fixture.query(
    "INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,'Garden owner','person')",
    [tenant, client]
  );
  await fixture.query(
    "INSERT INTO requests(tenant_id,client_id,origin,status,summary,submission_key) VALUES($1,$2,'staff','new','Irrigation repair',$3)",
    [tenant, client, randomUUID()]
  );
  await fixture.query(
    "INSERT INTO invoices(tenant_id,number,client_id,state,currency,issued_on,due_on,subtotal_minor) VALUES($1,'1001',$2,'issued','USD',$3,$3,4599),($1,'1002',$2,'draft','USD',NULL,NULL,99999)",
    [tenant, client, today]
  );
  const home = (await read(owner.token)).staffWorkspaceHome;
  assert.equal(home.requests, 1);
  assert.equal(home.setup.clients, true);
  assert.equal(home.money[0].invoiced, '4599');
  assert.equal(home.money[0].owed, '4599');
  const outside = (await read(foreign.token)).staffWorkspaceHome;
  assert.equal(outside.requests, 0);
  assert.equal(outside.setup.clients, false);
  assert.equal(outside.money[0].invoiced, '0');
  const field = (await read(crew.token)).staffWorkspaceHome;
  assert.equal(field.setup, null);
  assert.equal(field.money, null);
  assert.equal(field.requests, null);
  assert.equal(field.overdue, null);
  await fixture.query(
    "INSERT INTO member_permissions(tenant_id,member_id,capability,action,effect,changed_by) VALUES($1,$2,'pricing','read','deny',$2)",
    [tenant, owner.member]
  );
  const reduced = (await read(owner.token)).staffWorkspaceHome;
  assert.equal(reduced.money, null);
  assert.equal(reduced.setup, null);
});
