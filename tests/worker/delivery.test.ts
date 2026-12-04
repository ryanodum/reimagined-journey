import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { deactivateTeamMember } from '../../packages/domains/src/team.ts';
import { jobId, OutboxWorker, readTenants, topic } from '../../services/worker/src/delivery.ts';
import { connectConsumer, connectRelay, enqueue } from '../../services/worker/src/queue.ts';

const required = (name: string): string => {
  const value = process.env[name];
  assert.ok(value,`Missing ${name} (run the isolated worker-test harness)`);
  return value;
};

test('deactivation delivery survives a lost relay and Redis loss, scopes effects and commits one receipt', {timeout:45000}, async t => {
  const fixture = new pg.Pool({connectionString:required('FSM_TEST_DATABASE_URL')});
  const app = new pg.Pool({connectionString:required('FSM_DATABASE_URL')});
  const workers = new pg.Pool({connectionString:required('FSM_WORKER_DATABASE_URL')});
  t.after(async () => { await Promise.all([fixture.end(),app.end(),workers.end()]); });
  const tenantId=randomUUID(), otherTenant=randomUUID(), member=randomUUID(), owner=randomUUID(), session=randomUUID();
  const ownerIdentity=randomUUID(), memberIdentity=randomUUID(), appId=randomUUID();
  for (const id of [tenantId,otherTenant]) {
    await fixture.query("INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Service team','US','USD')",[id]);
    await fixture.query(`INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent,extra_seat_unit_amount)
      VALUES($1,'Connect',5,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),19900,2900)`,[id]);
  }
  for (const id of [ownerIdentity,memberIdentity]) {
    await fixture.query('INSERT INTO identities(id,email) VALUES($1,$2)',[id,id+'@example.test']);
  }
  for (const [tenant,id,identity,role] of [[tenantId,owner,ownerIdentity,'owner'],[tenantId,member,memberIdentity,'manager'],
    [otherTenant,member,memberIdentity,'manager']]) {
    await fixture.query(`INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at)
      VALUES($1,$2,$3,'Staff',$4,'active',now())`,[tenant,id,identity,role]);
  }
  await fixture.query(`INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,device_ref,generation,authenticated_at,expires_at)
    VALUES($1,$2,$3,$4,'test',1,now(),now()+interval '1 hour')`,[tenantId,session,owner,randomBytes(32)]);
  await fixture.query(`INSERT INTO oauth_apps(id,developer_id,slug,display_name,visibility,allowed_scopes,redirect_uris)
    VALUES($1,$2,$3,'Accounting','private',ARRAY['invoices.read'],ARRAY['https://example.test/callback'])`,[appId,ownerIdentity,'worker-'+appId]);

  async function grant(tenant: string, authorizedBy: string) {
    const result=await fixture.query<{id:string}>(`INSERT INTO oauth_grants(tenant_id,app_id,member_id,scopes)
      VALUES($1,$2,$3,ARRAY['invoices.read']) RETURNING id`,[tenant,appId,authorizedBy]);
    return result.rows[0]!.id;
  }
  async function connection(tenant: string, authorizedBy: string) {
    const g=await grant(tenant,authorizedBy);
    const result=await fixture.query<{id:string}>(`INSERT INTO connector_connections
      (tenant_id,provider_key,member_id,grant_id,external_account,mode,authorization_scopes,status)
      VALUES($1,'xero',$2,$3,$4,'simulator',ARRAY['invoices.read'],'connected') RETURNING id`,
      [tenant,authorizedBy,g,randomUUID()]);
    return result.rows[0]!.id;
  }
  async function connectorJob(tenant:string,connectionId:string,status:string) {
    const result=await fixture.query<{id:string}>(`INSERT INTO connector_jobs
      (tenant_id,connection_id,operation,idempotency_key,payload_ref,run_at,status)
      VALUES($1,$2,'sync_invoice',$3,'private-ref',now(),$4) RETURNING id`,[tenant,connectionId,randomUUID(),status]);
    return result.rows[0]!.id;
  }
  const revoked=await connection(tenantId,member), replacement=await connection(tenantId,member);
  const expected = new Map<string, { status:string; last_error_class:string|null }>();
  const cancelled = { status:'dead', last_error_class:'authorization_revoked' };
  const ready = { status:'ready', last_error_class:null };
  for (const status of ['ready','retry','running']) {
    expected.set(await connectorJob(tenantId,revoked,status),cancelled);
  }
  expected.set(await connectorJob(tenantId,revoked,'done'),{ status:'done',last_error_class:null });
  expected.set(await connectorJob(tenantId,replacement,'ready'),cancelled);
  expected.set(await connectorJob(tenantId,await connection(tenantId,owner),'ready'),ready);
  expected.set(await connectorJob(otherTenant,await connection(otherTenant,member),'retry'),{ status:'retry',last_error_class:null });

  // SQL launcher output can be CSV or the rows printed by earlier launchers.
  for (const separator of [',','\n']) {
    const set=readTenants(`\n${[tenantId,otherTenant].join(separator)}\r\n`);
    assert.deepEqual([...set],[tenantId,otherTenant]);
    const multi=new OutboxWorker(workers,set);
    assert.equal(await multi.claim(otherTenant),undefined);
  }
  assert.throws(() => readTenants(`${tenantId},,${otherTenant}`), /tenant UUIDs/);
  const runtime=new OutboxWorker(workers,readTenants(tenantId));
  const queue=connectRelay(required('FSM_REDIS_URL'),tenantId);
  const subscriber=connectConsumer(required('FSM_REDIS_URL'),tenantId,runtime);
  t.after(async () => { await subscriber.close(); await queue.close(); });
  const tx=await app.connect();
  try {
    await tx.query('BEGIN');
    await tx.query("SELECT set_config('fsm.tenant_id',$1,true)",[tenantId]);
    await deactivateTeamMember(tx,{tenantId,memberId:owner,sessionId:session},{memberId:member,requestId:randomUUID()});
    assert.equal(await runtime.claim(tenantId),undefined,'The relay must never see an uncommitted command');
    await tx.query('COMMIT');
  } catch (error) { await tx.query('ROLLBACK'); throw error; }
  finally {tx.release();}
  // A new administrator reconnects one of the accounts before asynchronous cleanup.
  await fixture.query(`UPDATE connector_connections SET member_id=$1,grant_id=$2,status='connected'
    WHERE tenant_id=$3 AND id=$4`,[owner,await grant(tenantId,owner),tenantId,replacement]);
  // Work queued under the new grant survives the prior member's cleanup.
  expected.set(await connectorJob(tenantId,replacement,'ready'),ready);
  // Exercise the asynchronous fence against a delayed writer holding the old connection.
  expected.set(await connectorJob(tenantId,revoked,'ready'),{ status:'dead', last_error_class:'grant_revoked' });
  await assert.rejects(runtime.claim(otherTenant),/outside worker assignment/);
  await assert.rejects(runtime.status(otherTenant),/outside worker assignment/);
  const pending = await runtime.status(tenantId);
  assert.equal(pending.outstanding,1);
  assert.equal(pending.claimable,1);
  assert.ok(pending.oldestClaimableOverdueMs !== null && pending.oldestClaimableOverdueMs>=0);

  // Loss of transport for longer than the poison-message budget cannot retire a valid event.
  for (let i=0; i<9; i++) {
    const offlineLease=await runtime.claim(tenantId);
    assert.ok(offlineLease);
    await assert.rejects(runtime.publish(offlineLease, async () => { throw new Error('offline'); }), /offline/);
    const row=(await fixture.query(`UPDATE outbox_events SET next_attempt_at=now()-interval '1 second'
      WHERE tenant_id=$1 AND id=$2 RETURNING dead_at,invalid_delivery_attempts`,[tenantId,offlineLease.eventId])).rows[0];
    assert.equal(row.dead_at,null);
    assert.equal(row.invalid_delivery_attempts,0);
  }
  const first=await runtime.claim(tenantId);
  assert.ok(first);
  const claimed = await runtime.status(tenantId);
  assert.equal(claimed.leased,1);
  assert.equal(claimed.claimable,0);
  assert.equal(claimed.oldestClaimableOverdueMs,null);
  const pointer={tenantId,eventId:first.eventId};
  await enqueue(queue,pointer); // relay crashes before its PostgreSQL acknowledgement
  assert.equal(await runtime.claim(tenantId),undefined,'A second relay must respect a live lease');
  await fixture.query("UPDATE outbox_events SET lease_until=now()-interval '1 second' WHERE tenant_id=$1 AND id=$2",[tenantId,first.eventId]);
  const second=await runtime.claim(tenantId);
  assert.ok(second && second.generation!==first.generation);
  await runtime.publish(second,p => enqueue(queue,p));
  assert.equal((await runtime.status(tenantId)).publishedAwaitingReceipt,1);
  assert.equal(await queue.getWaitingCount(),1,'Reclaimed lease must reuse stable BullMQ identity');
  await queue.remove(jobId(pointer)); // simulate loss of published queue state
  await fixture.query("UPDATE outbox_events SET next_attempt_at=now()-interval '1 second' WHERE tenant_id=$1 AND id=$2",[tenantId,first.eventId]);
  assert.equal(await runtime.relay(tenantId,p => enqueue(queue,p)),1);
  assert.ok(await queue.getJob(jobId(pointer)),'Unreceipted event was not reconstructed');
  const completion = new Promise<void>((resolve,reject) => {
    subscriber.once('completed',job => {
      if(job.id===jobId(pointer)) resolve(); else reject(new Error('Unexpected completed job'));
    });
    subscriber.once('failed',(_job,err) => reject(err));
    subscriber.once('error',reject);
  });
  const running=subscriber.run();
  try { await completion; } finally { await subscriber.close(); await running; }
  await runtime.consume(pointer);
  const receipts=await fixture.query('SELECT consumer FROM consumer_receipts WHERE tenant_id=$1 AND event_id=$2',[tenantId,first.eventId]);
  assert.deepEqual(receipts.rows,[{consumer:'connectors.cancelRevokedJobs.v1'}]);
  const actual=await fixture.query<{id:string;status:string;last_error_class:string|null}>(
    'SELECT id,status,last_error_class FROM connector_jobs WHERE id=ANY($1::uuid[])',[[...expected.keys()]]);
  assert.equal(actual.rowCount,expected.size);
  for (const job of actual.rows) {
    assert.deepEqual({status:job.status,last_error_class:job.last_error_class},expected.get(job.id));
  }
  assert.equal(await runtime.claim(tenantId),undefined);

  // A poison event can never mutate state or spin forever after Redis removes a failed pointer.
  const poison=(await fixture.query<{id:string}>(`INSERT INTO outbox_events
    (tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id)
    VALUES($1,$2,'member',$3,999,'{}'::jsonb,$4) RETURNING id`,[tenantId,topic,member,randomUUID()])).rows[0]!;
  for(let attempt=0;attempt<8;attempt++) {
    await fixture.query("UPDATE outbox_events SET next_attempt_at=now()-interval '1 second' WHERE tenant_id=$1 AND id=$2",[tenantId,poison.id]);
    const lease=await runtime.claim(tenantId);
    assert.equal(lease?.eventId,poison.id);
    await assert.rejects(runtime.consume({tenantId,eventId:poison.id}),/unsupported_event/);
  }
  assert.deepEqual((await fixture.query(`SELECT dead_at IS NOT NULL AS dead,attempt_count,last_error_code
    FROM outbox_events WHERE tenant_id=$1 AND id=$2`,[tenantId,poison.id])).rows,
    [{dead:true,attempt_count:8,last_error_code:'unsupported_event'}]);
  assert.deepEqual(await runtime.status(tenantId),{
    outstanding:0,claimable:0,leased:0,publishedAwaitingReceipt:0,
    deadLetters:1,oldestOutstandingMs:null,oldestClaimableOverdueMs:null
  });
  assert.equal(await runtime.claim(tenantId),undefined);
});
