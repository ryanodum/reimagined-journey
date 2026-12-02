import { AsyncLocalStorage } from 'node:async_hooks';
import { Client, type Pool } from 'pg';

// Keep rotating refresh tokens on the same database and role as the calling
// transaction. A separate session makes a provider-issued rotation durable
// before the operation that needed it can fail or roll back.
export const partnerCredentialContext = new AsyncLocalStorage<Pool>();

export async function withCredentialTransaction<T>(tenant: string, role: string, work: (db: Client) => Promise<T>) {
  const pool = partnerCredentialContext.getStore();
  if (!pool) throw new Error('Missing database context for partner credential renewal.');
  // Using a separate connection avoids checkout starvation when every
  // application-pool client is already processing a business command.
  const db = new Client({
    ...pool.options,
    password: pool.options.password,
    connectionTimeoutMillis: pool.options.connectionTimeoutMillis || 5000,
  });
  db.on('error', () => console.error('Partner credential database connection lost.'));
  await db.connect();
  try {
    await db.query('BEGIN');
    // Some deployments also set a narrower role in a pool checkout hook.
    // Apply the role verified on the actual business transaction.
    await db.query("SELECT set_config('role',$1,true)", [role]);
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
    const result = await work(db);
    await db.query('COMMIT');
    return result;
  } finally {
    // Closing an uncommitted session also releases its row lock.
    await db.end();
  }
}
