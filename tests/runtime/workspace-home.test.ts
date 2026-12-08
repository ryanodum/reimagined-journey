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
      staffWorkspaceIdentity{businessName memberName areas actions tools}
      staffReportingTools{insights geography schedules custom}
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
  const manager = await signin(tenant, 'manager', 'Dispatcher');
  const dispatch = await read(manager.token);
  assert.deepEqual(dispatch.staffReportingTools, { insights: false, geography: true, schedules: false, custom: false });
  assert.ok(dispatch.staffWorkspaceIdentity.actions.includes('quotes'));
  assert.deepEqual(dispatch.staffWorkspaceIdentity.tools, [
    'dispatchPro', 'memberships', 'projects', 'replenishment', 'editReplenishment', 'replenishmentChoices', 'commissions', 'commissionRules',
  ]);
  const crewAccess = await read(crew.token);
  assert.deepEqual(crewAccess.staffWorkspaceIdentity.tools, ['commissions']);
  assert.ok(!crewAccess.staffWorkspaceIdentity.actions.includes('quotes'));
  assert.ok(!crewAccess.staffWorkspaceIdentity.areas.includes('clients'));
  assert.ok(!crewAccess.staffWorkspaceIdentity.areas.includes('invoices'));
  const security = await app.inject({ method: 'POST', url: '/api/graphql/2026-11-01',
    headers: { authorization: 'Bearer ' + manager.token }, payload: { query: '{securityStatus}' } });
  assert.equal(security.json().errors?.[0]?.extensions.code, 'FORBIDDEN');
  const first = await read(owner.token);
  assert.deepEqual(first.staffReportingTools, { insights: true, geography: true, schedules: true, custom: true });
  assert.ok(first.staffWorkspaceIdentity.tools.includes('accountSecurity'));
  assert.ok(first.staffWorkspaceIdentity.tools.includes('workspaceExport'));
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
  // Insert rows in a different order from their alphabetical page order.
  await fixture.query(
    `INSERT INTO invoices(tenant_id,number,client_id,state,currency,issued_on,due_on,subtotal_minor)
      SELECT $1,'currency-'||cc,$2,'issued',cc,$3,$3,900
      FROM unnest(ARRAY['GBP','JPY','CAD','AUD','EUR','CHF']) AS cc`,
    [tenant, client, today]
  );
  const item = randomUUID();
  await fixture.query(
    "INSERT INTO schedule_items(tenant_id,id,kind,title,local_day,duration_minutes,tzid,state) VALUES($1,$2,'visit','Team visit',$3,30,'Pacific/Honolulu','open')",
    [tenant, item, today]
  );
  await fixture.query(
    'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3),($1,$2,$4)',
    [tenant, item, crew.member, owner.member]
  );
  async function page(token: string, crewOffset: number, moneyOffset: number, crewLimit = 1) {
    return app.inject({
      method: 'POST', url: '/api/graphql/2026-11-01',
      headers: { authorization: 'Bearer ' + token },
      payload: {
        query: `query($crewOffset:Int!,$moneyOffset:Int!,$crewLimit:Int!){
          staffWorkspaceHome(crewOffset:$crewOffset,crewLimit:$crewLimit,moneyOffset:$moneyOffset,moneyLimit:5){
            work{people crew{id name}} moneyCount money{currency}
          }
        }`,
        variables: { crewOffset, moneyOffset, crewLimit },
      },
    });
  }
  const firstPage = await page(owner.token, 0, 0);
  const nextPage = await page(owner.token, 1, 5);
  const reread = await page(owner.token, 1, 5);
  assert.equal(firstPage.statusCode, 200);
  assert.equal(firstPage.headers['x-query-cost'], nextPage.headers['x-query-cost']);
  assert.ok(Number(firstPage.headers['x-query-cost']) > 0);
  const firstHome = firstPage.json().data.staffWorkspaceHome;
  assert.equal(firstHome.moneyCount, 7);
  assert.deepEqual(firstHome.money.map((x: {currency:string}) => x.currency), ['AUD','CAD','CHF','EUR','GBP']);
  assert.equal(firstHome.work.people, 2);
  assert.equal(firstHome.work.crew[0].id, owner.member);
  const nextHome = nextPage.json().data.staffWorkspaceHome;
  assert.equal(nextHome.moneyCount, 7);
  assert.deepEqual(nextHome.money.map((x: {currency:string}) => x.currency), ['JPY','USD']);
  assert.deepEqual(nextHome.work.crew.map((x: {id:string}) => x.id), [crew.member]);
  assert.deepEqual(nextHome, reread.json().data.staffWorkspaceHome);
  // Aliased pages neither rerun the entire report nor mutate each other's projection.
  const connectionSpy = t.mock.method(appPool, 'connect');
  const aliased = await app.inject({
    method: 'POST', url: '/api/graphql/2026-11-01', headers: {authorization: 'Bearer ' + owner.token},
    payload: {query: `{
      a:staffWorkspaceHome(crewLimit:1,moneyLimit:1){work{crew{id}} money{currency}}
      b:staffWorkspaceHome(crewLimit:1,crewOffset:1,moneyLimit:1,moneyOffset:6){work{crew{id}} money{currency}}
      legacy:staffWorkspaceHome{work{crew{id}} money{currency}}
    }`},
  });
  const aliasConnections = connectionSpy.mock.callCount();
  connectionSpy.mock.resetCalls();
  await page(owner.token, 0, 0);
  assert.ok(aliasConnections > 0);
  assert.equal(aliasConnections, connectionSpy.mock.callCount());
  connectionSpy.mock.restore();
  const aliases = aliased.json().data;
  assert.deepEqual(aliases.a, { work: {crew:[{id:owner.member}]}, money:[{currency:'AUD'}] });
  assert.deepEqual(aliases.b, { work: {crew:[{id:crew.member}]}, money:[{currency:'USD'}] });
  assert.deepEqual(aliases.legacy.work.crew, [{id:owner.member},{id:crew.member}]);
  assert.deepEqual(aliases.legacy.money.map((row:{currency:string}) => row.currency).sort(),
    ['AUD','CAD','CHF','EUR','GBP','JPY','USD']);
  const emptyPage = (await page(owner.token, 5, 10)).json().data.staffWorkspaceHome;
  assert.deepEqual(emptyPage.work.crew, []);
  assert.deepEqual(emptyPage.money, []);
  assert.equal(emptyPage.moneyCount, 7);
  const fieldPage = (await page(crew.token, 0, 0)).json().data.staffWorkspaceHome;
  assert.equal(fieldPage.money, null);
  assert.equal(fieldPage.moneyCount, null);
  for (const [offset,limit] of [[-1, 1], [0, 101]]) {
    const badPage = await page(owner.token, offset, 0, limit);
    assert.equal(badPage.json().errors[0].extensions.code, 'INVALID_INPUT');
  }
  await fixture.query(
    "INSERT INTO member_permissions(tenant_id,member_id,capability,action,effect,changed_by) VALUES($1,$2,'pricing','read','deny',$2)",
    [tenant, owner.member]
  );
  const limited = await read(owner.token);
  assert.equal(limited.staffReportingTools.insights, false);
  assert.equal(limited.staffReportingTools.geography, false);
  assert.ok(!limited.staffWorkspaceIdentity.tools.includes('workspaceExport'));
  assert.ok(limited.staffWorkspaceIdentity.tools.includes('accountSecurity'));
  const reduced = limited.staffWorkspaceHome;
  assert.equal(reduced.money, null);
  assert.equal(reduced.setup, null);
});
