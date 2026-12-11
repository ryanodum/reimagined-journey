import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { IgnoredBillingEvent, billingMode, LocalSimulatorSaasBilling, StripeSaasBilling, subscriptionSelection, validSelection,
  type BillingSelection, type BillingPlan } from '../../connectors/src/saas-billing.ts';
import { hashPassword } from './identity.ts';
import { inTenant } from './developer-oauth.ts';
import { legacyModulesEnabled } from '../../contracts/src/launch-scope.ts';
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
async function snapshot(db: PoolClient, t: string, includeExpired = false) {
  const contract = (
    await db.query(
      `SELECT s.id,s.plan,s.custom_base_plan AS "basePlan",s.state,s.commitment,s.included_seats AS "includedSeats",
    s.extra_seats AS "extraSeats",coalesce(s.extra_seat_unit_amount,2900) AS "seatPrice",s.regular_monthly_equivalent AS "baseAmount",
    s.promo_expires_at AS "promoEndsAt",upper(s.valid_during)::text AS "scheduledEnd",t.country,t.channel,
    (SELECT count(*)::int FROM members m WHERE m.tenant_id=t.id AND m.state IN('active','invited')) AS occupied
    ,s.stripe_customer_id IS NOT NULL AS "hasBillingCustomer", s.billing_status AS "billingStatus",
    s.valid_during @> statement_timestamp() AS current
    FROM subscriptions s JOIN tenants t ON t.id=s.tenant_id WHERE t.id=$1 AND lower(s.valid_during)<=statement_timestamp()
      AND ($2 OR (s.valid_during @> statement_timestamp() AND s.state IN('paid','trial')))
    ORDER BY lower(s.valid_during) DESC LIMIT 1`,
      [t, includeExpired]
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
  await requireBillingOwner(db, a);
  const account = await snapshot(db, a.tenantId, true);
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
  const legacyControls = legacyModulesEnabled() && billingMode() === 'simulator' && !['Solo','Crew'].includes(account.plan);
  return { ...account, state: account.current ? account.state : 'ended', rates, offers, legacyControls };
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
  if (billingMode() === 'stripe' && (!i.addon || i.enabled !== false))
    throw new TeamError('FORBIDDEN', 'Complete checkout through Stripe Billing to activate or change your paid subscription.');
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
          if (i.addon === 'sales_pipeline' && ['Solo','Crew'].includes(old.plan))
            invalid('Sales Pipeline is included in this plan.');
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
          const capacityExceeded = i.plan === 'Solo' ? extra !== 0 : i.plan === 'Crew' ? extra > 10 :
            i.plan === 'Core' ? extra > 1 : seats! + extra > 15;
          if (['Solo','Crew'].includes(i.plan!) && i.commitment === 'monthly_12m_term')
            invalid('Choose monthly or annual billing.');
          if (offer || !rates || capacityExceeded)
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
              i.plan === 'Crew' || i.plan === 'Solo' ? 1000 : old.seatPrice,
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
            [t, next.id, a.memberId, old.extraSeats, extra,
              i.plan === 'Crew' || i.plan === 'Solo' ? 1000 : old.seatPrice, now, i.requestId]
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

export interface SignupInput {
  businessName: string;
  ownerName: string;
  email: string;
  password: string;
  plan: BillingPlan;
  country?: 'US' | 'CA';
  timezone?: string;
}
export async function signupWorkspace(identity: Pool, input: SignupInput) {
  const tenant = randomUUID(),
    accessToken = 'fs1.' + tenant + '.' + randomBytes(32).toString('base64url');
  const encoded = await hashPassword(input.password);
  return inTenant(identity, tenant, async (db) => {
    const { rows } = await db.query(
      `SELECT tenant_id AS "tenantId",member_id AS "memberId",expires_at AS "expiresAt",
      now()+interval '14 days' AS "trialEndsAt" FROM fsm.signup_workspace($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        input.businessName,
        input.ownerName,
        input.email,
        encoded,
        input.plan,
        input.country ?? 'US',
        input.country === 'CA' ? 'CAD' : 'USD',
        input.timezone ?? 'Etc/UTC',
        createHash('sha256').update(accessToken).digest(),
        'staff-web',
      ]
    );
    return { ...rows[0], accessToken, plan: input.plan };
  });
}

// Owners must still be able to pay an overdue invoice or subscribe after trial expiry.
async function requireBillingOwner(db: PoolClient, a: TeamActor) {
  const owner = await db.query(
    `SELECT FROM members m JOIN tenants t ON t.id=m.tenant_id
    JOIN access_sessions s ON (s.tenant_id,s.member_id)=(m.tenant_id,m.id)
    WHERE t.id=$1 AND t.access_state='open' AND m.id=$2 AND m.role_key='owner' AND m.state='active'
    AND s.id=$3 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
    AND NOT EXISTS(SELECT FROM member_permissions p WHERE (p.tenant_id,p.member_id)=(t.id,m.id)
      AND p.capability='settings' AND p.action='configure' AND p.effect='deny')`,
    [a.tenantId, a.memberId, a.sessionId]
  );
  if (!owner.rowCount)
    throw new TeamError('FORBIDDEN', 'Only the workspace owner can manage the subscription.');
}
function billingReturnUrl() {
  const origin =
    process.env.FSM_PUBLIC_WEB_ORIGIN ||
    process.env.FSM_WEB_ORIGIN ||
    (process.env.NODE_ENV !== 'production' && 'http://127.0.0.1:' + (process.env.FSM_WEB_PORT ?? '3000'));
  if (!origin) throw new Error('Configure the staff web origin for billing.');
  return new URL('/settings/subscription', origin).href;
}
async function findBillingTerm(db: PoolClient, tenant: string) {
  await db.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [tenant]);
  const { rows } = await db.query(
    `SELECT s.*, s.valid_during @> clock_timestamp() AS current, (SELECT count(*)::int FROM members m WHERE m.tenant_id=$1
    AND m.state IN ('active','invited')) AS occupied FROM subscriptions s WHERE tenant_id=$1
    AND lower(valid_during)<=clock_timestamp() ORDER BY lower(valid_during) DESC LIMIT 1 FOR UPDATE`,
    [tenant]
  );
  return rows[0];
}
async function billingTerm(db: PoolClient, tenant: string) {
  const term = await findBillingTerm(db, tenant);
  if (!term) throw new TeamError('CONFLICT', 'A subscription record is required.');
  return term;
}
type BillingStatus = 'active' | 'canceled' | 'incomplete' | 'past_due' | 'trialing';
async function recordBillingTerm(
  db: PoolClient,
  tenant: string,
  old: Awaited<ReturnType<typeof billingTerm>>,
  selection: BillingSelection,
  customer: string,
  subscription: string,
  price: string,
  stripeStatus: BillingStatus | 'incomplete_expired'
) {
  // Expired first invoices require a new checkout. Keep the original coverage and trial expiry.
  const status = stripeStatus === 'incomplete_expired' ? 'canceled' : stripeStatus;
  if (status === 'past_due' && old.state === 'ended' && ['canceled', 'unpaid', 'deleted'].includes(old.billing_status)) return;
  const recoverDunningTerm = status === 'past_due' && old.state === 'ended' &&
    old.billing_status === 'past_due' && old.stripe_subscription_id === subscription;
  const endCoverage = stripeStatus === 'canceled' && !(old.state === 'trial' && old.current);
  if (status !== 'active' && !recoverDunningTerm && !endCoverage) {
    // Preserve existing coverage, its expiry, and paid seat counts while Stripe collects payment.
    if (old.stripe_subscription_id === subscription) {
      if (old.billing_status !== status)
        await db.query('UPDATE subscriptions SET billing_status=$3 WHERE tenant_id=$1 AND id=$2', [tenant, old.id, status]);
      return;
    }
    await db.query(
      `UPDATE subscriptions SET stripe_customer_id=$3,stripe_subscription_id=$4,stripe_price_id=$5,
      billing_status=$6,pending_checkout=NULL WHERE tenant_id=$1 AND id=$2`,
      [tenant, old.id, customer, subscription, price, status]
    );
    return;
  }
  const state = endCoverage ? 'ended' : 'paid';
  if (
    old.stripe_subscription_id === subscription &&
    old.state === state &&
    old.plan === selection.plan &&
    old.extra_seats === selection.extraSeats &&
    old.commitment === selection.commitment &&
    old.stripe_price_id === price
  ) {
    if (status !== old.billing_status)
      await db.query('UPDATE subscriptions SET billing_status=$2 WHERE tenant_id=$1 AND id=$3', [
        tenant,
        status,
        old.id,
      ]);
    return;
  }
  // End only coverage still in force. A delayed payment must never extend an expired trial retroactively.
  const now = (await db.query('SELECT clock_timestamp()::text AS at')).rows[0].at;
  await db.query(
    `UPDATE subscriptions SET valid_during=CASE WHEN valid_during @> $3::timestamptz
      THEN tstzrange(lower(valid_during),$3,'[)') ELSE valid_during END,
    stripe_subscription_id=CASE WHEN stripe_subscription_id=$4 THEN NULL ELSE stripe_subscription_id END,
    pending_checkout=NULL WHERE tenant_id=$1 AND id=$2`,
    [tenant, old.id, now, subscription]
  );
  const seats = selection.plan === 'Solo' ? 1 : 10;
  await db.query(
    `INSERT INTO subscriptions(tenant_id,plan,included_seats,extra_seats,state,commitment,valid_during,
    regular_monthly_equivalent,extra_seat_unit_amount,stripe_customer_id,stripe_subscription_id,stripe_price_id,billing_status)
    SELECT $1,$2,$3,$4,$5,$6,tstzrange($7,(SELECT min(lower(valid_during)) FROM subscriptions WHERE tenant_id=$1
      AND lower(valid_during)>$7),'[)'), CASE WHEN $6='annual_prepaid' THEN annual_prepaid_equivalent ELSE month_to_month END,
    1000,$8,$9,$10,$11 FROM retail_rates WHERE plan=$2 AND included_seats=$3`,
    [
      tenant,
      selection.plan,
      seats,
      selection.extraSeats,
      state,
      selection.commitment,
      now,
      customer,
      subscription,
      price,
      status,
    ]
  );
}
export async function startSelfServeBillingCheckout(
  db: PoolClient,
  actor: TeamActor,
  email: string,
  selection: BillingSelection,
  billing = billingMode() === 'stripe' ? new StripeSaasBilling() : new LocalSimulatorSaasBilling()
) {
  await requireBillingOwner(db, actor);
  const old = await billingTerm(db, actor.tenantId);
  if (
    !validSelection(selection) ||
    (selection.plan === 'Solo' ? 1 : 10) + selection.extraSeats < old.occupied
  )
    invalid('Choose enough seats for every active and invited teammate.');
  const url = billingReturnUrl();
  const key = [actor.tenantId, old.id, selection.plan, selection.commitment, selection.extraSeats].join('/');
  const reservation = {
    capacity: (selection.plan === 'Solo' ? 1 : 10) + selection.extraSeats,
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
  };
  const input = {
    ...selection,
    email,
    tenantId: actor.tenantId,
    customerId: old.stripe_customer_id,
    successUrl: url,
    cancelUrl: url,
    requestKey: key,
  };
  if (billing instanceof LocalSimulatorSaasBilling) {
    const session = await billing.createCheckoutSession(input);
    await recordBillingTerm(
      db,
      actor.tenantId,
      old,
      selection,
      'sim_customer_' + actor.tenantId,
      'sim_subscription_' + actor.tenantId,
      'sim_' + selection.plan + '_' + selection.commitment,
      'active'
    );
    return { sessionId: session.sessionId, checkoutUrl: session.url };
  }
  if (old.stripe_subscription_id && old.billing_status !== 'canceled') {
    const result = await billing.changeSubscription(old.stripe_subscription_id, input);
    await db.query('UPDATE subscriptions SET pending_checkout=$2 WHERE tenant_id=$1 AND id=$3', [
      actor.tenantId,
      reservation,
      old.id,
    ]);
    return { sessionId: result.sessionId, checkoutUrl: result.url };
  }
  const pending = old.pending_checkout;
  if (pending?.id) {
    const { status } = await billing.checkoutStatus(pending.id);
    if (status === 'complete') throw new TeamError('CONFLICT', 'Your payment is being confirmed.');
    if (status === 'open') {
      if (pending.key === key) return { sessionId: pending.id, checkoutUrl: pending.url };
      await billing.expireCheckout(pending.id);
    }
    input.requestKey += '/' + pending.id;
  }
  const session = await billing.createCheckoutSession(input);
  await db.query('UPDATE subscriptions SET pending_checkout=$2 WHERE tenant_id=$1 AND id=$3', [
    actor.tenantId,
    { id: session.sessionId, url: session.url, key, ...reservation },
    old.id,
  ]);
  return { sessionId: session.sessionId, checkoutUrl: session.url };
}
export async function startSelfServeBillingPortal(db: PoolClient, a: TeamActor) {
  await requireBillingOwner(db, a);
  const old = await billingTerm(db, a.tenantId);
  if (!old.stripe_customer_id) throw new TeamError('CONFLICT', 'Subscribe to open your billing portal.');
  const billing = billingMode() === 'stripe' ? new StripeSaasBilling() : new LocalSimulatorSaasBilling();
  const session = await billing.createBillingPortalSession({
    customerId: old.stripe_customer_id,
    returnUrl: billingReturnUrl(),
  });
  return { portalUrl: session.url };
}
export interface StripeBillingEvent {
  id?: string;
  type: string;
  data: {
    object: {
      id: string;
      customer?: string;
      subscription?: string;
      client_reference_id?: string;
      metadata?: Record<string, string>;
      parent?: { subscription_details?: { subscription?: string } };
    };
  };
}
export { IgnoredBillingEvent };
export function billingEventTarget(event: StripeBillingEvent) {
  const obj = event.data?.object;
  if (!obj) return null;
  const checkout = event.type === 'checkout.session.completed';
  const lifecycle = ['customer.subscription.updated', 'customer.subscription.deleted'].includes(event.type);
  if (!checkout && !lifecycle && !['invoice.payment_failed','invoice.paid'].includes(event.type)) return null;
  const subscription = lifecycle
    ? obj.id
    : (obj.subscription ?? obj.parent?.subscription_details?.subscription);
  if (!subscription || typeof subscription !== 'string' || typeof obj.customer !== 'string') return null;
  const tenant = obj.metadata?.fsm_tenant;
  if ((tenant !== undefined && !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(tenant)) ||
      (checkout && (!tenant || obj.client_reference_id !== tenant)))
    throw new IgnoredBillingEvent('workspace_mismatch');
  if ((checkout || lifecycle) && Number(obj.metadata?.fsm_extra_seats) > 10)
    throw new IgnoredBillingEvent('extra_seat_limit');
  return { tenant, subscription, customer: obj.customer, checkout };
}
// The caller verifies the raw event signature and opens an RLS-scoped transaction.
// Read the current Stripe subscription under the tenant lock. Retries and out-of-order
// notifications therefore converge on the same paid items and collection status.
export async function applyStripeBillingEvent(
  db: PoolClient,
  event: StripeBillingEvent,
  billing = new StripeSaasBilling()
) {
  const target = billingEventTarget(event);
  if (!target) return;
  const tenant = (await db.query('SELECT fsm.tenant_id() AS tenant')).rows[0]?.tenant;
  if (!tenant || (target.tenant && target.tenant !== tenant)) throw new IgnoredBillingEvent('workspace_mismatch');
  const old = await findBillingTerm(db, tenant);
  if (!old) throw new IgnoredBillingEvent('workspace_mismatch');
  const linked = old.stripe_subscription_id === target.subscription;
  const pending = target.checkout && old.pending_checkout?.id === event.data.object.id;
  if (!linked && !pending) return;
  if (old.stripe_customer_id !== target.customer && (linked || old.stripe_customer_id))
    throw new IgnoredBillingEvent('workspace_mismatch');
  const subscription = await billing.subscription(target.subscription, true);
  if (
    subscription.id !== target.subscription ||
    subscription.customer !== target.customer ||
    subscription.metadata.fsm_tenant !== tenant
  )
    throw new IgnoredBillingEvent('workspace_mismatch');
  if (subscription.items.data.some((item) => item.quantity > 10))
    throw new IgnoredBillingEvent('extra_seat_limit');
  const selected = subscriptionSelection(subscription);
  const awaitingPayment = subscription.status === 'active' && subscription.latest_invoice?.status !== 'paid';
  // Some payment methods confirm asynchronously. Keep the prior coverage until the invoice settles.
  let status: BillingStatus | 'incomplete_expired';
  if (event.type === 'customer.subscription.deleted' || ['canceled', 'unpaid'].includes(subscription.status))
    status = 'canceled';
  else if (subscription.status === 'past_due' || (awaitingPayment && event.type === 'invoice.payment_failed'))
    status = 'past_due';
  else if (awaitingPayment && old.state === 'paid') return;
  else if (subscription.status === 'active' && !awaitingPayment) status = 'active';
  else if (subscription.status === 'trialing') status = 'trialing';
  else if (subscription.status === 'incomplete_expired') status = 'incomplete_expired';
  else status = 'incomplete';
  await recordBillingTerm(
    db,
    tenant,
    old,
    selected,
    target.customer,
    subscription.id,
    selected.priceId,
    status
  );
}
