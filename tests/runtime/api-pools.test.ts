import test from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../../services/api/src/server.ts';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';
import { Pool } from 'pg';
import { apiDatabasePool } from '../../services/api/src/database-pool.ts';

test('application and identity pools recover after an idle database session is retired', async t => {
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  t.after(() => admin.end());
  for (const [name, url] of [
    ['application', process.env.FSM_DATABASE_URL!], ['identity', process.env.FSM_IDENTITY_DATABASE_URL!]
  ] as const) {
    const pool = apiDatabasePool(name, url, 1);
    t.after(() => pool.end());
    assert.equal(pool.listenerCount('error'), 1);
    const { rows: [first] } = await pool.query('SELECT pg_backend_pid() AS id');
    const retired = once(pool, 'error');
    await admin.query('SELECT pg_terminate_backend($1)', [first.id]);
    await retired;
    const { rows: [second] } = await pool.query('SELECT pg_backend_pid() AS id');
    assert.notEqual(first.id, second.id);
  }
});

test('SQL admission failures log only their allow-listed stage and category and retain the public HTTP response', async (t) => {
  const appPool = apiDatabasePool('application', process.env.FSM_DATABASE_URL!, 2);
  const identityPool = apiDatabasePool('identity', process.env.FSM_IDENTITY_DATABASE_URL!, 2);
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  const api = await buildServer({ appPool, identityPool });
  t.after(async () => {
    await api.close();
    await Promise.all([appPool.end(), identityPool.end(), fixture.end()]);
  });
  const origin = await api.listen({ host: '127.0.0.1', port: 0 });
  const tenantId = randomUUID(),
    memberId = randomUUID();
  const login = { tenantId, email: memberId + '@example.test', password: 'Private fixture ' + randomUUID() };
  await fixture.query(
    "INSERT INTO tenants(id,display_name,country,currency) VALUES ($1,'API diagnostics','US','USD')",
    [tenantId],
  );
  await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES ($1,$2,$3)', [
    memberId,
    login.email,
    await hashPassword(login.password),
  ]);
  await fixture.query(
    "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES ($1,$2,$2,'Technician','field_crew','active')",
    [tenantId, memberId],
  );
  const loginPath = '/v1/session/login';
  const post = (path: string, body: object, token?: string) =>
    fetch(origin + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  const signedIn = await post(loginPath, login);
  assert.equal(signedIn.status, 200);
  const { accessToken } = await signedIn.json();
  assert.equal(typeof accessToken, 'string');
  const log = t.mock.method(console, 'warn', () => {});
  const unexpected = () => log.mock.calls.filter((call) => call.arguments[0] === 'api.unexpected_error');
  const publicResponse = {
    error: { code: 'internal_error', message: 'The request could not be completed.' },
  };
  const realQuery = appPool.query.bind(appPool);
  for (const [stage, message, category] of [
    ['login_source', 'timeout exceeded when trying to connect', 'pool_checkout_timeout'],
    ['login_account', 'Connection terminated due to connection timeout', 'pool_connect_timeout'],
    ['staff_graphql', 'Confidential SQL diagnostic: ' + login.email, 'unexpected'],
  ] as const) {
    const route = stage === 'staff_graphql' ? GRAPHQL_PATH : loginPath;
    const before = unexpected().length;
    const failure = Object.assign(new Error(message, { cause: new Error(login.password) }), {
      stage: accessToken,
      code: login.email,
    });
    const fault = t.mock.method(appPool, 'query', async (sql: string, args: unknown[]) => {
      if (sql.includes('fsm_api_guard.admit') && args[0] === stage) throw failure;
      return realQuery(sql, args);
    });
    try {
      const response =
        stage === 'staff_graphql'
          ? await post(route, { query: '{viewer{memberId}}' }, accessToken)
          : await post(route, login);
      assert.equal(response.status, 500);
      assert.equal(response.headers.get('retry-after'), null);
      assert.deepEqual(await response.json(), publicResponse);
      assert.deepEqual(
        unexpected()
          .slice(before)
          .map((call) => call.arguments),
        [
          [
            'api.unexpected_error',
            {
              route,
              method: 'POST',
              category,
              admissionStage: stage,
              applicationPoolWaiting: 0,
              identityPoolWaiting: 0,
            },
          ],
        ],
      );
    } finally {
      fault.mock.restore();
    }
  }

  // A failure before budget admission must not inherit another request's stage.
  const before = unexpected().length;
  const authFault = t.mock.method(identityPool, 'connect', async () => {
    throw Error(login.password);
  });
  try {
    const res = await post(GRAPHQL_PATH, { query: '{viewer{memberId}}' }, accessToken);
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), publicResponse);
    assert.deepEqual(
      unexpected()
        .slice(before)
        .map((call) => call.arguments),
      [
        [
          'api.unexpected_error',
          {
            route: GRAPHQL_PATH,
            method: 'POST',
            category: 'unexpected',
            applicationPoolWaiting: 0,
            identityPoolWaiting: 0,
          },
        ],
      ],
    );
  } finally {
    authFault.mock.restore();
  }
});
