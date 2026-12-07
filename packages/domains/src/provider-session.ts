import { Pool, type PoolClient } from 'pg';
import { partnerCredentialContext } from './partner-credential-context.ts';

/** For top-level operations only. Finish the caller's authorization transaction before
 * opening an isolated session. Destroying this session releases the provider lease and
 * all session settings even if an HTTP request or database statement fails. */
export async function providerSession<T>(
  caller: PoolClient,
  tenant: string,
  lease: string,
  work: (db: PoolClient) => Promise<T>,
  pool = partnerCredentialContext.getStore(),
) {
  if (!pool) throw new Error('Provider operation needs a database pool.');
  const scope = (
    await caller.query(
      "SELECT current_user AS role,fsm.tenant_id() AS tenant,current_setting('fsm.audit_session',true) AS audit",
    )
  ).rows[0];
  if (scope.tenant !== tenant) throw new Error('Provider workspace changed.');
  await caller.query('COMMIT');
  // An independent connection also works when the caller occupies the last slot in its pool.
  const dedicated = new Pool({ ...pool.options, password: pool.options.password, max: 1 });
  try {
    const db = await dedicated.connect();
    db.on('error', () => console.error('Provider database connection lost.'));
    try {
      await db.query(
        "SELECT set_config('role',$1,false),set_config('fsm.tenant_id',$2,false),set_config('fsm.audit_session',$3,false)",
        [scope.role, tenant, scope.audit ?? ''],
      );
      await db.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [lease]);
      return await work(db);
    } finally {
      db.release(true);
    }
  } finally {
    await dedicated.end();
    await caller.query('BEGIN');
    await caller.query(
      "SELECT set_config('role',$1,true),set_config('fsm.tenant_id',$2,true),set_config('fsm.audit_session',$3,true)",
      [scope.role, tenant, scope.audit ?? ''],
    );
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
