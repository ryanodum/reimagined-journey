import { Pool } from 'pg';
import { OutboxWorker, readTenants, topic } from './delivery.ts';

const tenants = readTenants(process.env.FSM_WORKER_TENANTS ?? '');
const connectionString = process.env.FSM_WORKER_DATABASE_URL;
if (!connectionString) throw new Error('FSM_WORKER_DATABASE_URL is required');
const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5000 });
const worker = new OutboxWorker(pool, tenants);
try {
  for (const tenantId of tenants) {
    const status = await worker.status(tenantId);
    console.log(JSON.stringify({ tenantId, topic, ...status }));
  }
} catch {
  console.error('Unable to read assigned outbox status');
  process.exitCode = 1;
} finally {
  await pool.end();
}
