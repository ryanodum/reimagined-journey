import type { Pool, PoolClient } from 'pg';
import { deliverProfitMail, runScheduledDigest } from './workforce-costs.ts';
import { drainPayrollWithCredentials } from './workforce-qbo.ts';

export async function flushWorkforceWorker(pool: Pool, tenantId: string) {
  async function inTenant(operation: (db: PoolClient, t: string) => Promise<boolean>) {
    const db = await pool.connect();
    let discard = false;
    try {
      await db.query('BEGIN');
      await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenantId]);
      const changed = await operation(db, tenantId);
      await db.query('COMMIT');
      return changed;
    } catch (error) {
      try {
        await db.query('ROLLBACK');
      } catch {
        discard = true;
      }
      throw error;
    } finally {
      db.release(discard);
    }
  }
  await inTenant(runScheduledDigest);
  await inTenant(deliverProfitMail);
  await drainPayrollWithCredentials(pool, tenantId);
}
