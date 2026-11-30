import type { Pool } from 'pg';
import { vehicleTransaction } from '../../api/src/vehicle.ts';
import {
  memberPolicyColumns,
  policyFromMemberRow,
  type LiveRow,
} from '../../../packages/domains/src/member-policy.ts';
import { submitReservedPayout } from '../../../packages/domains/src/payment-payouts.ts';
import { AccountingError } from '../../../packages/domains/src/accounting-access.ts';

export async function drainInstantPayouts(pool: Pool, tenant: string) {
  return vehicleTransaction(pool, tenant, async (db) => {
    // Serialize with API acceptance, callbacks and online retries before acquiring the order.
    await db.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [tenant]);
    const o = (
      await db.query<{ id: string; member_id: string }>(
        `SELECT id,member_id FROM instant_payout_orders WHERE tenant_id=$1 AND state='queued' AND retry_at<=now() ORDER BY retry_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [tenant]
      )
    ).rows[0];
    if (!o) return false;
    const live = (
      await db.query<LiveRow>(
        `SELECT now() AS "asOf",now()+interval '1 minute' AS "expiresAt",${memberPolicyColumns} FROM members m JOIN tenants t ON t.id=m.tenant_id WHERE t.id=$1 AND m.id=$2 AND m.state='active'`,
        [tenant, o.member_id]
      )
    ).rows[0];
    if (!live) {
      await db.query("UPDATE instant_payout_orders SET state='needs_review' WHERE tenant_id=$1 AND id=$2", [
        tenant,
        o.id,
      ]);
      return true;
    }
    const policy = policyFromMemberRow(live, tenant, o.member_id, 'authenticated_service', true);
    await db.query('SAVEPOINT payout_submit');
    try {
      await submitReservedPayout(db, policy, o.id);
    } catch (e) {
      await db.query('ROLLBACK TO SAVEPOINT payout_submit');
      if (e instanceof AccountingError && (e.code === 'FORBIDDEN' || e.code === 'NOT_FOUND'))
        await db.query("UPDATE instant_payout_orders SET state='needs_review' WHERE tenant_id=$1 AND id=$2", [
          tenant,
          o.id,
        ]);
      else
        await db.query(
          "UPDATE instant_payout_orders SET tries=tries+1,retry_at=now()+least(900,10*power(2,least(tries,7))) *interval '1 second' WHERE tenant_id=$1 AND id=$2",
          [tenant, o.id]
        );
    }
    return true;
  });
}
