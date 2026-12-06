import type { Pool } from 'pg';
import { recurringTransaction as tx } from '../../../packages/domains/src/recurring-transaction.ts';
import {
  billMembershipCycle,
  collectMembershipCycle,
  generateDueMembershipBenefitReminders,
} from '../../../packages/domains/src/memberships.ts';
export async function processMemberships(pool: Pool, t: string) {
  await tx(pool, t, async (db) => {
    await generateDueMembershipBenefitReminders(db, t);
    const due = (
      await db.query(
        `SELECT e.membership_id,e.renewal_date::text AS day FROM membership_renewal_events e
      JOIN service_memberships m ON(m.tenant_id,m.id)=(e.tenant_id,e.membership_id) AND m.state='active'
      WHERE e.tenant_id=$1 AND e.billable AND NOT EXISTS(SELECT FROM membership_billing_cycles b WHERE b.tenant_id=$1 AND b.membership_id=m.id AND b.cycle_date=e.renewal_date)
      ORDER BY e.renewal_date,e.membership_id LIMIT 1`,
        [t],
      )
    ).rows[0];
    if (due) await billMembershipCycle(db, t, due.membership_id, due.day);
  });
  await tx(pool, t, async (db) => {
    const cycle = (
      await db.query(
        `SELECT id FROM membership_billing_cycles WHERE tenant_id=$1 AND status='pending'
      AND attempt_id IS NOT NULL AND next_attempt_at<=now() ORDER BY next_attempt_at,id LIMIT 1`,
        [t],
      )
    ).rows[0];
    if (!cycle) return;
    await db.query('SAVEPOINT collect_cycle');
    try {
      await collectMembershipCycle(db, t, cycle.id);
    } catch (error) {
      await db.query('ROLLBACK TO collect_cycle');
      await db.query(
        `UPDATE membership_billing_cycles SET next_attempt_at=now()+interval '5 minutes',
        failure_reason='Awaiting processor reconciliation',updated_at=now() WHERE tenant_id=$1 AND id=$2 AND status='pending'`,
        [t, cycle.id],
      );
      console.warn(
        'Membership payment awaiting reconciliation',
        cycle.id,
        error instanceof Error ? error.name : 'unknown',
      );
    }
    await db.query('RELEASE collect_cycle');
  });
}
