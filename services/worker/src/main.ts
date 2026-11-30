import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import {drainQuoteDelivery,drainQuoteReceipt,drainSimQuoteCallback} from './quote-delivery.ts';
import { drainWalletDetachment } from '../../../packages/domains/src/wallet.ts';
import { OutboxWorker, readTenants } from './delivery.ts';
import { connectConsumer, connectRelay, enqueue } from './queue.ts';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}
const tenants = readTenants(required('FSM_WORKER_TENANTS'));
const redisUrl = required('FSM_REDIS_URL');
const pool = new pg.Pool({connectionString:required('FSM_WORKER_DATABASE_URL'), max:12, connectionTimeoutMillis:5000});
const runtime = new OutboxWorker(pool,tenants);
const stop = new AbortController();
process.once('SIGTERM',() => stop.abort());
process.once('SIGINT',() => stop.abort());
const assignments = [...tenants].map(tenantId => {
  const queue = connectRelay(redisUrl,tenantId);
  const worker = connectConsumer(redisUrl,tenantId,runtime);
  // Error messages from transports can contain endpoint or connection details.
  queue.on('error',() => console.error('Outbox Redis connection unavailable',tenantId));
  worker.on('error',() => console.error('Consumer connection unavailable',tenantId));
  worker.on('failed',job => console.error('Event consumption failed',tenantId,job?.id));
  return {tenantId, queue, worker};
});

pool.on('error',() => console.error('Idle worker database connection lost'));
const processing = assignments.map(({worker}) => worker.run().catch(() => {
  process.exitCode = 1;
  stop.abort();
}));
try {
  while (!stop.signal.aborted) {
    await Promise.all(assignments.map(async ({tenantId,queue}) => {
      try { await runtime.relay(tenantId,pointer => enqueue(queue,pointer)); }
      catch { console.error('Tenant outbox reconciliation failed',tenantId); }
      try { await drainQuoteReceipt(pool,tenantId); await drainQuoteDelivery(pool,tenantId); await drainSimQuoteCallback(pool,tenantId); }
      catch { console.error('Quote delivery reconciliation failed',tenantId); }
      try { await drainWalletDetachment(pool,tenantId); }
      catch { console.error('Wallet detachment reconciliation failed',tenantId); }
    }));
    await delay(500,undefined,{signal:stop.signal}).catch(() => {});
  }
} finally {
  await Promise.all(assignments.map(({worker}) => worker.close()));
  await Promise.all(processing);
  await Promise.all(assignments.map(({queue}) => queue.close()));
  await pool.end();
}
