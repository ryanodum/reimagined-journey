import type { PoolClient } from 'pg';
import { enqueueMoneyEvent, type Agreement } from '../../../packages/connectors/src/money-services.ts';
/** A simulated lender withholds against real collected card sales or its accepted biweekly schedule. */
export async function scheduleCapitalCollections(db: PoolClient, t: string) {
  const a = (
    await db.query<Agreement>(
      `SELECT id,tenant_id AS tenant,product,mode,external_account AS external,partner,credential_ref AS credential
 FROM financial_service_agreements WHERE tenant_id=$1 AND product='capital' AND mode='simulator' AND effective_at<=now() AND (expires_at IS NULL OR expires_at>now())`,
      [t]
    )
  ).rows[0];
  if (!a) return false;
  const offers = (
    await db.query(
      `SELECT o.*,(o.principal_minor+o.fee_minor-coalesce((SELECT sum(r.principal_minor+r.fee_minor) FROM funding_repayments r WHERE r.tenant_id=o.tenant_id AND r.offer_id=o.id),0)-
 coalesce((SELECT sum((q.event->>'amountMinor')::bigint) FROM financial_service_sim_queue q WHERE q.tenant_id=o.tenant_id AND q.agreement_id=$2 AND q.event->>'type'='repayment' AND q.event->>'entityRef'=o.provider_ref AND q.delivered_at IS NULL),0))::text AS available
 FROM funding_offers o WHERE o.tenant_id=$1 AND o.provider='capital' AND o.status='funded' AND o.accepted_at IS NOT NULL ORDER BY o.id`,
      [t, a.id]
    )
  ).rows;
  let worked = false;
  for (const offer of offers) {
    let available = BigInt(offer.available);
    if (available <= 0n) continue;
    const sources =
      offer.repayment_mode === 'sales_linked'
        ? (
            await db.query(
              `SELECT 'sale/'||p.id ref,to_char(p.received_at AT TIME ZONE tz.timezone,'YYYY-MM-DD') day_key,
  round(p.principal_minor*$3::numeric/10000)::bigint::text amount FROM payments p JOIN tenants tz ON tz.id=p.tenant_id JOIN payment_attempts attempt ON(attempt.tenant_id,attempt.id)=(p.tenant_id,p.attempt_id)
  WHERE p.tenant_id=$1 AND p.currency='USD' AND p.received_at>=$4 AND attempt.state='succeeded' AND NOT EXISTS(SELECT FROM capital_collection_cycles c WHERE c.tenant_id=p.tenant_id AND c.offer_id=$2 AND c.source_ref='sale/'||p.id)
  ORDER BY p.received_at,p.id LIMIT 50`,
              [t, offer.id, offer.sales_basis_points, offer.accepted_at]
            )
          ).rows
        : offer.repayment_mode === 'biweekly'
          ? (
              await db.query(
                `SELECT 'cycle/'||to_char(g.day_key,'YYYY-MM-DD') ref,to_char(g.day_key,'YYYY-MM-DD') day_key,$3::text amount
  FROM tenants t CROSS JOIN LATERAL generate_series(date_trunc('day',$4::timestamptz AT TIME ZONE t.timezone)+interval '14 days',date_trunc('day',now() AT TIME ZONE t.timezone),interval '14 days') g(day_key)
  WHERE t.id=$1 AND NOT EXISTS(SELECT FROM capital_collection_cycles c WHERE c.tenant_id=t.id AND c.offer_id=$2 AND c.source_ref='cycle/'||to_char(g.day_key,'YYYY-MM-DD')) ORDER BY g.day_key LIMIT 50`,
                [t, offer.id, offer.fixed_minor, offer.accepted_at]
              )
            ).rows
          : [];
    for (const item of sources) {
      const requested = BigInt(item.amount),
        amount = requested > available ? available : requested;
      const cycle = (
        await db.query(
          'INSERT INTO capital_collection_cycles(tenant_id,offer_id,source_ref,expected_minor,scheduled_on) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id',
          [t, offer.id, item.ref, amount.toString(), item.day_key]
        )
      ).rows[0];
      if (!cycle) continue;
      worked = true;
      if (amount > 0n) {
        await enqueueMoneyEvent(
          db,
          a,
          {
            type: 'repayment',
            ref: 'collection-' + cycle.id,
            entityRef: offer.provider_ref,
            eventId: 'collect-' + cycle.id,
            amountMinor: amount.toString(),
            kind: offer.repayment_mode,
            currency: 'USD',
            at: new Date().toISOString(),
          },
          0
        );
        available -= amount;
      }
      if (available === 0n) break;
    }
  }
  return worked;
}
