import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import { seedFieldDay } from '../../apps/mobile/tests/seed-field-day.ts';
import type { ValidatedFieldDay, UnchangedFieldDay } from '../../packages/contracts/src/field-offline.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { buildServer } from '../../services/api/src/server.ts';

test('field-day revalidation preserves per-visit note limits and reflects concurrent dispatch and permission edits', async (t) => {
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  const appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL, options: '-c lock_timeout=4000' });
  const identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  let reads = 0;
  appPool.on('connect', (client) => {
    client.query = new Proxy(client.query, {
      apply(target, receiver, args) {
        reads++;
        return Reflect.apply(target, receiver, args);
      },
    });
  });
  const api = await buildServer({ appPool, identityPool });
  t.after(async () => {
    await api.close();
    await Promise.all([fixture.end(), appPool.end(), identityPool.end()]);
  });
  const tenant = randomUUID();
  await fixture.query(
    "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Field revalidation','US','USD')",
    [tenant],
  );
  await fixture.query(
    `INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
    VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),49900)`,
    [tenant],
  );
  async function staff(role: 'owner' | 'field_crew') {
    const member = randomUUID(),
      identity = randomUUID(),
      email = identity + '@example.test',
      password = randomUUID();
    await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      identity,
      email,
      await hashPassword(password),
    ]);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,role_key,state,display_name) VALUES($1,$2,$3,$4,'active',$4)",
      [tenant, member, identity, role],
    );
    const sign = await api.inject({
      method: 'POST',
      url: '/v1/session/login',
      payload: { tenantId: tenant, email, password },
    });
    assert.equal(sign.statusCode, 200);
    const installKey = randomUUID();
    return {
      member,
      visitRecords: async (id: string) => {
        const reply = await api.inject({
          method: 'POST',
          url: '/api/graphql/2026-11-01',
          headers: { authorization: 'Bearer ' + sign.json().accessToken },
          payload: {
            query: 'query($parent:WorkParent!){fieldNotes(parent:$parent){id} fieldChecklists(parent:$parent){id}}',
            variables: { parent: { kind: 'visit', id } },
          },
        });
        assert.equal(reply.statusCode, 200);
        const result = reply.json();
        assert.equal(result.errors, undefined);
        return result.data as { fieldNotes: { id: string }[]; fieldChecklists: { id: string }[] };
      },
      read: (preference?: string, installation = installKey) =>
        api.inject({
          method: 'POST',
          url: '/v1/field/snapshot' + (preference ? '?contentHash=' + preference : ''),
          headers: { authorization: 'Bearer ' + sign.json().accessToken },
          payload: { installKey: installation, platform: 'web', locale: 'en' },
        }),
    };
  }
  const owner = await staff('owner'),
    crew = await staff('field_crew');
  const route = await seedFieldDay(fixture, tenant);
  for (const visit of [route.today, route.changed]) {
    await fixture.query(
      `WITH notes AS (
      INSERT INTO field_notes(tenant_id,author_id,body,carry_forward,created_at)
      SELECT $1,$2,'Inspection '||n,false,now()+n*interval '1 second' FROM generate_series(0,101) n
      RETURNING tenant_id,id,body
    ) INSERT INTO note_links(tenant_id,note_id,record_kind,record_id,pinned_at)
    SELECT tenant_id,id,'visit',$3,CASE WHEN body IN ('Inspection 0','Inspection 3') THEN now() END FROM notes`,
      [tenant, owner.member, visit.id],
    );
  }
  // A simultaneous snapshot reader can share the company policy lock, including
  // when another device is registering for the first time.
  const reader = await fixture.connect();
  try {
    await reader.query('BEGIN');
    await reader.query('SELECT id FROM tenants WHERE id=$1 FOR SHARE', [tenant]);
    assert.equal((await owner.read()).statusCode, 200);
    const contested = randomUUID();
    const sessions = [owner, crew];
    const registrations = await Promise.all(sessions.map((actor) => actor.read('include', contested)));
    assert.deepEqual(registrations.map((r) => r.statusCode).sort(), [200, 403]);
    const device = await fixture.query('SELECT member_id FROM field_devices WHERE tenant_id=$1 AND install_key=$2', [tenant, contested]);
    assert.equal(device.rowCount, 1);
    assert.equal(device.rows[0].member_id, sessions[registrations.findIndex((r) => r.statusCode === 200)].member);
  } finally {
    await reader.query('ROLLBACK');
    reader.release();
  }

  const canonicalRecords = await owner.visitRecords(route.today.id);
  const uppercaseRecords = await owner.visitRecords(route.today.id.toUpperCase());
  assert.equal(canonicalRecords.fieldNotes.length, 100);
  assert.equal(uppercaseRecords.fieldNotes.length, 100, 'An uppercase visit UUID must resolve the same notes');
  assert.equal(canonicalRecords.fieldChecklists[0].id, route.checklist);
  assert.deepEqual(uppercaseRecords, canonicalRecords);
  const original = (await owner.read()).json<ValidatedFieldDay>();
  assert.equal(original.contentHash, undefined);
  const first = (await owner.read('include')).json<ValidatedFieldDay>();
  assert.match(first.contentHash!, /^[a-f0-9]{64}$/);
  assert.deepEqual(first.visits, original.visits);
  assert.deepEqual(
    first.visits.map((v) => v.id),
    [route.today.id, route.changed.id],
  );
  for (const visit of first.visits) {
    assert.equal(visit.notes?.length, 100);
    assert.equal(visit.notes?.[0].body, 'Inspection 3');
    assert.equal(visit.notes?.[1].body, 'Inspection 101');
    assert.ok(!visit.notes?.some((n) => n.body === 'Inspection 0'));
  }
  assert.equal(first.visits[0].checklists[0].id, route.checklist);
  assert.equal(first.visits[1].checklists.length, 0);
  const confirmation = (await owner.read(first.contentHash!)).json<UnchangedFieldDay>();
  assert.deepEqual(Object.keys(confirmation).sort(), ['asOf', 'contentHash', 'unchanged']);
  assert.equal(confirmation.unchanged, true);
  assert.equal(confirmation.contentHash, first.contentHash);
  assert.ok(confirmation.asOf > first.asOf);

  await fixture.query(
    "UPDATE schedule_items SET title='A dispatch change',version=version+1 WHERE tenant_id=$1 AND id=$2",
    [tenant, route.changed.item],
  );
  const revised = (await owner.read(first.contentHash!)).json<ValidatedFieldDay>();
  assert.notEqual(revised.contentHash, first.contentHash);
  assert.deepEqual(
    revised.visits.map((v) => v.id),
    [route.changed.id, route.today.id],
  );
  assert.equal(revised.visits[0].title, 'A dispatch change');

  await fixture.query(
    'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)',
    [tenant, route.today.item, crew.member],
  );
  const assigned = (await crew.read(revised.contentHash!)).json<ValidatedFieldDay>();
  assert.deepEqual(
    assigned.visits.map((v) => v.id),
    [route.today.id],
  );
  assert.equal(assigned.visits[0].notes?.length, 100);
  await fixture.query(
    "INSERT INTO member_permissions(tenant_id,member_id,capability,action,scope,effect,changed_by) VALUES($1,$2,'notes','read','all','deny',$3)",
    [tenant, crew.member, owner.member],
  );
  const denied = (await crew.read(assigned.contentHash!)).json<ValidatedFieldDay>();
  assert.deepEqual(denied.visits[0].notes, []);
  assert.equal(denied.visits[0].checklists[0].id, route.checklist);
  await fixture.query(
    'DELETE FROM schedule_assignments WHERE tenant_id=$1 AND schedule_item_id=$2 AND member_id=$3',
    [tenant, route.today.item, crew.member],
  );
  const removed = (await crew.read(denied.contentHash!)).json<ValidatedFieldDay>();
  assert.deepEqual(removed.visits, []);
  const revoker = await fixture.connect();
  try {
    await revoker.query('BEGIN');
    const pid = (await revoker.query('SELECT pg_backend_pid() AS id')).rows[0].id;
    await revoker.query('UPDATE field_devices SET revoked_at=now() WHERE tenant_id=$1 AND member_id=$2', [tenant, crew.member]);
    const confirming = crew.read(removed.contentHash!);
    let waiting = false;
    for (let attempt = 0; attempt < 75 && !waiting; attempt++) {
      waiting = (await fixture.query('SELECT EXISTS(SELECT FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS waiting',[pid])).rows[0].waiting;
      if (!waiting) await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(waiting, 'the in-flight confirmation must wait for a revocation on its own device');
    await revoker.query('COMMIT');
    assert.equal((await confirming).statusCode, 403);
  } finally {
    await revoker.query('ROLLBACK');
    revoker.release();
  }

  const beforeSmall = reads;
  const small = (await owner.read('include')).json<ValidatedFieldDay>();
  const smallReads = reads - beforeSmall;
  assert.equal(small.visits.length, 2);
  assert.ok(smallReads > 0);
  await seedFieldDay(fixture, tenant);
  await seedFieldDay(fixture, tenant);
  const beforeLarger = reads;
  const larger = (await owner.read('include')).json<ValidatedFieldDay>();
  assert.equal(larger.visits.length, 6);
  assert.equal(reads - beforeLarger, smallReads, 'Additional visits must not add SQL round trips');
  const unchanged = await owner.read(larger.contentHash!);
  assert.equal(unchanged.json<UnchangedFieldDay>().unchanged, true);
  assert.ok(Buffer.byteLength(unchanged.body) < 250);
});
