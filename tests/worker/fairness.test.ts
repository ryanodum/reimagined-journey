import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool, type PoolClient } from 'pg';
import { jobId, OutboxWorker, topic } from '../../services/worker/src/delivery.ts';
import {
  connectConsumer,
  connectRelay,
  enqueue,
  openQueueConnections,
} from '../../services/worker/src/queue.ts';

async function waitFor(ready: () => Promise<boolean>, timeout: number, context: string) {
  const deadline = Date.now() + timeout;
  while (!(await ready())) {
    if (Date.now() >= deadline) assert.fail(context);
    await delay(60);
  }
}

async function tenant(db: Pool) {
  const id = randomUUID();
  await db.query(
    "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Service location','US','USD')",
    [id]
  );
  return id;
}

async function emitDeactivation(db: Pool, t: string, member = randomUUID(), identity = randomUUID()) {
  const result = await db.query<{ id: string }>(
    `INSERT INTO outbox_events
    (tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id)
    VALUES($1,$2,'member',$3,1,$4,$5) RETURNING id`,
    [t, topic, member, { memberId: member, identityId: identity }, randomUUID()]
  );
  return result.rows[0]!.id;
}

async function blockedBy(db: Pool, blocker: number, sql: string) {
  const result = await db.query<{ blocked: boolean }>(
    `SELECT EXISTS(SELECT FROM pg_stat_activity
    WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)) AND query LIKE $2) AS blocked`,
    [blocker, sql]
  );
  return result.rows[0]!.blocked;
}

async function unlock(db: PoolClient) {
  try {
    await db.query('ROLLBACK');
  } finally {
    db.release();
  }
}

