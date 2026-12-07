import type { Pool, PoolClient } from 'pg';

/** Commit the send marker before dispatch. Keep the checked-out provider connection across the boundary. */
export async function submitDelivery<T, R>(
  pool: Pool,
  tenant: string,
  prepare: (db: PoolClient) => Promise<T | null>,
  send: (db: PoolClient, item: T) => Promise<R>
) {
  const db = await pool.connect();
  let discard = false;
  try {
    await db.query('BEGIN');
    // The next transaction uses the same tenant. Reset the session before returning it to the pool.
    await db.query("SELECT set_config('fsm.tenant_id',$1,false)", [tenant]);
    const item = await prepare(db);
    if (item === null) {
      await db.query('COMMIT');
      return null;
    }
    await db.query('COMMIT; BEGIN');
    const result = await send(db, item);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {
      discard = true;
    });
    throw error;
  } finally {
    if (!discard)
      await db.query('RESET fsm.tenant_id').catch(() => {
        discard = true;
      });
    db.release(discard);
  }
}
