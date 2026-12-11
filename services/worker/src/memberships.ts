import { partnerCredentialContext } from '../../../packages/domains/src/partner-credential-context.ts';
import { hubLink, sendCustomerNotice } from '../../../packages/domains/src/customer-plan-notices.ts';
import type { Pool, PoolClient } from 'pg';
import { recurringTransaction as tx } from '../../../packages/domains/src/recurring-transaction.ts';
import {
  billMembershipCycle,
  collectMembershipCycle,
  generateDueMembershipBenefitReminders,
} from '../../../packages/domains/src/memberships.ts';
const messages: Record<string, string> = {
  'membership.enrolled': 'Membership enrollment confirmed',
  'membership.renewed': 'Your membership has renewed',
  'membership.payment_failed': 'Update your membership payment method',
};

async function deliverItem(
  db: PoolClient,
  attempts: number,
  deliver: () => ReturnType<typeof sendCustomerNotice>,
  finish: (status: 'sent' | 'skipped' | 'failed' | 'pending', deferredUntil?: Date) => Promise<unknown>,
) {
  await db.query('SAVEPOINT membership_notice');
  try {
    if (attempts >= 5) {
      await finish('failed');
      return;
    }
    const result = await deliver();
    if ('deferredUntil' in result && result.deferredUntil) await finish('pending', result.deferredUntil);
    else if (result.delivered) await finish('sent');
    else if (result.reason === 'retryable' && attempts + 1 < 5) await finish('pending');
    else await finish(result.reason === 'no_eligible_contact' ? 'skipped' : 'failed');
  } catch {
    await db.query('ROLLBACK TO membership_notice');
    await finish('failed');
  } finally {
    await db.query('RELEASE membership_notice');
  }
}

