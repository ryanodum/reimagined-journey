import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';

test('office commands have a durable, scoped receipt and atomic outcomes through disconnect, retry, scope changes and invalid data', async () => {
  const fx = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  const appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
  const identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const api = await buildServer({ appPool, identityPool });
  const base = await api.listen({ host: '127.0.0.1', port: 0 });
  const lock = await fx.connect(),
    tenant = randomUUID(),
    otherTenant = randomUUID(),
    password = randomUUID();
  const hashed = await hashPassword(password);
  async function newAccount(t: string) {
    await fx.query(
      "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Command test','US','USD')",
      [t]
    );
    await fx.query(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),100)",
      [t]
    );
    await fx.query("INSERT INTO clients(tenant_id,display_name,kind) VALUES($1,'Avery','person')", [t]);
  }
  async function member(t: string, role: string) {
    const identity = randomUUID(),
      email = identity + '@example.test';
    await fx.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      identity,
      email,
      hashed,
    ]);
    await fx.query(
      "INSERT INTO members(tenant_id,identity_id,display_name,role_key,state) VALUES($1,$2,'Staff',$3,'active')",
      [t, identity, role]
    );
    const r = await fetch(base + '/v1/session/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: t, email, password }),
    });
    assert.equal(r.status, 200);
    return (await r.json()).accessToken as string;
  }
  const header = 'invoiceNumber,clientName,issuedOn,dueOn,currency,description,quantity,lineTotalMinor\n';
  const csv = header + 'OPS1,Avery,2026-06-01,2026-06-02,USD,Repair,2,1250';
  async function post(token: string, id: string, input: string | object) {
    const file = typeof input === 'string';
    return fetch(base + '/v1/staff-operations/' + id, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': file ? 'text/csv' : 'application/json',
        'x-invoice-filename': 'History.csv',
      },
      body: file ? input : JSON.stringify(input),
    });
  }
  async function status(token: string, id: string) {
    return fetch(base + '/v1/staff-operations/' + id, { headers: { authorization: 'Bearer ' + token } });
  }
  async function terminal(token: string, id: string) {
    const deadline = Date.now() + 20000;
    do {
      const r = await status(token, id);
      assert.equal(r.status, 200, await r.clone().text());
      const row = await r.json();
      if (row.state === 'completed' || row.state === 'failed') return row;
      await sleep(60);
    } while (Date.now() < deadline);
    assert.fail('Operation did not settle');
  }
  try {
    await newAccount(tenant);
    await newAccount(otherTenant);
    const owner = await member(tenant, 'owner'),
      peer = await member(tenant, 'admin'),
      external = await member(otherTenant, 'owner');
    const key = randomUUID();
    await lock.query('BEGIN');
    await lock.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [tenant]);
    const accepted = await post(owner, key, csv);
    assert.equal(accepted.status, 202, await accepted.clone().text());
    const receipt = await accepted.json();
    assert.equal(receipt.id, key);
    assert.equal(receipt.label, 'History.csv');
    assert.ok(!('payload' in receipt));
    // A second connection observes the receipt even before the policy lock can be acquired.
    assert.equal((await status(owner, key)).status, 200);
    assert.equal((await status(peer, key)).status, 404);
    assert.equal((await status(external, key)).status, 404);
    await lock.query('COMMIT');
    assert.equal((await terminal(owner, key)).affected, 1);
    assert.equal((await post(owner, key, csv)).status, 200);
    assert.equal((await post(owner, key, csv.replace('1250', '1000'))).status, 409);
    assert.equal((await post(peer, key, csv)).status, 409);
    const bad = randomUUID();
    await post(
      owner,
      bad,
      csv.replace('OPS1', 'OPS2') + '\nOPS3,Missing,2026-06-01,2026-06-02,USD,Repair,1,100'
    );
    assert.equal((await terminal(owner, bad)).state, 'failed');
    assert.equal(
      (await fx.query('SELECT count(*)::int n FROM invoices WHERE tenant_id=$1', [tenant])).rows[0].n,
      1
    );
    const undo = randomUUID();
    await post(owner, undo, { kind: 'invoice-revert', batchId: key });
    assert.equal((await terminal(owner, undo)).state, 'completed');
    assert.equal((await post(owner, undo, { kind: 'invoice-revert', batchId: key })).status, 200);
    assert.equal(
      (
        await fx.query(
          'SELECT count(*)::int n FROM journal_entries WHERE tenant_id=$1 AND reversal_of IS NOT NULL',
          [tenant]
        )
      ).rows[0].n,
      1
    );
    const tasks = await fx.query(
      "INSERT INTO schedule_items(tenant_id,kind,title,duration_minutes,tzid,state) SELECT $1,'reminder','Move '||n,10,'UTC','open' FROM generate_series(1,4) n RETURNING id",
      [tenant]
    );
    const changes = tasks.rows.map((r) => ({ itemId: r.id, expectedVersion: 1, day: '2026-12-10' }));
    for (const malformed of [{ memberIds: 'wrong' }, { day: 42 }, { unknownProperty: true }]) {
      const invalidId = randomUUID();
      assert.equal(
        (await post(owner, invalidId, { kind: 'schedule-bulk', changes: [{ ...changes[0], ...malformed }] }))
          .status,
        400
      );
      assert.equal((await status(owner, invalidId)).status, 404);
    }
    const move = randomUUID();
    await post(owner, move, { kind: 'schedule-bulk', changes });
    assert.equal((await terminal(owner, move)).affected, 4);
    const stale = randomUUID();
    await post(owner, stale, {
      kind: 'schedule-bulk',
      changes: changes.map((c, i) => ({ ...c, day: '2026-12-11', expectedVersion: i === 3 ? 1 : 2 })),
    });
    assert.equal((await terminal(owner, stale)).errorCode, 'CONFLICT');
    assert.equal(
      (
        await fx.query(
          "SELECT count(*)::int n FROM schedule_items WHERE tenant_id=$1 AND local_day='2026-12-10' AND version=2",
          [tenant]
        )
      ).rows[0].n,
      4
    );
    const listResponse = await fetch(base + '/v1/staff-operations?family=dispatch', {
      headers: { authorization: 'Bearer ' + owner },
    });
    assert.equal(listResponse.status, 200);
    const list = await listResponse.json();
    assert.equal(list.length, 2);
    await lock.query('BEGIN');
    await lock.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [tenant]);
    const revoked = randomUUID();
    assert.equal((await post(peer, revoked, csv.replace('OPS1', 'revoked'))).status, 202);
    await fetch(base + '/v1/session/logout', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + peer },
    });
    await lock.query('COMMIT');
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const row = (
        await fx.query(
          'SELECT state,error_code,payload FROM fsm_office.operations WHERE tenant_id=$1 AND id=$2',
          [tenant, revoked]
        )
      ).rows[0];
      if (row.state === 'failed') {
        assert.equal(row.error_code, 'FORBIDDEN');
        assert.equal(row.payload, null);
        break;
      }
      await sleep(80);
    }
    assert.equal(
      (
        await fx.query('SELECT state FROM fsm_office.operations WHERE tenant_id=$1 AND id=$2', [
          tenant,
          revoked,
        ])
      ).rows[0].state,
      'failed'
    );
    assert.equal(
      (
        await fx.query("SELECT count(*)::int n FROM invoices WHERE tenant_id=$1 AND number='revoked'", [
          tenant,
        ])
      ).rows[0].n,
      0
    );
  } finally {
    await lock.query('ROLLBACK');
    lock.release();
    await api.close();
    await Promise.all([fx.end(), appPool.end(), identityPool.end()]);
  }
});
