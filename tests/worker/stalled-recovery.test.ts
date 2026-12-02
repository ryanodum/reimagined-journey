import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Pool } from 'pg';
import { jobId, OutboxWorker, topic } from '../../services/worker/src/delivery.ts';
import {
  connectConsumer,
  connectRelay,
  enqueue,
  openQueueConnections,
} from '../../services/worker/src/queue.ts';

test(
  'replacement consumer recovers an orphan after natural lock expiry without an extra 30-second scan',
  { timeout: 65000 },
  async () => {
    const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
    const workers = new Pool({ connectionString: process.env.FSM_WORKER_DATABASE_URL });
    const connections = openQueueConnections(process.env.FSM_REDIS_URL!);
    const t = randomUUID(),
      member = randomUUID(),
      identity = randomUUID(),
      event = randomUUID();
    const runtime = new OutboxWorker(workers, new Set([t]));
    const queue = connectRelay(connections.relay, t);
    const abandoned = connectConsumer(connections.consumer, t, runtime);
    const replacement = connectConsumer(connections.consumer, t, runtime);
    let check: Promise<void> | undefined, run: Promise<void> | undefined;
    try {
      await fixture.query(
        "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Service team','US','USD')",
        [t]
      );
      await fixture.query(
        `INSERT INTO outbox_events(tenant_id,id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id)
      VALUES($1,$2,$3,'member',$4,1,$5,$6)`,
        [t, event, topic, member, { memberId: member, identityId: identity }, randomUUID()]
      );
      const pointer = { tenantId: t, eventId: event };
      // Let the original checker examine an empty active list. It leaves its
      // distributed check marker behind, just as a running worker would.
      check = abandoned.startStalledCheckTimer();
      const marker = queue.toKey('stalled-check'),
        markerDeadline = Date.now() + 5000;
      while (!(await connections.consumer.exists(marker))) {
        assert(Date.now() < markerDeadline, 'initial stalled-job check did not run');
        await delay(25);
      }
      await enqueue(queue, pointer);
      const active = await abandoned.getNextJob(randomUUID(), { block: false });
      assert.equal(active?.id, jobId(pointer));
      // Stop fetching without acknowledging the event. Redis keeps the entire
      // original lock TTL. No test code edits a lease, job, or stalled-set key.
      await abandoned.close();
      await check;
      const ttl = await connections.consumer.pttl(queue.toKey(jobId(pointer) + ':lock'));
      assert(ttl > 25000 && ttl <= 30000, 'orphan must still have the full live-worker protection');
      const restored = new Set<string>();
      replacement.on('stalled', (id) => restored.add(id));
      const completed = once(replacement, 'completed', { signal: AbortSignal.timeout(48000) });
      run = replacement.run();
      const [finished] = await completed;
      assert.equal(finished.id, jobId(pointer));
      assert.equal(finished.stalledCounter, 1);
      assert.ok(finished.finishedOn >= finished.timestamp + ttl);
      assert.deepEqual([...restored], [jobId(pointer)]);
      assert.equal(
        (await fixture.query('SELECT FROM consumer_receipts WHERE tenant_id=$1 AND event_id=$2', [t, event]))
          .rowCount,
        1
      );
      assert.equal((await runtime.status(t)).outstanding, 0);
    } finally {
      await Promise.all([abandoned.close(), replacement.close()]);
      await Promise.all([check, run]);
      await queue.close();
      connections.close();
      await Promise.all([fixture.end(), workers.end()]);
    }
  }
);
