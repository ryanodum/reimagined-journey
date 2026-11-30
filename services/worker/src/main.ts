import { drainInvoiceCallback } from './invoice-callbacks.ts';
import { drainVehicleArrivals } from './vehicle-sms.ts';
import { drainMediaIndex } from './media-index.ts';
import { drainAccounting, drainBookCallback } from '../../../packages/domains/src/accounting-sync.ts';
import { drainSimulatedSettlement } from '../../../packages/domains/src/processor-settlement.ts';
import { drainRecurringBilling } from '../../../packages/domains/src/recurring-billing-worker.ts';
import { drainJobRecurrence } from '../../../packages/domains/src/jobs-worker.ts';
import { flushWorkforceWorker } from '../../../packages/domains/src/workforce-worker.ts';
import { drainTerminalCallback } from './terminal-callbacks.ts';
import { drainFieldShare } from './field-share.ts';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { drainQuoteDelivery, drainQuoteReceipt, drainSimQuoteCallback } from './quote-delivery.ts';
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
const pool = new pg.Pool({
  connectionString: required('FSM_WORKER_DATABASE_URL'),
  max: 12,
  connectionTimeoutMillis: 5000
});
const runtime = new OutboxWorker(pool, tenants);
const stop = new AbortController();
process.once('SIGTERM', () => stop.abort());
process.once('SIGINT', () => stop.abort());
const assignments = [...tenants].map((tenantId) => {
  const queue = connectRelay(redisUrl, tenantId);
  const worker = connectConsumer(redisUrl, tenantId, runtime);
  // Error messages from transports can contain endpoint or connection details.
  queue.on('error', () => console.error('Outbox Redis connection unavailable', tenantId));
  worker.on('error', () => console.error('Consumer connection unavailable', tenantId));
  worker.on('failed', (job) => console.error('Event consumption failed', tenantId, job?.id));
  return { tenantId, queue, worker };
});

pool.on('error', () => console.error('Idle worker database connection lost'));
const processing = assignments.map(({ worker }) =>
  worker.run().catch(() => {
    process.exitCode = 1;
    stop.abort();
  })
);
try {
  while (!stop.signal.aborted) {
    await Promise.all(
      assignments.map(async ({ tenantId, queue }) => {
        try {
          await runtime.relay(tenantId, (pointer) => enqueue(queue, pointer));
        } catch {
          console.error('Tenant outbox reconciliation failed', tenantId);
        }
        try {
          await drainQuoteReceipt(pool, tenantId);
          await drainQuoteDelivery(pool, tenantId);
          await drainSimQuoteCallback(pool, tenantId);
        } catch {
          console.error('Quote delivery reconciliation failed', tenantId);
        }
        try {
          await drainTerminalCallback(pool, tenantId);
        } catch {
          console.error('Local terminal delivery failed', tenantId);
        }
        try {
          await drainInvoiceCallback(pool, tenantId);
        } catch {
          console.error('Invoice callback delivery failed', tenantId);
        }
        try {
          await drainVehicleArrivals(pool, tenantId);
        } catch {
          console.error('Arrival notice delivery failed', tenantId);
        }
        try {
          await drainMediaIndex(pool, tenantId);
        } catch {
          console.error('Media index update failed', tenantId);
        }
        try {
          await drainAccounting(pool, tenantId);
          await drainBookCallback(
            pool,
            tenantId,
            process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:' + (process.env.FSM_PORT ?? 4000)
          );
        } catch {
          console.error('Accounting reconciliation failed', tenantId);
        }
        try {
          await drainSimulatedSettlement(
            pool,
            tenantId,
            process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:' + (process.env.FSM_PORT ?? 4000)
          );
        } catch {
          console.error('Processor settlement delivery failed', tenantId);
        }
        try {
          await drainRecurringBilling(pool, tenantId);
        } catch {
          console.error('Recurring invoice reconciliation failed', tenantId);
        }
        try {
          await drainJobRecurrence(pool, tenantId);
        } catch {
          console.error('Recurring visit generation failed', tenantId);
        }
        try {
          await flushWorkforceWorker(pool, tenantId);
        } catch {
          console.error('Workforce reconciliation failed', tenantId);
        }
        try {
          await drainFieldShare(pool, tenantId);
        } catch {
          console.error('Field document delivery failed', tenantId);
        }
        try {
          await drainWalletDetachment(pool, tenantId);
        } catch {
          console.error('Wallet detachment reconciliation failed', tenantId);
        }
      })
    );
    await delay(500, undefined, { signal: stop.signal }).catch(() => {});
  }
} finally {
  await Promise.all(assignments.map(({ worker }) => worker.close()));
  await Promise.all(processing);
  await Promise.all(assignments.map(({ queue }) => queue.close()));
  await pool.end();
}