test(
  'a blocked tenant drain does not delay a new outbox event or scheduling notice for another assignment',
  { timeout: 30000 },
  async () => {
    const db = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
    let blocker: PoolClient | undefined;
    let stop: (() => Promise<void>) | undefined;
    try {
      const [busy, quiet] = await Promise.all([tenant(db), tenant(db)]);
      const number = randomUUID(),
        thread = randomUUID(),
        sms = randomUUID();
      await db.query(
        `INSERT INTO phone_numbers(tenant_id,id,e164,provider,provider_number_id,country,registration_state,inbound_target,provisioned_for)
      VALUES($1,$2,$3,'simulator',$2::uuid::text,'US','released','disabled','human')`,
        [busy, number, '+1202555' + randomInt(1000, 9999)]
      );
      await db.query(
        "INSERT INTO communication_threads(tenant_id,id,local_number_id,remote_address) VALUES($1,$2,$3,'+12025550123')",
        [busy, thread, number]
      );
      await db.query(
        `INSERT INTO communication_messages(tenant_id,id,thread_id,source,channel,direction,body_ciphertext,command_key)
      VALUES($1,$2,$3,'manual','sms','outbound','x',$2::uuid::text)`,
        [busy, sms, thread]
      );
      await db.query(
        `INSERT INTO comms_sms_queue(tenant_id,message_id,local_number,remote_address,state,submitted_at,send_started_at)
      VALUES($1,$2,$3,'+12025550123','submitting',now()-interval '3 minutes',now()-interval '3 minutes')`,
        [busy, sms, number]
      );
      blocker = await db.connect();
      await blocker.query('BEGIN');
      await blocker.query('SELECT FROM comms_sms_queue WHERE tenant_id=$1 AND message_id=$2 FOR UPDATE', [
        busy,
        sms,
      ]);
      const pid = (await blocker.query('SELECT pg_backend_pid() AS id')).rows[0].id;

      // Prove the quiet tenant completed an initial pass before we add new work.
      const prime = await db.query(
        `INSERT INTO service_notice_events(tenant_id,kind,target_id,record_version)
      VALUES($1,'rules',gen_random_uuid(),1) RETURNING id`,
        [quiet]
      );
      const child = spawn(process.execPath, ['services/worker/src/main.ts'], {
        env: {
          ...process.env,
          FSM_WORKER_TENANTS: [busy, quiet].join(','),
          FSM_API_ORIGIN: 'http://127.0.0.1:1',
        },
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      stop = async () => {
        child.kill('SIGTERM');
        await exited;
      };
      const noticeDone = async (id: string) => {
        const r = await db.query(
          'SELECT processed_at IS NOT NULL AS done FROM service_notice_events WHERE tenant_id=$1 AND id=$2',
          [quiet, id]
        );
        return r.rows[0].done;
      };
      await waitFor(() => noticeDone(prime.rows[0].id), 12000, 'quiet assignment did not initialize');
      await waitFor(
        () => blockedBy(db, pid, '%UPDATE comms_sms_queue SET state=%uncertain%'),
        5000,
        'busy assignment never reached its lock'
      );
      const event = await emitDeactivation(db, quiet);
      const later = (
        await db.query(
          `INSERT INTO service_notice_events(tenant_id,kind,target_id,record_version)
      VALUES($1,'rules',gen_random_uuid(),2) RETURNING id`,
          [quiet]
        )
      ).rows[0].id;
      await waitFor(
        async () => {
          const receipts = await db.query(
            'SELECT FROM consumer_receipts WHERE tenant_id=$1 AND event_id=$2',
            [quiet, event]
          );
          return receipts.rowCount === 1 && (await noticeDone(later));
        },
        6500,
        'quiet work was held behind the other tenant'
      );
      assert(await blockedBy(db, pid, '%UPDATE comms_sms_queue SET state=%uncertain%'));
      await unlock(blocker);
      blocker = undefined;
      await waitFor(
        async () =>
          (
            await db.query('SELECT state FROM comms_sms_queue WHERE tenant_id=$1 AND message_id=$2', [
              busy,
              sms,
            ])
          ).rows[0].state === 'uncertain',
        5000,
        'busy assignment never resumed'
      );
    } finally {
      if (blocker) await unlock(blocker);
      if (stop) await stop();
      await db.end();
    }
  }
);

test(
  'a healthy slow SQL consumer renews its lock across repeated stall checks and applies one effect',
  { timeout: 60000 },
  async () => {
    const db = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
    const workers = new Pool({ connectionString: process.env.FSM_WORKER_DATABASE_URL });
    const connections = openQueueConnections(process.env.FSM_REDIS_URL!);
    const t = await tenant(db);
    const runtime = new OutboxWorker(workers, new Set([t]));
    const queue = connectRelay(connections.relay, t);
    const consumers = [
      connectConsumer(connections.consumer, t, runtime),
      connectConsumer(connections.consumer, t, runtime),
    ];
    const runs: Promise<void>[] = [];
    let blocker: PoolClient | undefined;
    let started = 0,
      stalled = 0;
    try {
      const person = randomUUID(),
        member = randomUUID(),
        connection = randomUUID(),
        work = randomUUID();
      await db.query(
        "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Core',1,'paid','annual_prepaid',tstzrange(now()-interval '1 day',null,'[)'),3600)",
        [t]
      );
      await db.query('INSERT INTO identities(id,email) VALUES($1,$2)', [person, person + '@example.invalid']);
      await db.query(
        "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at) VALUES($1,$2,$3,'Former technician','field_crew','active',now())",
        [t, member, person]
      );
      await db.query(
        "INSERT INTO connector_connections(tenant_id,id,provider_key,member_id,external_account,mode,authorization_scopes,status) VALUES($1,$2,'xero',$3,'local','simulator','{}','connected')",
        [t, connection, member]
      );
      await db.query(
        "UPDATE members SET state='deactivated',deactivated_at=now() WHERE tenant_id=$1 AND id=$2",
        [t, member]
      );
      await db.query(
        "INSERT INTO connector_jobs(tenant_id,id,connection_id,operation,idempotency_key,payload_ref,status,run_at) VALUES($1,$2,$3,'sync_invoice',$2::uuid::text,'fixture','ready',now()+interval '1 day')",
        [t, work, connection]
      );
      const event = await emitDeactivation(db, t, member, person);
      blocker = await db.connect();
      await blocker.query('BEGIN');
      await blocker.query('SELECT FROM connector_jobs WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [t, work]);
      const pid = (await blocker.query('SELECT pg_backend_pid() AS id')).rows[0].id;
      for (const consumer of consumers) {
        consumer.on('active', () => {
          started++;
        });
        consumer.on('stalled', () => {
          stalled++;
        });
        runs.push(consumer.run());
      }
      const pointer = { tenantId: t, eventId: event };
      await enqueue(queue, pointer);
      await waitFor(
        () => blockedBy(db, pid, '%UPDATE connector_jobs j%'),
        6500,
        'consumer did not acquire its database transaction'
      );
      const lockKey = queue.toKey(jobId(pointer) + ':lock');
      const token = await connections.consumer.get(lockKey);
      assert.ok(token);
      // The original lease must have expired by this point unless the healthy
      // worker renewed it. The competing worker is simultaneously checking stalls.
      await delay(consumers[0]!.opts.lockDuration! + 1200);
      assert.equal(await connections.consumer.get(lockKey), token);
      assert.equal(started, 1);
      assert.equal(stalled, 0);
      assert.equal(
        (await db.query('SELECT FROM consumer_receipts WHERE tenant_id=$1 AND event_id=$2', [t, event]))
          .rowCount,
        0
      );
      await unlock(blocker);
      blocker = undefined;
      await waitFor(
        async () => {
          const result = await db.query(
            `SELECT FROM consumer_receipts r JOIN connector_jobs j ON j.tenant_id=r.tenant_id
        WHERE r.tenant_id=$1 AND r.event_id=$2 AND j.id=$3 AND j.status='dead' AND j.last_error_class='grant_revoked'`,
            [t, event, work]
          );
          return result.rowCount === 1;
        },
        6500,
        'the healthy consumer did not apply its delayed effect'
      );
      assert.equal(started, 1);
      assert.equal(stalled, 0);
    } finally {
      if (blocker) await unlock(blocker);
      await Promise.all(consumers.map((c) => c.close()));
      await Promise.all(runs);
      await queue.close();
      connections.close();
      await Promise.all([workers.end(), db.end()]);
    }
  }
);
