import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { Pool } from 'pg';
import { expectedWorkspaceHeader, workspaceActorKey } from '../../packages/contracts/src/workspace-actor.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { buildServer } from '../../services/api/src/server.ts';

interface Actor {
  tenantId: string;
  memberId: string;
  identityId: string;
  roleKey: string;
}
interface TeamMember {
  id: string;
  displayName: string;
  role: string;
  state: string;
}
interface RegionalSettings {
  country: string;
  currency: string;
  timezone: string;
  weekStart: number;
  hourCycle: number;
}
interface GraphResult<T> {
  data?: T | null;
  errors?: { message: string; extensions?: { code?: string } }[];
}
interface TestAccount {
  id: string;
  ownerId: string;
  ownerEmail: string;
  crewId: string;
}

const staffGraph = '/api/graphql/2026-11-01';
const testId = randomUUID();
const password = 'HTTP contract fixture ' + randomUUID();
const crewEmail = 'technician-' + testId + '@example.test';

function testDatabaseUrl(variable: string): string {
  const value = process.env[variable];
  assert(value, 'The disposable HTTP test harness must supply ' + variable);
  return value;
}

describe('Core HTTP service with isolated PostgreSQL roles', () => {
  let fixture: Pool;
  let identity: Pool;
  let app: Pool;
  let server: Awaited<ReturnType<typeof buildServer>>;
  let origin: string;
  let north: TestAccount;
  let south: TestAccount;

  before(async () => {
    fixture = new Pool({ connectionString: testDatabaseUrl('FSM_TEST_DATABASE_URL') });
    identity = new Pool({ connectionString: testDatabaseUrl('FSM_IDENTITY_DATABASE_URL') });
    app = new Pool({ connectionString: testDatabaseUrl('FSM_DATABASE_URL') });

    const hash = await hashPassword(password);
    const db = await fixture.connect();
    try {
      await db.query('BEGIN');
      const crewIdentityId = randomUUID();
      await db.query('INSERT INTO identities(id,email,password_hash) VALUES ($1,$2,$3)', [crewIdentityId, crewEmail, hash]);

      async function createLocation(label: string): Promise<TestAccount> {
        const account = {
          id: randomUUID(), ownerId: randomUUID(), crewId: randomUUID(),
          ownerEmail: label + '-' + testId + '@example.test',
        };
        const ownerIdentityId = randomUUID();
        await db.query("INSERT INTO tenants(id,display_name,country,currency) VALUES ($1,$2,'US','USD')", [account.id, label]);
        await db.query('INSERT INTO identities(id,email,password_hash) VALUES ($1,$2,$3)', [ownerIdentityId, account.ownerEmail, hash]);
        await db.query(`
          INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at)
          VALUES ($1,$2,$3,'Owner','owner','active',CURRENT_TIMESTAMP),
                 ($1,$4,$5,'Technician','field_crew','active',CURRENT_TIMESTAMP)`,
        [account.id, account.ownerId, ownerIdentityId, account.crewId, crewIdentityId]);
        await db.query(`
          INSERT INTO subscriptions(tenant_id,plan,included_seats,extra_seats,state,commitment,
                                    valid_during,regular_monthly_equivalent,extra_seat_unit_amount)
          VALUES ($1,'Core',1,1,'paid','month_to_month',
                  tstzrange(now()-interval '1 day',NULL,'[)'),4900,2900)`, [account.id]);
        return account;
      }

      north = await createLocation('north');
      south = await createLocation('south');
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
    server = await buildServer({ appPool: app, identityPool: identity });
    origin = await server.listen({ host: '127.0.0.1', port: 0 });
  });

  after(async () => {
    await server?.close();
    await Promise.all([app?.end(), identity?.end(), fixture?.end()]);
  });

  async function post(path: string, body: unknown, token?: string, extraHeaders?: Record<string, string>) {
    const headers = new Headers(extraHeaders);
    headers.set('content-type', 'application/json');
    if (token) headers.set('authorization', 'Bearer ' + token);
    return fetch(origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
  }

  async function login(account: TestAccount, email: string) {
    const response = await post('/v1/session/login', { tenantId: account.id, email, password });
    assert.equal(response.status, 200);
    const value = await response.json() as { accessToken: string; expiresAt: string };
    assert.equal(typeof value.accessToken, 'string');
    assert(value.accessToken.length >= 32);
    assert(Number.isFinite(Date.parse(value.expiresAt)));
    return value.accessToken;
  }

  async function me(token: string, extraHeaders?: Record<string, string>) {
    return fetch(origin + '/v1/me', { headers: { ...extraHeaders, authorization: 'Bearer ' + token } });
  }

  async function graph<T>(token: string, query: string, variables: Record<string, unknown> = {}) {
    const response = await post(staffGraph, { query, variables }, token);
    assert.equal(response.status, 200, 'An authenticated GraphQL request uses the result envelope');
    return await response.json() as GraphResult<T>;
  }

  function data<T>(result: GraphResult<T>): T {
    assert.equal(result.errors, undefined, JSON.stringify(result.errors));
    assert(result.data);
    return result.data;
  }

  it('rejects a wrong password and rejects a valid password for a tenant outside its memberships', async () => {
    const loginFailures = [
      { tenantId: north.id, email: north.ownerEmail, password: password + 'wrong' },
      { tenantId: south.id, email: north.ownerEmail, password },
    ];
    for (const input of loginFailures) {
      const response = await post('/v1/session/login', input);
      assert.equal(response.status, 401);
      const body = await response.json() as { accessToken?: string; error?: { code: string } };
      assert.equal(body.accessToken, undefined);
      assert(body.error?.code);
    }
    const anonymous = await post(staffGraph, { query: '{ viewer { tenantId } }' });
    assert.equal(anonymous.status, 401);
  });

  it('binds sessions to one membership and filters team lists and mutations by tenant', async () => {
    const owner = await login(north, north.ownerEmail);
    const current = await me(owner, { 'x-tenant-id': south.id });
    assert.equal(current.status, 200);
    const actor = await current.json() as Actor;
    assert.equal(actor.tenantId, north.id);
    assert.equal(actor.memberId, north.ownerId);
    assert.equal(actor.roleKey, 'owner');

    const list = data(await graph<{ teamMembers: TeamMember[] }>(owner, '{ teamMembers { id role state displayName } }'));
    assert.deepEqual(list.teamMembers.map(row => row.id).sort(), [north.ownerId, north.crewId].sort());
    const outside = await graph(owner, `
      mutation($input:TeamStateInput!) { deactivateTeamMember(input:$input) { id } }
    `, { input: { memberId: south.crewId, requestId: randomUUID() } });
    assert(['NOT_FOUND', 'FORBIDDEN'].includes(outside.errors?.[0]?.extensions?.code ?? ''));
    const checked = await fixture.query<{state: string}>('SELECT state FROM members WHERE tenant_id=$1 AND id=$2',
      [south.id, south.crewId]);
    assert.equal(checked.rows[0]?.state, 'active');
  });

  it('denies configuration by field crew and persists owner regional-settings changes only in the selected tenant', async () => {
    const crew = await login(north, crewEmail);
    const owner = await login(north, north.ownerEmail);
    const other = await login(south, south.ownerEmail);
    const change = `mutation($input: RegionalSettingsInput!) {
      updateRegionalSettings(input:$input) { timezone country currency weekStart hourCycle }
    }`;
    const timezone = 'America/Denver';
    const denied = await graph(crew, change, { input: { timezone, requestId: randomUUID() } });
    assert.equal(denied.errors?.[0]?.extensions?.code, 'FORBIDDEN');
    const read = '{ regionalSettings { timezone country currency weekStart hourCycle } }';
    const before = data(await graph<{ regionalSettings: RegionalSettings }>(owner, read));
    assert.equal(before.regionalSettings.timezone, 'Etc/UTC');
    const input = { timezone, weekStart: 7, hourCycle: 24, requestId: randomUUID() };
    const saved = data(await graph<{updateRegionalSettings: RegionalSettings}>(owner, change, { input }));
    assert.deepEqual(saved.updateRegionalSettings, {
      timezone, country: 'US', currency: 'USD', weekStart: 7, hourCycle: 24,
    });
    const ownRead = data(await graph<{regionalSettings: RegionalSettings}>(owner, read));
    const otherRead = data(await graph<{regionalSettings: RegionalSettings}>(other, read));
    assert.deepEqual(ownRead.regionalSettings, saved.updateRegionalSettings);
    const calendar = data(await graph<{dispatchAccess:{schedule:boolean};dispatchResources:{timezone:string;weekStart:number}}>(crew,
      '{dispatchAccess{schedule} dispatchResources{timezone weekStart members{id name} crews{id name memberIds}}}'));
    assert.equal(calendar.dispatchAccess.schedule,true);
    assert.equal(calendar.dispatchResources.timezone,timezone);
    assert.equal(calendar.dispatchResources.weekStart,7);
    assert.equal((await graph(crew,read)).errors?.[0]?.extensions?.code,'FORBIDDEN');
    assert.deepEqual(otherRead.regionalSettings, before.regionalSettings);

    // Both editors loaded saved. A change to a different field can merge; changing the
    // same field based on an obsolete value must report a conflict without writing.
    const clockEdit = { requestId: randomUUID(), hourCycle: 12, expected: { hourCycle: 24 } };
    const weekEdit = { requestId: randomUUID(), weekStart: 1, expected: { weekStart: 7 } };
    const merged = await Promise.all([clockEdit, weekEdit].map(input => graph(owner, change, { input })));
    for (const response of merged) assert.equal(response.errors, undefined);
    const after = data(await graph<{ regionalSettings: RegionalSettings }>(owner, read)).regionalSettings;
    assert.equal(after.hourCycle,12);
    assert.equal(after.weekStart,1);
    const stale = await graph(owner,change,{input:{requestId:randomUUID(),weekStart:2,expected:{weekStart:7}}});
    assert.equal(stale.errors?.[0]?.extensions?.code,'CONFLICT');
    const replay = await graph(owner,change,{input:weekEdit});
    assert.deepEqual(replay,merged[1]);
    assert.equal((await graph(owner,change,{input:{...weekEdit, expected:{weekStart:1}}})).errors?.[0]?.extensions?.code,'CONFLICT');
    assert.equal((await graph(owner,change,{input:{requestId:randomUUID(),hourCycle:24,expected:{}}})).errors?.[0]?.extensions?.code,'INVALID_INPUT');
    assert.equal(data(await graph<{regionalSettings:RegionalSettings}>(owner,read)).regionalSettings.weekStart,1);
  });

  it('checks the workspace and team member attached to a rendered command before executing it', async () => {
    const owner = await login(south, south.ownerEmail);
    const saved = '{ regionalSettings { weekStart } }';
    const prior = data(await graph<{regionalSettings:{weekStart:number}}>(owner,saved)).regionalSettings.weekStart;
    const update = {
      query: 'mutation($i:RegionalSettingsInput!){updateRegionalSettings(input:$i){weekStart}}',
      variables: { i: { requestId: randomUUID(), weekStart: prior === 7 ? 1 : 7, expected: { weekStart: prior } } },
    };
    for (const actor of [{tenantId:north.id,memberId:north.ownerId},{tenantId:south.id,memberId:south.crewId}]) {
      const headers = { [expectedWorkspaceHeader]: workspaceActorKey(actor) };
      const replies = await Promise.all([
        post(staffGraph,update,owner,headers),
        post('/v1/staff-operations/'+randomUUID(),{kind:'invoice-revert',batchId:randomUUID()},owner,headers),
      ]);
      for (const reply of replies) {
        assert.equal(reply.status,409);
        assert.equal((await reply.json() as {error:{code:string}}).error.code,'WORKSPACE_CHANGED');
      }
    }
    const current = { [expectedWorkspaceHeader]: workspaceActorKey({tenantId:south.id,memberId:south.ownerId}) };
    const checked = await post(staffGraph,{query:saved},owner,current);
    assert.equal(checked.status,200);
    assert.deepEqual((await checked.json() as {data:unknown}).data,{regionalSettings:{weekStart:prior}});
    assert.equal((await post(staffGraph,update,undefined,current)).status,401);
  });

  it('revokes a deactivated member, preserves paid seats and other-location sessions, and requires fresh login after reactivation', async () => {
    const owner = await login(north, north.ownerEmail);
    const oldNorthSession = await login(north, crewEmail);
    const southSession = await login(south, crewEmail);
    const stateChange = (verb: 'deactivateTeamMember'|'reactivateTeamMember') => `
      mutation($input:TeamStateInput!) { ${verb}(input:$input) { id role state } }
    `;
    const readSeats = () => fixture.query<{ included_seats: number; extra_seats: number }>(
      'SELECT included_seats,extra_seats FROM subscriptions WHERE tenant_id=$1 AND valid_during @> now()', [north.id]);
    const seats = await readSeats();
    assert.deepEqual(seats.rows, [{ included_seats: 1, extra_seats: 1 }]);
    const deactivation = { input: { memberId: north.crewId, requestId: randomUUID() } };
    const deactivated = data(await graph<{deactivateTeamMember: TeamMember}>(owner, stateChange('deactivateTeamMember'), deactivation));
    assert.equal(deactivated.deactivateTeamMember.id, north.crewId);
    assert.equal(deactivated.deactivateTeamMember.state, 'deactivated');
    const replay = data(await graph<{deactivateTeamMember: TeamMember}>(owner, stateChange('deactivateTeamMember'), deactivation));
    assert.deepEqual(replay, deactivated);
    assert.equal((await me(oldNorthSession)).status, 401);
    assert.equal((await post('/v1/session/login', { tenantId: north.id, email: crewEmail, password })).status, 401);
    assert.deepEqual((await readSeats()).rows, seats.rows);
    const stillActive = await me(southSession);
    assert.equal(stillActive.status, 200);
    assert.equal((await stillActive.json() as Actor).memberId, south.crewId);

    const reactivated = data(await graph<{reactivateTeamMember: TeamMember}>(owner, stateChange('reactivateTeamMember'), {
      input: { memberId: north.crewId, requestId: randomUUID() },
    }));
    assert.equal(reactivated.reactivateTeamMember.state, 'active');
    assert.equal((await me(oldNorthSession)).status, 401);
    const freshSession = await login(north, crewEmail);
    assert.equal((await me(freshSession)).status, 200);
    assert.deepEqual((await readSeats()).rows, seats.rows);
    const loggedOut = await fetch(origin + '/v1/session/logout', {
      method: 'POST', headers: { authorization: 'Bearer ' + freshSession },
    });
    assert.equal(loggedOut.status, 204);
    assert.equal((await me(freshSession)).status, 401);
  });
  it('restricts role and permission changes to authorized administrators and records the selected target', async () => {
    const owner = await login(south, south.ownerEmail);
    const crew = await login(south, crewEmail);
    const roleChange = `mutation($input:AssignTeamRoleInput!) {
      assignTeamRole(input:$input) { id role state }
    }`;
    const roleInput = { memberId: south.crewId, role: 'senior_field_crew', requestId: randomUUID() };
    const denied = await graph(crew, roleChange, { input: roleInput });
    assert.equal(denied.errors?.[0]?.extensions?.code, 'FORBIDDEN');
    const changed = data(await graph<{assignTeamRole: TeamMember}>(owner, roleChange, { input: roleInput }));
    assert.equal(changed.assignTeamRole.role, 'senior_field_crew');
    assert.equal(changed.assignTeamRole.id, south.crewId);

    const permission = `mutation($input:MemberPermissionInput!) {
      setMemberPermission(input:$input) { memberId capability action effect scope }
    }`;
    type Permission = { memberId: string; capability: string; action: string; effect: string; scope: string | null };
    const permissionInput = { memberId: south.crewId, capability: 'jobs', action: 'read', effect: 'deny', requestId: randomUUID() };
    const granted = data(await graph<{setMemberPermission: Permission}>(owner, permission, { input: permissionInput }));
    assert.deepEqual(granted.setMemberPermission, {
      memberId: south.crewId, capability: 'jobs', action: 'read', effect: 'deny', scope: null,
    });
    const saved = await fixture.query<{effect: string}>(
      "SELECT effect FROM member_permissions WHERE tenant_id=$1 AND member_id=$2 AND capability='jobs' AND action='read'",
      [south.id, south.crewId]);
    assert.deepEqual(saved.rows, [{ effect: 'deny' }]);
    const inherited = data(await graph<{setMemberPermission: Permission}>(owner, permission, {
      input: { ...permissionInput, effect: 'inherit', requestId: randomUUID() },
    }));
    assert.equal(inherited.setMemberPermission.effect, 'inherit');
    const remaining = await fixture.query(
      "SELECT id FROM member_permissions WHERE tenant_id=$1 AND member_id=$2 AND capability='jobs' AND action='read'",
      [south.id, south.crewId]);
    assert.equal(remaining.rowCount, 0);
  });

  it('accounts for shared fragments in roster projections and admits a small request after a complexity rejection', async () => {
    const owner = await login(north, north.ownerEmail);
    const wideViews = ['dispatch', 'payroll', 'expenses', 'approvals', 'directory']
      .map(view => view + ': teamMembers(limit:100) { ...MemberSummary }')
      .join('\n');
    const request = {
      query: 'query {' + wideViews + '} fragment MemberSummary on TeamMember { id role state displayName preferredLocale }',
    };
    const large = await post(staffGraph, request, owner);
    assert.equal(large.status, 400);
    assert.equal((await large.json() as {error: {code: string}}).error.code, 'invalid_query');
    const remaining = large.headers.get('x-ratelimit-remaining');
    assert(remaining && Number(remaining) > 0);

    const small = await post(staffGraph, { query: '{ teamMembers(limit:1) { id } }' }, owner);
    assert.equal(small.status, 200);
    const result = data(await small.json() as GraphResult<{teamMembers: {id: string}[]}>);
    assert.equal(result.teamMembers.length, 1);
    assert([north.ownerId, north.crewId].includes(result.teamMembers[0].id));
    assert.equal(small.headers.get('x-ratelimit-limit'), '2500');
    assert.equal(small.headers.get('x-ratelimit-window'), '300');
    assert.equal(small.headers.get('x-query-cost'), '2');
    assert.equal(small.headers.get('x-query-cost-limit'), '10000');
    const costRemaining = small.headers.get('x-query-cost-remaining');
    assert(costRemaining && Number(costRemaining) >= 0 && Number(costRemaining) < 10000);
    assert.equal(small.headers.get('x-ratelimit-remaining'), String(Number(remaining) - 1));
    const budget = await fixture.query<{ used: number }>(
      `SELECT cardinality(admitted) AS used FROM fsm_api_guard.buckets
       WHERE kind='staff_graphql' AND key_digest=encode(digest($1,'sha256'),'hex')`, [north.id]);
    assert.equal(budget.rows[0]?.used, 2500 - Number(small.headers.get('x-ratelimit-remaining')));
  });

});
