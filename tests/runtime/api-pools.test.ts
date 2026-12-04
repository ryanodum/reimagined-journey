import test from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../../services/api/src/server.ts';
import { once } from 'node:events';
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


test('unexpected API errors retain their public response and emit only operational diagnostics', async t => {
  const appPool = apiDatabasePool('application', process.env.FSM_DATABASE_URL!, 2);
  const identityPool = apiDatabasePool('identity', process.env.FSM_IDENTITY_DATABASE_URL!, 2);
  const api = await buildServer({ appPool, identityPool });
  t.after(async () => {
    await api.close();
    await Promise.all([appPool.end(), identityPool.end()]);
  });
  const origin = await api.listen({ host: '127.0.0.1', port: 0 });
  const log = t.mock.method(console, 'warn', () => {});
  const login = { tenantId: '00000000-0000-4000-8000-000000000001', email: 'private@example.test', password: 'private' };
  for (const [errorMessage, category] of [
    ['timeout exceeded when trying to connect', 'pool_checkout_timeout'],
    ['sensitive diagnostic fixture', 'unexpected'],
  ]) {
    const connection = t.mock.method(appPool, 'query', async () => { throw new Error(errorMessage); });
    try {
      const res = await fetch(origin + '/v1/session/login', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(login),
        signal: AbortSignal.timeout(15000),
      });
      assert.equal(res.status, 500);
      assert.equal((await res.json()).error.code, 'internal_error');
      const [event, values] = log.mock.calls.filter(c => c.arguments[0] === 'api.unexpected_error').at(-1)?.arguments ?? [];
      assert.equal(event, 'api.unexpected_error');
      assert.deepEqual(values, {
        route: '/v1/session/login', method: 'POST', category,
        applicationPoolWaiting: appPool.waitingCount, identityPoolWaiting: identityPool.waitingCount,
      });
    } finally {
      connection.mock.restore();
    }
  }
});
