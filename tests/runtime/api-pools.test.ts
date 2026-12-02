import test from 'node:test';
import assert from 'node:assert/strict';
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
