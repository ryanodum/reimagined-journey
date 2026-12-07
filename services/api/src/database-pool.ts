import { globalStorageLimit } from '../../../packages/connectors/src/object-storage.ts';
import { Pool } from 'pg';

export function apiDatabasePool(
  name: 'application' | 'identity' | 'public',
  connectionString: string,
  max: number
) {
  const pool = new Pool({
    connectionString,
    options: globalStorageLimit() !== undefined ? '-c fsm.max_total_storage_bytes=' + globalStorageLimit() : undefined,
    max,
    connectionTimeoutMillis: 5000,
    lock_timeout: 4000,
    idle_in_transaction_session_timeout: 15000
  });
  // PostgreSQL can retire a checked-out idle transaction between queries. Its next query rejects.
  pool.on('connect', (client) => client.on('error', () => {}));
  // pg removes a dropped idle connection and opens a replacement on the next checkout.
  pool.on('error', () => console.warn(`Idle ${name} database connection closed.`));
  return pool;
}
