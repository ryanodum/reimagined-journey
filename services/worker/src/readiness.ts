import type { Pool } from 'pg';

type Batch = 'messages' | 'engagement' | 'integrations' | 'finance';
const lastWarning = new Map<Batch, number>();

/** A false result only avoids empty claims. Each positive batch still executes
 * the ordinary tenant-scoped workers in their original order and transactions.
 * When a drain gains a new source of work, include it in fsm.worker_batch_ready:
 * recovery leases and work derived from existing business records also count. */
export async function batchReady(pool: Pool, tenantId: string, batch: Batch): Promise<boolean> {
  try {
    const { rows } = await pool.query<{ ready: boolean }>('SELECT fsm.worker_batch_ready($1,$2) AS ready', [
      tenantId,
      batch,
    ]);
    return rows[0]?.ready !== false;
  } catch {
    // Allow staggered migrations and preserve the original processing path on
    // probe failures. A failing preflight must never turn into a lost job.
    const now = Date.now();
    if (now - (lastWarning.get(batch) ?? 0) >= 60000) {
      console.error('Worker readiness check unavailable; running original batch', batch);
      lastWarning.set(batch, now);
    }
    return true;
  }
}
