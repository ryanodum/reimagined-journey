import type { PoolClient } from 'pg';
import { partnerCredentialContext } from './partner-credential-context.ts';

// The caller already owns a pool checkout. Commit its authorization transaction
// before provider I/O, then restore that transaction's scope for the outer caller.
export async function providerSession<T>(
  caller: PoolClient,
  tenant: string,
  lease: string,
  work: (db: PoolClient) => Promise<T>,
  pool = partnerCredentialContext.getStore(),
) {
  if (!pool) throw new Error('Provider operation needs a database pool.');
  const scopeSql =
    "SELECT current_setting('role') AS role, current_setting('fsm.tenant_id',true) AS tenant, current_setting('fsm.audit_session',true) AS audit";
  const setScope = (scope: { role: string; tenant: string | null; audit: string | null }, local: boolean) =>
    caller.query(
      "SELECT set_config('role',$1,$4),set_config('fsm.tenant_id',$2,$4),set_config('fsm.audit_session',$3,$4)",
      [scope.role, scope.tenant ?? '', scope.audit ?? '', local],
    );
  const scope = (await caller.query(scopeSql)).rows[0];
  if (scope.tenant !== tenant) throw new Error('Provider workspace changed.');
  await caller.query('COMMIT');
  const baseline = (await caller.query(scopeSql)).rows[0];
  let locked = false;
  let failed = false;
  try {
    await setScope(scope, false);
    await caller.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [lease]);
    locked = true;
    return await work(caller);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      if (caller.getTransactionStatus() !== 'I') await caller.query('ROLLBACK');
      if (locked) await caller.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [lease]);
      await caller.query('DISCARD TEMP');
      await setScope(baseline, false);
      await caller.query('BEGIN');
      await setScope(scope, true);
    } catch (error) {
      // A connection whose role, temp state, or lease could not be reset cannot be reused.
      await caller.end().catch(() => {});
      if (!failed) throw error;
    }
  }
}

export async function sessionTransaction<T>(db: PoolClient, work: () => Promise<T>, snapshot = false) {
  await db.query(snapshot ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
  try {
    // PDF rendering and object downloads may exceed the API pool's 15-second idle limit.
    if (snapshot) await db.query("SET LOCAL idle_in_transaction_session_timeout = '5min'");
    const result = await work();
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}
