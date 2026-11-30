import type { Pool, PoolClient } from 'pg';
export async function recurringTransaction<T>(pool: Pool, t: string, fn: (db: PoolClient) => Promise<T>) {
  const db = await pool.connect();
  let discard = false;
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
    const result = await fn(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {
      discard = true;
    });
    throw error;
  } finally {
    db.release(discard);
  }
}
