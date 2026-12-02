import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { Pool } from 'pg';
import { backlogPage, type BacklogInput } from '../../packages/domains/src/dispatch-backlog.ts';
import { digest } from '../../packages/domains/src/intake-validation.ts';
import type { IdentityPrincipal } from '../../packages/domains/src/identity.ts';
import { withStaffContext } from '../../services/api/src/staff-context.ts';

describe('Dispatch backlog continuations over mutable, scoped rows', () => {
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  const app = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
  const tenant = randomUUID();
  const actor = (roleKey: IdentityPrincipal['roleKey']): IdentityPrincipal => ({
    tenantId: tenant,
    memberId: randomUUID(),
    identityId: randomUUID(),
    sessionId: randomUUID(),
    roleKey
  });
  const owner = actor('owner');
  const field = actor('admin');
  const records = new Map<string, { client: string; job: string }>();
  const kinds = ['assessment', 'event', 'reminder', 'task', 'visit'];
  const ids = (page: Awaited<ReturnType<typeof backlogPage>>) => page.items.map((row) => row.item.id);
  const page = (input: BacklogInput, member = owner) =>
    withStaffContext(
      { actor: member, appPool: app, transport: 'authenticated_service' },
      false,
      (db, policy) => backlogPage(db, policy, input)
    );
  const legacy = (id: string, sort: string) =>
    Buffer.from(
      JSON.stringify({
        id,
        filter: digest([tenant, owner.memberId, sort, null, null, [], kinds]).toString('hex')
      })
    ).toString('base64url');
  before(async () => {
    assert(process.env.FSM_DATABASE_URL && process.env.FSM_TEST_DATABASE_URL);
    await admin.query(
      "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Backlog test','US','USD','Etc/UTC')",
      [tenant]
    );
    await admin.query(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now()-interval '1 day',null,'[)'),59900)",
      [tenant]
    );
    for (const a of [owner, field]) {
      await admin.query("INSERT INTO identities(id,email,password_hash) VALUES($1,$2,'synthetic')", [
        a.identityId,
        a.identityId + '@example.test'
      ]);
      await admin.query(
        "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Staff',$4,'active')",
        [tenant, a.memberId, a.identityId, a.roleKey]
      );
      await admin.query(
        "INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,device_ref,generation,authenticated_at,expires_at) VALUES($1,$2,$3,$4,'fixture',1,now(),now()+interval '1 day')",
        [tenant, a.sessionId, a.memberId, randomBytes(32)]
      );
    }
    for (const resource of ['clients', 'pricing', 'jobs']) {
      await admin.query(
        "INSERT INTO member_permissions(tenant_id,member_id,capability,action,effect,scope,changed_by) VALUES($1,$2,$3,'read','allow','own',$4)",
        [tenant, field.memberId, resource, owner.memberId]
      );
    }
    for (let n = 0; n < 10; n++) {
      const item = randomUUID();
      const visit = n < 7;
      const client = randomUUID(),
        prop = randomUUID(),
        job = randomUUID();
      const createdBy = n % 2 === 0 ? owner.memberId : field.memberId;
      if (visit) {
        await admin.query(
          "INSERT INTO clients(tenant_id,id,display_name,kind,lifecycle,created_by) VALUES($1,$2,$3,'company','lead',$4)",
          [tenant, client, 'Client ' + Math.floor(n / 2), createdBy]
        );
        await admin.query(
          "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'1 Main','Boston','US')",
          [tenant, prop, client]
        );
        await admin.query(
          "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency,created_by) VALUES($1,$2,$3,$4,$5,'one_off',$6,'active','USD',$7)",
          [tenant, job, client, prop, n + 1, 'Job ' + n, createdBy]
        );
        await admin.query(
          "INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor) VALUES($1,$2,0,'Service',1,$3,0)",
          [tenant, job, 1000 - Math.floor(n / 2) * 100]
        );
        records.set(item, { client, job });
      }
      await admin.query(
        "INSERT INTO schedule_items(tenant_id,id,kind,title,property_id,local_day,created_at,duration_minutes,tzid,state,backlog_rank) VALUES($1,$2,$3,$4,$5,$6,timestamptz '2080-01-15 00:15+00',30,'America/New_York','open',$7)",
        [
          tenant,
          item,
          visit ? 'visit' : 'task',
          'Work ' + n,
          visit ? prop : null,
          visit ? '2080-01-' + String(1 + Math.floor(n / 2)).padStart(2, '0') : null,
          100 + n
        ]
      );
      if (visit)
        await admin.query(
          'INSERT INTO visits(tenant_id,id,job_id,schedule_item_id,one_off_slot) VALUES($1,$2,$3,$4,1)',
          [tenant, randomUUID(), job, item]
        );
    }
  });
  after(async () => {
    await Promise.all([admin.end(), app.end()]);
  });
  for (const sort of ['date', 'client', 'value', 'manual'] as const) {
    it(sort + ' continues from the observed position after moving or removing the page anchor', async () => {
      const all = ids(await page({ sort, limit: 100 }));
      const first = await page({ sort, limit: 2 });
      assert.deepEqual(ids(first), all.slice(0, 2));
      assert.match(first.nextCursor!, /^v2\./);
      const anchor = all[1];
      assert.deepEqual(ids(await page({ sort, limit: 100, after: legacy(anchor, sort) })), all.slice(2));
      const keys = records.get(anchor)!;
      const update =
        sort === 'client'
          ? 'UPDATE clients SET display_name=$3 WHERE tenant_id=$1 AND id=$2'
          : sort === 'value'
            ? 'UPDATE job_lines SET unit_price_minor=$3 WHERE tenant_id=$1 AND job_id=$2'
            : sort === 'date'
              ? 'UPDATE schedule_items SET local_day=$3 WHERE tenant_id=$1 AND id=$2'
              : 'UPDATE schedule_items SET backlog_rank=$3 WHERE tenant_id=$1 AND id=$2';
      const id = sort === 'client' ? keys.client : sort === 'value' ? keys.job : anchor;
      const old = first.items[1];
      const prior =
        sort === 'date'
          ? old.item.day
          : sort === 'client'
            ? old.clientName
            : sort === 'value'
              ? old.valueMinor
              : (
                  await admin.query('SELECT backlog_rank FROM schedule_items WHERE tenant_id=$1 AND id=$2', [
                    tenant,
                    anchor
                  ])
                ).rows[0].backlog_rank;
      await admin.query(update, [
        tenant,
        id,
        { date: '2199-12-31', client: 'ZZZ moved', value: '1', manual: '50000' }[sort]
      ]);
      try {
        let next = first.nextCursor;
        const remaining: string[] = [];
        while (next) {
          const r = await page({ sort, limit: 2, after: next });
          remaining.push(...ids(r));
          next = r.nextCursor;
          assert.equal(r.totalCount, all.length);
          assert(remaining.length <= all.length);
        }
        assert.deepEqual(remaining, all.slice(2));
      } finally {
        await admin.query(update, [tenant, id, prior]);
      }
      await admin.query("UPDATE schedule_items SET state='completed' WHERE tenant_id=$1 AND id=$2", [
        tenant,
        anchor
      ]);
      try {
        const rest = await page({ sort, limit: 100, after: first.nextCursor });
        assert.deepEqual(ids(rest), all.slice(2));
        assert.equal(rest.totalCount, all.length - 1);
        await assert.rejects(page({ sort, after: legacy(anchor, sort) }), { code: 'CONFLICT' });
      } finally {
        await admin.query("UPDATE schedule_items SET state='open' WHERE tenant_id=$1 AND id=$2", [
          tenant,
          anchor
        ]);
      }
    });
  }
  it('preserves exact monetary sort keys above JavaScript’s safe integer limit', async () => {
    const [a, b] = [...records.entries()].slice(0, 2);
    const query = 'UPDATE job_lines SET unit_price_minor=$3 WHERE tenant_id=$1 AND job_id=$2';
    await admin.query(query, [tenant, a[1].job, '9007199254740993']);
    await admin.query(query, [tenant, b[1].job, '9007199254740992']);
    try {
      const first = await page({ sort: 'value', limit: 1 });
      assert.equal(first.items[0].item.id, a[0]);
      assert.equal(first.items[0].valueMinor, '9007199254740993');
      const second = await page({ sort: 'value', limit: 1, after: first.nextCursor });
      assert.equal(second.items[0].item.id, b[0]);
      assert.equal(second.items[0].valueMinor, '9007199254740992');
    } finally {
      await admin.query(query, [tenant, a[1].job, '1000']);
      await admin.query(query, [tenant, b[1].job, '1000']);
    }
  });
  it('honors live customer and price grants, NULL ties, changed filters and identity', async () => {
    for (const sort of ['client', 'value'] as const) {
      const first = await page({ sort, limit: 4 }, field);
      const all = await page({ sort, limit: 100 }, field);
      const key = sort === 'client' ? 'clientName' : 'valueMinor';
      assert.equal(all.items.filter((r) => r[key] !== null).length, 3);
      assert.equal(first.items[3][key], null);
      assert.deepEqual(ids(await page({ sort, after: first.nextCursor }, field)), ids(all).slice(4));
      await assert.rejects(page({ sort, after: first.nextCursor }), { code: 'INVALID_INPUT' });
      await assert.rejects(page({ sort, after: first.nextCursor, workKinds: ['task'] }, field), {
        code: 'INVALID_INPUT'
      });
      const altered = first.nextCursor!.slice(0, -1) + (first.nextCursor!.endsWith('A') ? 'B' : 'A');
      await assert.rejects(page({ sort, after: altered }, field), { code: 'INVALID_INPUT' });
    }
    const old = await page({ sort: 'client', limit: 1 }, field);
    await admin.query(
      "UPDATE member_permissions SET scope='all' WHERE tenant_id=$1 AND member_id=$2 AND capability='clients'",
      [tenant, field.memberId]
    );
    await assert.rejects(page({ sort: 'client', after: old.nextCursor }, field), { code: 'INVALID_INPUT' });
  });
  it('returns the scoped count and an empty final page when the remaining backlog disappears', async () => {
    const first = await page({ sort: 'manual', workKinds: ['task'], limit: 2 });
    const original = ids(await page({ sort: 'manual', workKinds: ['task'] }));
    await admin.query("UPDATE schedule_items SET state='completed' WHERE tenant_id=$1 AND id=$2", [
      tenant,
      original[2]
    ]);
    const rest = await page({ sort: 'manual', workKinds: ['task'], after: first.nextCursor });
    assert.deepEqual(rest.items, []);
    assert.equal(rest.totalCount, 2);
    assert.equal(rest.nextCursor, null);
  });
});
