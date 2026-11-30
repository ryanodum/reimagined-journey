import type { Pool, PoolClient } from 'pg';

async function inTenant<T>(pool: Pool, tenant: string, action: (db: PoolClient) => Promise<T>) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
    const data = await action(db);
    await db.query('COMMIT');
    return data;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
export async function drainTerminalCallback(
  pool: Pool,
  t: string,
  origin = process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:' + (process.env.FSM_PORT ?? 4000)
) {
  if (process.env.NODE_ENV === 'production') return;
  const url = new URL(origin);
  if (!['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) || url.username || url.password)
    throw new Error('The local terminal requires a loopback callback receiver.');
  const delivery = await inTenant(pool, t, async (db) => {
    const row = (
      await db.query<{
        attempt_id: string;
        provider_ref: string;
        outcome: string;
        callback_attempts: number;
      }>(
        `UPDATE terminal_sim_intents SET callback_attempts=callback_attempts+1,callback_lease_until=now()+interval '30 seconds'
  WHERE tenant_id=$1 AND attempt_id=(SELECT attempt_id FROM terminal_sim_intents WHERE tenant_id=$1 AND callback_at IS NULL AND settles_at<=now()
  AND (callback_lease_until IS NULL OR callback_lease_until<=now()) ORDER BY received_at FOR UPDATE SKIP LOCKED LIMIT 1)
  RETURNING attempt_id,provider_ref,outcome,callback_attempts`,
        [t]
      )
    ).rows[0];
    if (!row) return null;
    const body = JSON.stringify({
      type: row.outcome === 'decline' ? 'payment_intent.payment_failed' : 'payment_intent.succeeded',
      data: { object: { id: row.provider_ref, metadata: { fsm_tenant: t, fsm_attempt: row.attempt_id } } }
    });
    const stamp = Math.floor(Date.now() / 1000),
      h = (await db.query<{ mac: string }>('SELECT fsm.terminal_sim_mac($1) mac', [stamp + '.' + body]))
        .rows[0].mac;
    return { ...row, body, signature: 't=' + stamp + ',v1=' + h };
  });
  if (!delivery) return;
  const response = await fetch(new URL('/v1/field/terminal/callback/' + t, url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-fieldwork-terminal-signature': delivery.signature },
    body: delivery.body,
    redirect: 'error',
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) throw new Error('Local terminal acknowledgement failed.');
  await inTenant(pool, t, (db) =>
    db.query(
      'UPDATE terminal_sim_intents SET callback_at=now(),callback_lease_until=NULL WHERE tenant_id=$1 AND attempt_id=$2 AND callback_attempts=$3',
      [t, delivery.attempt_id, delivery.callback_attempts]
    )
  );
}
