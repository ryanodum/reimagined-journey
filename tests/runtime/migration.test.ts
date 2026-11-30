import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { test } from 'node:test';
import { Client } from 'pg';
import { migrate } from '../../tools/migrate.ts';

test('concurrent migration retries preserve the applied history and runtime credentials cannot edit it', async () => {
  const adminUrl = process.env.FSM_TEST_DATABASE_URL;
  assert.ok(adminUrl);
  assert.deepEqual(await Promise.all([migrate(adminUrl), migrate(adminUrl)]), [[], []]);
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    const count = await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM fsm_migrations.history');
    const names = await readdir(new URL('../../db/', import.meta.url));
    assert.equal(count.rows[0].n, names.filter(name => name.endsWith('.sql')).length);
  } finally {
    await admin.end();
  }
  const api = new Client({ connectionString: process.env.FSM_DATABASE_URL });
  await api.connect();
  try {
    const allowed = await api.query<{ access: boolean }>(
      "SELECT has_schema_privilege(current_user,'fsm_migrations','USAGE') AS access"
    );
    assert.equal(allowed.rows[0].access, false);
  } finally {
    await api.end();
  }
});
