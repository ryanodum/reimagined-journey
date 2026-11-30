import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';

test('crew membership view enforces the active interval and tenant RLS for staff and worker roles', async (t) => {
  assert.ok(process.env.FSM_TEST_DATABASE_URL && process.env.FSM_DATABASE_URL);
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  const app = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
  const worker = new Pool({
    connectionString: process.env.FSM_TEST_DATABASE_URL,
    options: '-c role=fsm_worker_runtime',
  });
  t.after(async () => {
    await Promise.all([admin.end(), app.end(), worker.end()]);
  });
  const tenants = [randomUUID(), randomUUID()],
    crew = randomUUID();
  // Both tenants deliberately have the same crew and employee record IDs.
  const members = Array.from({ length: 4 }, () => randomUUID());
  const intervals = [
    ['-1 day', null],
    ['-1 day', '+1 day'],
    ['+1 day', null],
    ['-3 days', '-1 day'],
  ];
  for (const tenant of tenants) {
    await admin.query(
      "INSERT INTO tenants(id,display_name,currency,country) VALUES($1,'Crew policy','USD','US')",
      [tenant],
    );
    await admin.query("INSERT INTO crews(tenant_id,id,name) VALUES($1,$2,'Dispatch')", [tenant, crew]);
    for (const [i, id] of members.entries()) {
      const identity = randomUUID();
      await admin.query('INSERT INTO identities(id,email) VALUES($1,$2)', [
        identity,
        identity + '@example.test',
      ]);
      await admin.query(
        "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Technician','field_crew','active')",
        [tenant, id, identity],
      );
      const [start, end] = intervals[i];
      await admin.query(
        'INSERT INTO crew_memberships(tenant_id,crew_id,member_id,joined_at,left_at) VALUES($1,$2,$3,now()+$4::interval,now()+$5::interval)',
        [tenant, crew, id, start, end],
      );
    }
  }
  for (const pool of [app, worker]) {
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      assert.equal((await db.query('SELECT * FROM fsm.current_crew_memberships')).rowCount, 0);
      for (const tenant of tenants) {
        await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
        const visible = (
          await db.query<{ tenant_id: string; member_id: string }>(
            'SELECT tenant_id,member_id FROM fsm.current_crew_memberships WHERE crew_id=$1',
            [crew],
          )
        ).rows;
        assert.deepEqual(visible.map((r) => r.member_id).sort(), members.slice(0, 2).sort());
        assert(visible.every((r) => r.tenant_id === tenant));
      }
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
  }
});
