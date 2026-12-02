import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { Pool } from 'pg';
import { OutboxWorker, jobId, topic } from '../../services/worker/src/delivery.ts';
import {
  connectConsumer,
  connectRelay,
  enqueue,
  openQueueConnections,
} from '../../services/worker/src/queue.ts';

test(
  'two tenant queues share command sockets and continue independently after one consumer closes',
  { timeout: 30000 },
  async (t) => {
    const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
    const workers = new Pool({ connectionString: process.env.FSM_WORKER_DATABASE_URL });
    const tenantIds = [randomUUID(), randomUUID()];
    const runtime = new OutboxWorker(workers, new Set(tenantIds));
    const shared = openQueueConnections(process.env.FSM_REDIS_URL!);
    const assignments = tenantIds.map((tenantId) => ({
      tenantId,
      queue: connectRelay(shared.relay, tenantId),
      worker: connectConsumer(shared.consumer, tenantId, runtime),
    }));
    const running: Promise<void>[] = [];
    t.after(async () => {
      try {
        await Promise.all(assignments.map((a) => a.worker.close()));
        await Promise.all(running);
        await Promise.all(assignments.map((a) => a.queue.close()));
      } finally {
        shared.close();
        await Promise.all([fixture.end(), workers.end()]);
      }
    });
    assert.equal(shared.relay.options.maxRetriesPerRequest, 1);
    assert.equal(shared.consumer.options.maxRetriesPerRequest, null);
    for (const a of assignments) {
      await fixture.query(
        "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Service location','US','USD')",
        [a.tenantId]
      );
      running.push(a.worker.run());
    }
    const [first, second] = assignments;
    assert.ok(
      (await first.queue.client) === (await second.queue.client),
      'relays use one command connection'
    );
    assert.ok(
      (await first.worker.client) === (await second.worker.client),
      'consumers use one command connection'
    );
    assert.ok(
      (await first.queue.client) !== (await first.worker.client),
      'producer and consumer retain separate retry policies'
    );
    async function deliver(a: (typeof assignments)[number], eventId: string) {
      const member = randomUUID();
      await fixture.query(
        `INSERT INTO outbox_events
      (tenant_id,id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id)
      VALUES($1,$2,$3,'member',$4,1,$5,$6)`,
        [a.tenantId, eventId, topic, member, { memberId: member, identityId: randomUUID() }, randomUUID()]
      );
      const completed = once(a.worker, 'completed', { signal: AbortSignal.timeout(8000) });
      assert.equal(await runtime.relay(a.tenantId, (p) => enqueue(a.queue, p)), 1);
      assert.equal((await completed)[0].id, jobId({ tenantId: a.tenantId, eventId }));
    }
    const reusedId = randomUUID();
    // Distinct tenants can use the same aggregate-event UUID. The queue and
    // durable receipt both include the tenant in their keys.
    await Promise.all([deliver(first, reusedId), deliver(second, reusedId)]);
    await first.worker.close();
    await first.queue.close();
    await deliver(second, randomUUID());
    const results = await fixture.query<{ tenant_id: string; n: number }>(
      `SELECT tenant_id,count(*)::int n
    FROM consumer_receipts WHERE tenant_id=ANY($1::uuid[]) GROUP BY tenant_id`,
      [tenantIds]
    );
    const counts = new Map(results.rows.map((row) => [row.tenant_id, row.n]));
    assert.equal(counts.get(first.tenantId), 1);
    assert.equal(counts.get(second.tenantId), 2);
  }
);
