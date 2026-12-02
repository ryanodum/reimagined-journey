import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { requireAdmin, teamCommand, TeamError, type TeamActor } from './team.ts';

const retailAddons = { marketing_suite: 9900, receptionist: 9900, sales_pipeline: 4900 };
const invalid = (text: string): never => {
  throw new TeamError('INVALID_INPUT', text);
};
async function requireOwner(db: PoolClient, a: TeamActor, write = false) {
  await requireAdmin(db, a, 'settings', write);
  if (
    !(
      await db.query(
        "SELECT FROM members WHERE tenant_id=$1 AND id=$2 AND role_key='owner' AND state='active'",
        [a.tenantId, a.memberId]
      )
    ).rowCount
  )
    throw new TeamError('FORBIDDEN', 'Only the workspace owner can manage the subscription.');
}
async function snapshot(db: PoolClient, t: string) {
  const contract = (
    await db.query(
      `SELECT s.id,s.plan,s.custom_base_plan AS "basePlan",s.state,s.commitment,s.included_seats AS "includedSeats",
    s.extra_seats AS "extraSeats",coalesce(s.extra_seat_unit_amount,2900) AS "seatPrice",s.regular_monthly_equivalent AS "baseAmount",
    s.promo_expires_at AS "promoEndsAt",upper(s.valid_during)::text AS "scheduledEnd",t.country,t.channel,
    (SELECT count(*)::int FROM members m WHERE m.tenant_id=t.id AND m.state IN('active','invited')) AS occupied
    FROM subscriptions s JOIN tenants t ON t.id=s.tenant_id WHERE t.id=$1 AND s.valid_during @> statement_timestamp() AND s.state IN('paid','trial')`,
      [t]
    )
  ).rows[0];
  if (!contract) throw new TeamError('CONFLICT', 'A current account subscription is required.');
  const addons = (
    await db.query(
      'SELECT id,addon,monthly_amount AS amount FROM addon_subscriptions WHERE tenant_id=$1 AND effective_during @> statement_timestamp() ORDER BY addon',
      [t]
    )
  ).rows;
  const version = createHash('sha256')
    .update(JSON.stringify([contract.id, addons.map((a) => a.id)]))
    .digest('hex');
  return { ...contract, addons, version };
}
export async function commercialAccount(db: PoolClient, a: TeamActor) {
  await requireOwner(db, a);
  const account = await snapshot(db, a.tenantId);
  const offers = (
    await db.query(
      'SELECT id,product,signed_ref AS reference,base_plan AS "basePlan",included_seats AS "includedSeats",commitment,monthly_amount AS amount FROM commercial_offers WHERE tenant_id=$1 AND expires_at>statement_timestamp() ORDER BY expires_at DESC,id',
      [a.tenantId]
    )
  ).rows;
  const rates = (
    await db.query(
      'SELECT plan,included_seats AS seats,month_to_month,monthly_12m_term,annual_prepaid_equivalent AS annual_prepaid FROM retail_rates ORDER BY included_seats,month_to_month'
    )
  ).rows;
  return { ...account, rates, offers };
}
type Change = {
  requestId: string;
  expectedVersion: string;
  plan?: string;
  includedSeats?: number;
  commitment?: string;
  extraSeats?: number;
  addon?: string;
  enabled?: boolean;
  offerId?: string;
};
export async function changeCommercialAccount(db: PoolClient, a: TeamActor, i: Change) {
  await requireOwner(db, a, true);
  const t = a.tenantId;
  return teamCommand(
    db,
    a,
    'settings',
    'subscription.changed',
    i.requestId,
    'tenant',
    t,
    [i.expectedVersion, i.plan, i.includedSeats, i.commitment, i.extraSeats, i.addon, i.enabled, i.offerId],
    async () => {
      const old = await snapshot(db, t);
      if (old.version !== i.expectedVersion)
        throw new TeamError('CONFLICT', 'Subscription details changed. Reload before confirming.');
      const offer = i.offerId
        ? (
            await db.query(
              'SELECT * FROM commercial_offers WHERE tenant_id=$1 AND id=$2 AND expires_at>statement_timestamp()',
              [t, i.offerId]
            )
          ).rows[0]
        : null;
      if (i.offerId && !offer) invalid('The commercial offer has expired or is unavailable.');
      const now = (await db.query('SELECT clock_timestamp()::text AS effective')).rows[0].effective;
      if (i.addon) {
        if (
          i.plan != null ||
          i.includedSeats != null ||
          i.extraSeats != null ||
          i.commitment != null ||
          typeof i.enabled !== 'boolean'
        )
          invalid('Select one add-on change.');
        if (i.addon !== 'bookkeeping' && !Object.hasOwn(retailAddons, i.addon)) invalid('Unknown add-on.');
        const active = old.addons.find((v: { addon: string }) => v.addon === i.addon);
        if (Boolean(active) === i.enabled) return { value: { version: old.version } };
        if (i.enabled) {
          if (old.state !== 'paid') invalid('A paid subscription is required.');
          if (i.addon === 'bookkeeping') {
            if (old.country !== 'US' || old.channel !== 'direct' || offer?.product !== 'bookkeeping')
              invalid('Select a current bookkeeping offer for an eligible paid US account.');
          } else {
            if (offer) invalid('This add-on uses a retail rate.');
            if ((old.basePlan ?? old.plan) === 'Plus') invalid('This add-on is already included in Plus.');
            if (i.addon !== 'sales_pipeline' && !['US', 'CA', 'GB'].includes(old.country))
              invalid('This add-on is unavailable in the account country.');
          }
          await db.query(
            "INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount,quote_ref) VALUES($1,$2,tstzrange($3,NULL,'[)'),$4,$5)",
            [
              t,
              i.addon,
              now,
              offer?.monthly_amount ?? retailAddons[i.addon as keyof typeof retailAddons],
              offer?.signed_ref ?? null,
            ]
          );
        } else {
          await db.query(
            "UPDATE addon_subscriptions SET effective_during=tstzrange(lower(effective_during),$3,'[)') WHERE tenant_id=$1 AND id=$2",
            [t, active.id, now]
          );
        }
      } else {
        if (
          i.enabled != null ||
          !i.plan ||
          !i.commitment ||
          !['month_to_month', 'monthly_12m_term', 'annual_prepaid'].includes(i.commitment)
        )
          invalid('Choose a plan and billing commitment.');
        const seats = i.includedSeats,
          extra = i.extraSeats ?? 0;
        if (
          !Number.isSafeInteger(seats) ||
          !Number.isSafeInteger(extra) ||
          extra < 0 ||
          !seats ||
          seats + extra < old.occupied
        )
          invalid('The subscription must cover every active and invited teammate.');
        let price: number,
          base: string | null = null,
          signed: string | null = null;
        if (i.plan === 'Custom') {
          if (
            offer?.product !== 'Custom' ||
            offer.included_seats !== seats ||
            offer.commitment !== i.commitment ||
            extra !== 0
          )
            invalid('Select the signed custom offer for this seat band and term.');
          price = offer.monthly_amount;
          base = offer.base_plan;
          signed = offer.signed_ref;
        } else {
          const rates = (
            await db.query(
              'SELECT month_to_month,monthly_12m_term,annual_prepaid_equivalent AS annual_prepaid FROM retail_rates WHERE plan=$1 AND included_seats=$2',
              [i.plan, seats]
            )
          ).rows[0];
          if (offer || !rates || (i.plan === 'Core' ? extra > 1 : seats! + extra > 15))
            invalid('Choose a published seat band or signed custom offer.');
          price = rates[i.commitment!];
        }
        if (
          old.state === 'paid' &&
          old.plan === i.plan &&
          old.includedSeats === seats &&
          old.commitment === i.commitment &&
          old.extraSeats === extra &&
          !offer
        )
          return { value: { version: old.version } };
        // Keep the old price and coverage interval for historical queries. Only an unchanged retail plan/band/term carries its introductory rate forward.
        const coverageEnd = old.state === 'paid' ? old.scheduledEnd : (await db.query(
          'SELECT min(lower(valid_during))::text AS start FROM subscriptions WHERE tenant_id=$1 AND lower(valid_during)>$2',
          [t, now]
        )).rows[0].start;
        const prior = (
          await db.query(
            "UPDATE subscriptions SET valid_during=tstzrange(lower(valid_during),$3,'[)') WHERE tenant_id=$1 AND id=$2 RETURNING promo_id,promo_expires_at",
            [t, old.id, now]
          )
        ).rows[0];
        const carryPromo =
          old.state === 'paid' &&
          i.plan === old.plan &&
          seats === old.includedSeats &&
          i.commitment === old.commitment;
        const next = (
          await db.query(
            `INSERT INTO subscriptions(tenant_id,plan,included_seats,extra_seats,commitment,state,regular_monthly_equivalent,extra_seat_unit_amount,custom_base_plan,signed_contract_ref,valid_during,promo_id,promo_expires_at)
          VALUES($1,$2,$3,$4,$5,'paid',$6,$7,$8,$9,tstzrange($10,$13,'[)'),$11,$12) RETURNING id`,
            [
              t,
              i.plan,
              seats,
              extra,
              i.commitment,
              price,
              old.seatPrice,
              base,
              signed,
              now,
              carryPromo ? prior.promo_id : null,
              carryPromo ? prior.promo_expires_at : null,
              coverageEnd,
            ]
          )
        ).rows[0];
        if (extra !== old.extraSeats)
          await db.query(
            'INSERT INTO seat_contract_changes(tenant_id,subscription_id,changed_by,previous_extra,next_extra,unit_amount,effective_at,idempotency_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
            [t, next.id, a.memberId, old.extraSeats, extra, old.seatPrice, now, i.requestId]
          );
        if ((base ?? i.plan) === 'Plus')
          await db.query(
            "UPDATE addon_subscriptions SET effective_during=tstzrange(lower(effective_during),$2,'[)') WHERE tenant_id=$1 AND addon<>'bookkeeping' AND effective_during @> $2::timestamptz",
            [t, now]
          );
      }
      const next = await snapshot(db, t);
      return {
        value: { version: next.version },
        diff: {
          plan: next.plan,
          includedSeats: next.includedSeats,
          extraSeats: next.extraSeats,
          commitment: next.commitment,
          addons: next.addons.map((v: { addon: string }) => v.addon),
        },
      };
    }
  );
}