export async function processMemberships(pool: Pool, t: string) {
  await tx(pool, t, async (db) => {
    await db.query(
      `UPDATE service_memberships m SET state='expired',updated_at=now() FROM tenants n
      WHERE n.id=m.tenant_id AND n.id=$1 AND m.state='active' AND NOT m.auto_renew
      AND m.renews_on<=(now() AT TIME ZONE n.timezone)::date`,
      [t],
    );
    await generateDueMembershipBenefitReminders(db, t);
    const due = (
      await db.query(
        `SELECT e.membership_id,e.renewal_date::text AS day FROM membership_renewal_events e
      JOIN service_memberships m ON(m.tenant_id,m.id)=(e.tenant_id,e.membership_id) AND m.state='active'
      WHERE e.tenant_id=$1 AND e.billable AND NOT EXISTS(SELECT FROM membership_billing_cycles b WHERE b.tenant_id=$1 AND b.membership_id=m.id AND b.cycle_date=e.renewal_date)
      ORDER BY e.renewal_date,e.membership_id LIMIT 32`,
        [t],
      )
    ).rows;
    for (const event of due) {
      await db.query('SAVEPOINT issue_cycle');
      try {
        await billMembershipCycle(db, t, event.membership_id, event.day);
      } catch (error) {
        await db.query('ROLLBACK TO issue_cycle');
        const reason = error instanceof Error ? error.message : 'Billing error';
        if (/period.*closed|closed.*period/i.test(reason)) {
          await db.query(`INSERT INTO membership_billing_cycles(tenant_id,membership_id,cycle_date,amount_minor,status,failure_reason)
            SELECT $1,m.id,$3,o.fee_minor,'needs_review',$4 FROM service_memberships m JOIN membership_offers o
            ON (o.tenant_id,o.id)=(m.tenant_id,m.offer_id) WHERE m.tenant_id=$1 AND m.id=$2 ON CONFLICT DO NOTHING`,
            [t,event.membership_id,event.day,reason.slice(0,240)]);
        } else console.warn('Membership invoice issuance failed',event.membership_id);
      }
      await db.query('RELEASE issue_cycle');
    }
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
    try {
      await partnerCredentialContext.run(pool,()=>collectMembershipCycle(db, t, cycle.id));
    } catch (error) {
      await db.query('ROLLBACK');
      await db.query('BEGIN');
      await db.query("SELECT set_config('fsm.tenant_id',$1,true)",[t]);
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
  });
  for (let n=0;n<32;n++) {
    const worked = await tx(pool, t, async (db) => {
      const e = (
        await db.query(
          `SELECT q.attempts,q.event_id,q.topic,m.id,m.client_id,o.name
        FROM membership_notice_queue q JOIN service_memberships m ON (m.tenant_id,m.id)=(q.tenant_id,q.membership_id)
        JOIN membership_offers o ON (o.tenant_id,o.id)=(m.tenant_id,m.offer_id)
        WHERE q.tenant_id=$1 AND q.status='pending' AND q.next_at<=now() ORDER BY q.event_id LIMIT 1 FOR UPDATE OF q SKIP LOCKED`,
          [t],
        )
      ).rows[0];
      if (!e) return false;
      const subject = messages[e.topic];
      await deliverItem(
        db, e.attempts,
        () =>
          sendCustomerNotice(
            db,
            t,
            e.client_id,
            e.event_id,
            subject,
            subject + ' — ' + e.name + '. ' + hubLink(t, 'memberships'),
            e.topic === 'membership.payment_failed' ? 'invoice_followup' : 'general',
          ),
        (status, due) =>
          db.query('UPDATE membership_notice_queue SET status=$3,attempts=attempts+($4::timestamptz IS NULL)::int,next_at=coalesce($4,now()+make_interval(secs=>30*power(2,least(attempts,7))::int)) WHERE tenant_id=$1 AND event_id=$2', [
            t,
            e.event_id,
            status, due,
          ]),
      );
      return true;
    });
    if (!worked) break;
  }
  for (let n=0;n<32;n++) {
    const worked = await tx(pool, t, async (db) => {
      const r = (
        await db.query(
          `SELECT r.attempts,r.id,m.client_id,o.name,k.name service,
        m.state='active' AND r.period_start=coalesce(fsm.benefit_period_start(m.starts_on,o.benefit_period,
          (now() AT TIME ZONE n.timezone)::date),(SELECT max(renewal_date) FROM membership_renewal_events e
          WHERE e.tenant_id=m.tenant_id AND e.membership_id=m.id AND e.next_renewal_date=m.renews_on),m.starts_on) current
        FROM membership_benefit_reminders r JOIN service_memberships m ON(m.tenant_id,m.id)=(r.tenant_id,r.membership_id)
        JOIN tenants n ON n.id=m.tenant_id JOIN membership_offers o ON(o.tenant_id,o.id)=(m.tenant_id,m.offer_id)
        JOIN membership_benefits b ON(b.tenant_id,b.id)=(r.tenant_id,r.benefit_id)
        JOIN services s ON(s.tenant_id,s.id)=(b.tenant_id,b.service_id)
        JOIN catalog_items k ON(k.tenant_id,k.id)=(s.tenant_id,s.catalog_item_id)
        WHERE r.tenant_id=$1 AND r.status='pending' AND r.next_at<=now() AND m.state NOT IN ('paused','past_due') AND r.due_on<=(now() AT TIME ZONE n.timezone)::date
        ORDER BY r.due_on,r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED`,
          [t],
        )
      ).rows[0];
      if (!r) return false;
      await deliverItem(
        db, r.attempts,
        async () =>
          r.current
            ? sendCustomerNotice(
                db,
                t,
                r.client_id,
                r.id,
                'Your included service is due',
                r.name +
                  ' includes ' +
                  r.service +
                  '. Visit your Client Hub to book. ' +
                  hubLink(t, 'memberships'),
                'reminder',
              )
            : { delivered: false, reason: 'no_eligible_contact' },
        (status, due) =>
          db.query(
            `UPDATE membership_benefit_reminders SET status=$3,attempts=attempts+($4::timestamptz IS NULL)::int,next_at=coalesce($4,now()+make_interval(secs=>30*power(2,least(attempts,7))::int)),sent_at=CASE WHEN $3='sent' THEN now() END
        WHERE tenant_id=$1 AND id=$2`,
            [t, r.id, status, due],
          ),
      );
      return true;
    });
    if (!worked) break;
  }
}
