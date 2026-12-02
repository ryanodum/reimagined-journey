import { Pool } from 'pg';

export function apiDatabasePool(name: 'application' | 'identity', connectionString: string, max: number) {
  const pool = new Pool({ connectionString, max, connectionTimeoutMillis: 5000 });
  // pg removes a dropped idle connection and opens a replacement on the next checkout.
  pool.on('error', () => console.warn(`Idle ${name} database connection closed.`));
  return pool;
}
