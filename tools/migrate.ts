import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';

const directory = fileURLToPath(new URL('../db/', import.meta.url));

export async function migrate(databaseUrl: string): Promise<string[]> {
  const files = (await readdir(directory)).filter(name => /^\d+[-_].+\.sql$/.test(name));
  files.sort((a, b) => parseInt(a, 10) - parseInt(b, 10) || (a < b ? -1 : a > b ? 1 : 0));
  const migrations = await Promise.all(files.map(async name => {
    const sql = await readFile(resolve(directory, name), 'utf8');
    return { name, sql, sha256: createHash('sha256').update(sql).digest('hex') };
  }));
  const client = new Client({ connectionString: databaseUrl, application_name: 'fsm_migration' });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(147726, 1)");
    await client.query(`
      CREATE SCHEMA IF NOT EXISTS fsm_migrations;
      REVOKE ALL ON SCHEMA fsm_migrations FROM PUBLIC;
      CREATE TABLE IF NOT EXISTS fsm_migrations.history (
        position integer PRIMARY KEY, name text NOT NULL UNIQUE, sha256 text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const applied = await client.query<{ position: number; name: string; sha256: string }>(
      'SELECT position, name, sha256 FROM fsm_migrations.history ORDER BY position'
    );
    for (const [i, row] of applied.rows.entries()) {
      const expected = migrations[i];
      if (row.position !== i || expected?.name !== row.name || row.sha256 !== expected.sha256) {
        throw new Error(`Migration history diverges at ${row.name}. A new migration must preserve applied files.`);
      }
    }
    const pending = migrations.slice(applied.rows.length);
    for (const [i, migration] of pending.entries()) {
      await client.query(migration.sql);
      await client.query('INSERT INTO fsm_migrations.history(position,name,sha256) VALUES($1,$2,$3)',
        [applied.rows.length + i, migration.name, migration.sha256]);
    }
    await client.query('COMMIT');
    return pending.map(m => m.name);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}

if (import.meta.filename === resolve(process.argv[1] ?? '.')) {
  const url = process.env.FSM_MIGRATION_DATABASE_URL;
  if (!url) throw new Error('FSM_MIGRATION_DATABASE_URL is required for the migration owner');
  const applied = await migrate(url);
  console.log(`Applied ${applied.length} migrations.`);
}
