import type { Pool, PoolClient } from 'pg';
async function transaction<T>(pool: Pool, t: string, act: (db: PoolClient) => Promise<T>) {
  const db = await pool.connect();
  let discard = false;
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
    const r = await act(db);
    await db.query('COMMIT');
    return r;
  } catch (e) {
    try {
      await db.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw e;
  } finally {
    db.release(discard);
  }
}
export async function drainInvoiceCallback(
  pool: Pool,
  t: string,
  origin = process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:' + (process.env.FSM_PORT ?? 4000)
) {
  if (process.env.NODE_ENV === 'production') return false;
  const url = new URL(origin);
  if (!['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) || url.username || url.password)
    throw new Error('Use the local invoice callback receiver.');
  const delivery = await transaction(pool, t, async (db) => {
    const r = (
      await db.query<{
        attempt_id: string;
        invoice_id: string | null;
        quote_id: string | null;
        session_ref: string | null;
        intent_ref: string;
        outcome: string;
        deliveries: number;
      }>(
        `UPDATE invoice_sim_intents i SET deliveries=deliveries+1,lease_until=now()+interval '30 seconds',
   outcome=CASE WHEN outcome='awaiting' THEN 'expired' ELSE outcome END WHERE tenant_id=$1 AND attempt_id=(SELECT attempt_id FROM invoice_sim_intents WHERE tenant_id=$1 AND callback_at IS NULL
   AND (lease_until IS NULL OR lease_until<=now()) AND ((outcome='awaiting' AND expires_at<=now()) OR (outcome<>'awaiting' AND settles_at<=now()))
   ORDER BY coalesce(settles_at,expires_at),attempt_id FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING attempt_id,invoice_id,quote_id,session_ref,intent_ref,outcome,deliveries`,
        [t]
      )
    ).rows[0];
    if (!r) return null;
    const type =
      r.outcome === 'expired'
        ? 'checkout.session.expired'
        : r.outcome === 'decline'
          ? 'payment_intent.payment_failed'
          : r.outcome === 'requires_action'
            ? 'payment_intent.requires_action'
            : 'payment_intent.succeeded';
    const body = JSON.stringify({
      type,
      data: {
        object: {
          id: r.outcome === 'expired' ? r.session_ref : r.intent_ref,
          metadata: { fsm_tenant: t, ...(r.quote_id ? {fsm_quote:r.quote_id} : {fsm_invoice:r.invoice_id}), fsm_attempt: r.attempt_id }
        }
      }
    });
    const stamp = Math.floor(Date.now() / 1000),
      mac = (
        await db.query<{ mac: string }>('SELECT fsm.terminal_sim_mac($1) mac', [
          'invoice/' + stamp + '.' + body
        ])
      ).rows[0].mac;
    return { attempt: r.attempt_id, sequence: r.deliveries, body, signature: 't=' + stamp + ',v1=' + mac };
  });
  if (!delivery) return false;
  const res = await fetch(new URL('/v1/payments/callback/' + t, url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-fsm-payment-signature': delivery.signature },
    body: delivery.body,
    redirect: 'error',
    signal: AbortSignal.timeout(9000)
  });
  if (!res.ok) throw new Error('Invoice provider callback was not acknowledged.');
  await transaction(pool, t, (db) =>
    db.query(
      'UPDATE invoice_sim_intents SET callback_at=now(),lease_until=NULL WHERE tenant_id=$1 AND attempt_id=$2 AND deliveries=$3',
      [t, delivery.attempt, delivery.sequence]
    )
  );
  return true;
}
