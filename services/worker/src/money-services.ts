import { scheduleCapitalCollections } from './money-capital.ts';
import type { Pool } from 'pg';
import { signMoneyCallback } from '../../../packages/connectors/src/money-services.ts';
export async function drainMoneyServiceQueue(pool: Pool, tenant: string) {
  if (process.env.NODE_ENV === 'production' || !process.env.FSM_MONEY_SIM_SECRET) return false;
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
    const scheduled = await scheduleCapitalCollections(db, tenant);
    const row = (
      await db.query(
        `SELECT e.id,e.event,a.product FROM financial_service_sim_queue e JOIN financial_service_agreements a ON(a.tenant_id,a.id)=(e.tenant_id,e.agreement_id) WHERE e.tenant_id=$1 AND a.mode='simulator' AND e.delivered_at IS NULL AND e.due_at<=now() AND e.attempts<20 ORDER BY e.due_at,e.id LIMIT 1 FOR UPDATE OF e SKIP LOCKED`,
        [tenant]
      )
    ).rows[0];
    if (!row) {
      await db.query('COMMIT');
      return scheduled;
    }
    const stamp = Math.floor(Date.now() / 1000).toString(),
      body = JSON.stringify(row.event),
      destination = new URL(
        '/webhooks/money-services/' + encodeURIComponent(tenant) + '/' + encodeURIComponent(row.product),
        process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:4100'
      );
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(destination.hostname))
      throw Error('Local financial simulations require a loopback API origin.');
    let ok = false;
    try {
      const response = await fetch(destination, {
        method: 'POST',
        body,
        headers: {
          'content-type': 'application/json',
          'x-money-signature':
            't=' + stamp + ',v1=' + signMoneyCallback(process.env.FSM_MONEY_SIM_SECRET, stamp, body),
        },
        redirect: 'error',
        signal: AbortSignal.timeout(8500),
      });
      ok = response.ok;
    } catch {}
    await db.query(
      'UPDATE financial_service_sim_queue SET attempts=attempts+1,delivered_at=CASE WHEN $3 THEN now() ELSE NULL END,due_at=now()+make_interval(secs=>power(2,least(attempts+1,10))::int) WHERE tenant_id=$1 AND id=$2',
      [tenant, row.id, ok]
    );
    await db.query('COMMIT');
    return true;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
