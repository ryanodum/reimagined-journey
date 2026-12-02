import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import { financialResolvers } from '../../services/api/src/financial.ts';
import { withStaffContext, type ApiContext } from '../../services/api/src/staff-context.ts';
import { financialViewer, staffBillingHome } from '../../packages/domains/src/financial-staff.ts';

test('billing returns ordered pages and evaluates scoped invoices against one policy and assignment snapshot', async () => {
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  const app = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
  const tenant = randomUUID(),
    client = randomUUID(),
    property = randomUUID();
  const jobs = [randomUUID(), randomUUID()];
  const owner = randomUUID(),
    manager = randomUUID(),
    actors: ApiContext[] = [];
  try {
    await admin.query(
      "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Billing scope','US','USD')",
      [tenant],
    );
    for (const [member, role] of [
      [owner, 'owner'],
      [manager, 'manager'],
    ] as const) {
      const identity = randomUUID(),
        session = randomUUID();
      await admin.query('INSERT INTO identities(id,email) VALUES($1,$2)', [
        identity,
        identity + '@example.test',
      ]);
      await admin.query(
        "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,$4,$4,'active')",
        [tenant, member, identity, role],
      );
      await admin.query(
        `INSERT INTO access_sessions(tenant_id,id,member_id,generation,device_ref,authenticated_at,expires_at,access_digest)
        VALUES($1,$2,$3,1,'billing test',now(),now()+interval '1 day',digest(($2::uuid)::text,'sha256'))`,
        [tenant, session, member],
      );
      actors.push({
        actor: {
          tenantId: tenant,
          identityId: identity,
          memberId: member,
          sessionId: session,
          roleKey: role,
        },
        appPool: app,
        transport: 'authenticated_service',
      });
    }
    await admin.query(
      `INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
      VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL),49900)`,
      [tenant],
    );
    await admin.query(
      `INSERT INTO member_permissions(tenant_id,member_id,capability,action,scope,effect,changed_by)
      VALUES($1,$2,'invoices','read','assigned','allow',$3)`,
      [tenant, manager, owner],
    );
    await admin.query(
      `INSERT INTO clients(tenant_id,id,display_name,kind,created_by) VALUES($1,$2,'Customer','person',$3)`,
      [tenant, client, owner],
    );
    await admin.query(
      `INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code)
      VALUES($1,$2,$3,'Service road','Sample City','US')`,
      [tenant, property, client],
    );
    for (const [n, id] of jobs.entries()) {
      await admin.query(
        `INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,title,kind,status,currency,created_by)
        VALUES($1,$2,$3,$4,$5,'Service','one_off','closed','USD',$6)`,
        [tenant, id, client, property, n + 1, owner],
      );
    }
    await admin.query('INSERT INTO job_team_members(tenant_id,job_id,member_id) VALUES($1,$2,$3)', [
      tenant,
      jobs[0],
      manager,
    ]);
    await admin.query(
      `INSERT INTO invoices(tenant_id,number,client_id,property_id,state,currency,subtotal_minor,issued_on,due_on,created_by)
      SELECT $1,lpad(n::text,4,'0'),$2,$3,'issued','USD',n*100,current_date,current_date+30,$4 FROM generate_series(1,503)n`,
      [tenant, client, property, owner],
    );
    for (const [number, job] of [
      ['0503', jobs[0]],
      ['0001', jobs[0]],
      ['0001', jobs[1]],
    ]) {
      await admin.query(
        `INSERT INTO invoice_sources(tenant_id,invoice_id,job_id,tax_fingerprint)
        SELECT tenant_id,id,$3,'none' FROM invoices WHERE tenant_id=$1 AND number=$2`,
        [tenant, number, job],
      );
    }
    const home = (ctx: ApiContext) => financialResolvers.Query.financialWorkspace(undefined, undefined, ctx);
    const numbers = (data: Awaited<ReturnType<typeof home>>) =>
      data.invoices.map((i: { number: string }) => i.number);
    const ownerHome = await home(actors[0]);
    assert.deepEqual(
      numbers(ownerHome),
      Array.from({ length: 503 }, (_, i) => String(503 - i).padStart(4, '0')),
    );
    assert.equal(ownerHome.invoices[502].availableMinor, '100');
    assert(!('memberIds' in ownerHome.jobs[0]) && !('ownerId' in ownerHome.clients[0]));
    const scoped = actors[1];
    assert.deepEqual(numbers(await home(scoped)), ['0503']);
    await withStaffContext(scoped, 'read-snapshot', async (db, policy) => {
      // A committed assignment in another connection becomes visible on the next request.
      await admin.query('INSERT INTO job_team_members(tenant_id,job_id,member_id) VALUES($1,$2,$3)', [
        tenant,
        jobs[1],
        manager,
      ]);
      assert.deepEqual(
        numbers(await staffBillingHome(db, await financialViewer(db, { actor: scoped.actor, policy }))),
        ['0503'],
      );
    });
    assert.deepEqual(numbers(await home(scoped)), ['0503', '0001']);
    // Visit assignments on a merged client contribute to its surviving client's scope.
    const survivor = randomUUID(),
      originalClient = randomUUID(),
      originalProperty = randomUUID();
    const originalJob = randomUUID(),
      visitItem = randomUUID(),
      crew = randomUUID();
    await admin.query(
      `INSERT INTO clients(tenant_id,id,display_name,kind,created_by)
      VALUES($1,$2,'Surviving customer','person',$4),($1,$3,'Original customer','person',$4)`,
      [tenant, survivor, originalClient, owner],
    );
    await admin.query('UPDATE clients SET merged_into=$2 WHERE tenant_id=$1 AND id=$3', [
      tenant,
      survivor,
      originalClient,
    ]);
    await admin.query(
      `INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code)
      VALUES($1,$2,$3,'1 Road','Sample City','US')`,
      [tenant, originalProperty, originalClient],
    );
    await admin.query(
      `INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,title,kind,status,currency,created_by)
      VALUES($1,$2,$3,$4,3,'Earlier job','one_off','closed','USD',$5)`,
      [tenant, originalJob, originalClient, originalProperty, owner],
    );
    await admin.query(
      `INSERT INTO schedule_items(tenant_id,id,kind,title,duration_minutes,tzid,state)
      VALUES($1,$2,'visit','Earlier visit',45,'Etc/UTC','open')`,
      [tenant, visitItem],
    );
    await admin.query(
      'INSERT INTO visits(tenant_id,job_id,schedule_item_id,one_off_slot) VALUES($1,$2,$3,1)',
      [tenant, originalJob, visitItem],
    );
    await admin.query(
      'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)',
      [tenant, visitItem, manager],
    );
    await admin.query(
      `INSERT INTO invoices(tenant_id,client_id,number,state,currency,subtotal_minor,issued_on,due_on,created_by)
      VALUES($1,$2,'FAMILY','issued','USD',1200,current_date,current_date+30,$3)`,
      [tenant, survivor, owner],
    );
    assert(numbers(await home(scoped)).includes('FAMILY'));
    await admin.query('DELETE FROM schedule_assignments WHERE tenant_id=$1 AND schedule_item_id=$2', [
      tenant,
      visitItem,
    ]);
    assert(!numbers(await home(scoped)).includes('FAMILY'));
    await admin.query(
      "UPDATE member_permissions SET scope='crew' WHERE tenant_id=$1 AND member_id=$2 AND capability='invoices' AND action='read'",
      [tenant, manager],
    );
    await admin.query("INSERT INTO crews(tenant_id,id,name) VALUES($1,$2,'Billing crew')", [tenant, crew]);
    await admin.query(
      "INSERT INTO crew_memberships(tenant_id,crew_id,member_id,joined_at) VALUES($1,$2,$3,now()-interval '2 days')",
      [tenant, crew, manager],
    );
    await admin.query('INSERT INTO schedule_crews(tenant_id,schedule_item_id,crew_id) VALUES($1,$2,$3)', [
      tenant,
      visitItem,
      crew,
    ]);
    assert(numbers(await home(scoped)).includes('FAMILY'));
    await admin.query(
      "UPDATE crew_memberships SET left_at=now()-interval '1 day' WHERE tenant_id=$1 AND crew_id=$2",
      [tenant, crew],
    );
    assert(!numbers(await home(scoped)).includes('FAMILY'));
    await admin.query('UPDATE access_sessions SET revoked_at=now() WHERE tenant_id=$1 AND id=$2', [
      tenant,
      scoped.actor.sessionId,
    ]);
    await assert.rejects(() => home(scoped), /session is no longer active/i);
  } finally {
    await Promise.all([admin.end(), app.end()]);
  }
});
