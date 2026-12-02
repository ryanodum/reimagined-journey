import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { drainMembershipRenewals } from '../../packages/domains/src/service-extensions.ts';
import { batchReady } from '../../services/worker/src/readiness.ts';
test('due membership renewals use tenant dates, emit once across worker retries, and leave independent billing alone', async () => {
  const url = process.env.FSM_TEST_DATABASE_URL;
  assert(url);
  const admin = new Pool({ connectionString: url }),
    worker = new Pool({ connectionString: url, options: '-c role=fsm_worker_runtime' });
  const a = randomUUID(),
    b = randomUUID(),
    ids: string[] = [];
  try {
    for (const tenant of [a, b]) {
      const client = randomUUID(),
        offer = randomUUID();
      await admin.query(
        "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Renewal fixture','US','USD','America/Los_Angeles')",
        [tenant],
      );
      await admin.query(
        "INSERT INTO clients(tenant_id,id,kind,display_name) VALUES($1,$2,'person','Member')",
        [tenant, client],
      );
      await admin.query(
        "INSERT INTO membership_offers(tenant_id,id,code,revision,name,renewal_period,currency,fee_minor) VALUES($1,$2,'HOME',1,'Home care','1 month','USD',1000)",
        [tenant, offer],
      );
      const due = randomUUID();
      ids.push(due);
      await admin.query(
        `WITH clock AS (SELECT (now() AT TIME ZONE 'America/Los_Angeles')::date AS today)
        INSERT INTO service_memberships(tenant_id,id,client_id,offer_id,starts_on,renews_on,auto_renew,state)
        SELECT $1,id,$3,$4,today-35,today+days,enabled,state FROM clock,
         (VALUES ($2::uuid,0,true,'active'),(gen_random_uuid(),0,false,'active'),(gen_random_uuid(),0,true,'canceled'),
           (gen_random_uuid(),2,true,'active')) AS options(id,days,enabled,state)`,
        [tenant, due, client, offer],
      );
    }
    assert(await batchReady(worker, a, 'integrations'));
    assert.equal(
      (await Promise.all([drainMembershipRenewals(worker, a), drainMembershipRenewals(worker, a)])).reduce(
        (x, y) => x + y,
      ),
      1,
    );
    assert.equal(await drainMembershipRenewals(worker, a), 0);
    const emitted = await admin.query(
      `SELECT e.payload->>'membershipId' id, e.payload->>'renewalDate' due,m.renews_on::text AS next,r.next_renewal_date::text AS recorded
      FROM outbox_events e JOIN membership_renewal_events r ON(r.tenant_id,r.event_id)=(e.tenant_id,e.id)
      JOIN service_memberships m ON(m.tenant_id,m.id)=(r.tenant_id,r.membership_id)
      WHERE e.tenant_id=ANY($1::uuid[]) AND e.topic='membership.renewed'`,
      [[a, b]],
    );
    assert.equal(emitted.rowCount, 1);
    assert.equal(emitted.rows[0].id, ids[0]);
    assert.equal(emitted.rows[0].next, emitted.rows[0].recorded);
    assert(emitted.rows[0].next > emitted.rows[0].due);
    assert.equal(
      (await admin.query('SELECT FROM invoices WHERE tenant_id=ANY($1::uuid[])', [[a, b]])).rowCount,
      0,
    );
    assert.equal(await drainMembershipRenewals(worker, b), 1);
  } finally {
    await Promise.all([admin.end(), worker.end()]);
  }
});
