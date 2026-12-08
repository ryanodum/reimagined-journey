import type { PoolClient } from 'pg';
import { crmMutation } from './crm.ts';
import { conflict, date, forbidden, invalid, missing, permit, str, type JobContext } from './jobs-access.ts';
import { billMembershipCycle } from './membership-billing.ts';
export { computeActiveMemberDiscount } from './membership-discounts.ts';
export {
  billMembershipCycle,
  collectMembershipCycle,
  recoverPastDueMembership,
} from './membership-billing.ts';

export function membershipAccess(c: JobContext, action: 'read' | 'edit' | 'configure') {
  return permit(
    c,
    { tenantId: c.actor.tenantId, id: c.actor.tenantId, collection: action === 'read' },
    'OPS001',
    action === 'read' ? 'read' : 'write',
    action + 'Memberships',
  );
}
const offerFields = `id,code,revision,name,description,extract(epoch FROM renewal_period)::text AS "renewalSeconds",
  benefit_period::text AS "benefitPeriod",renewal_period::text AS "renewalPeriod",currency,fee_minor::text AS "feeMinor",discount_mode AS "discountMode",
  discount_bps AS "discountBps",discount_fixed_minor::text AS "discountFixedMinor",discount_category_id AS "discountCategoryId",
  priority_booking AS "priorityBooking",active`;
interface OfferInput {
  requestId: string;
  code: string;
  name: string;
  description?: string;
  renewalPeriod: string;
  benefitPeriod?: string | null;
  currency: string;
  feeMinor: string;
  discountMode?: string;
  discountBps?: number;
  discountFixedMinor?: string;
  discountCategoryId?: string;
  priorityBooking?: boolean;
}
export async function listMembershipOffers(db: PoolClient, c: JobContext) {
  membershipAccess(c, 'read');
  return membershipOffers(db, c.actor.tenantId, false);
}
export async function membershipOffers(db: PoolClient, tenant: string, published: boolean) {
  return (
    await db.query(
      `SELECT ${offerFields},(SELECT coalesce(jsonb_agg(jsonb_build_object('id',b.id,'serviceId',b.service_id,
    'serviceName',(SELECT k.name FROM services s JOIN catalog_items k ON(k.tenant_id,k.id)=(s.tenant_id,s.catalog_item_id)
      WHERE s.tenant_id=b.tenant_id AND s.id=b.service_id),'includedQuantity',b.included_quantity::text,'discountBps',b.discount_basis_points) ORDER BY b.id),'[]') FROM membership_benefits b
    WHERE b.tenant_id=o.tenant_id AND b.offer_id=o.id) benefits FROM membership_offers o WHERE tenant_id=$1 AND (NOT $2 OR o.active) ORDER BY name,revision DESC`,
      [tenant, published],
    )
  ).rows;
}
function offerValues(i: OfferInput) {
  if (!/^([1-9]\d*) (months?|years?|mons?)$/.test(i.renewalPeriod))
    invalid('Use a renewal period in whole months or years.');
  if (i.benefitPeriod != null && !/^([1-9]\d*) (months?|years?|mons?)$/.test(i.benefitPeriod))
    invalid('Use a benefit period in whole months or years.');
  return [
    str(i.code, 60),
    str(i.name, 160),
    i.description ?? null,
    i.renewalPeriod,
    i.currency,
    i.feeMinor,
    i.discountMode ?? 'none',
    i.discountBps ?? 0,
    i.discountFixedMinor ?? '0',
    i.discountCategoryId ?? null,
    i.priorityBooking ?? false,
    i.benefitPeriod ?? null,
  ];
}
export async function createMembershipOffer(db: PoolClient, c: JobContext, i: OfferInput) {
  membershipAccess(c, 'configure');
  return crmMutation(
    db,
    c.actor,
    'membership_offer.created',
    i,
    'membership_offer',
    null,
    async () =>
      (
        await db.query(
          `INSERT INTO membership_offers(
    tenant_id,code,name,description,renewal_period,currency,fee_minor,discount_mode,discount_bps,discount_fixed_minor,discount_category_id,priority_booking,benefit_period,revision)
    SELECT $1,$2,$3,$4,$5::interval,$6,$7,$8,$9,$10,$11,$12,$13::interval,coalesce(max(revision),0)+1 FROM membership_offers WHERE tenant_id=$1 AND code=$2 RETURNING id`,
          [c.actor.tenantId, ...offerValues(i)],
        )
      ).rows[0],
  );
}
export async function updateMembershipOffer(
  db: PoolClient,
  c: JobContext,
  i: OfferInput & { offerId: string },
) {
  membershipAccess(c, 'configure');
  return crmMutation(
    db,
    c.actor,
    'membership_offer.updated',
    i,
    'membership_offer',
    i.offerId,
    async () =>
      (
        await db.query(
          `UPDATE membership_offers
    SET code=$2,name=$3,description=$4,renewal_period=$5::interval,currency=$6,fee_minor=$7,discount_mode=$8,discount_bps=$9,discount_fixed_minor=$10,
    discount_category_id=$11,priority_booking=$12,benefit_period=$13::interval,updated_at=now() WHERE tenant_id=$1 AND id=$14 AND NOT EXISTS
    (SELECT FROM service_memberships WHERE tenant_id=$1 AND offer_id=$14) RETURNING id`,
          [c.actor.tenantId, ...offerValues(i), i.offerId],
        )
      ).rows[0] ?? conflict('Create a new offer revision to change enrolled terms.'),
  );
}
export async function archiveMembershipOffer(
  db: PoolClient,
  c: JobContext,
  i: { requestId: string; offerId: string },
) {
  membershipAccess(c, 'configure');
  return (
    (
      await db.query(
        'UPDATE membership_offers SET active=false,updated_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING id',
        [c.actor.tenantId, i.offerId],
      )
    ).rows[0] ?? missing()
  );
}
export async function upsertMembershipBenefit(
  db: PoolClient,
  c: JobContext,
  i: { offerId: string; serviceId: string; includedQuantity: string; discountBps?: number },
) {
  membershipAccess(c, 'configure');
  return (
    (
      await db.query(
        `INSERT INTO membership_benefits(tenant_id,offer_id,service_id,included_quantity,discount_basis_points)
    SELECT $1,$2,$3,$4,$5 WHERE NOT EXISTS(SELECT FROM service_memberships WHERE tenant_id=$1 AND offer_id=$2)
    ON CONFLICT(tenant_id,offer_id,service_id) DO UPDATE SET included_quantity=excluded.included_quantity,discount_basis_points=excluded.discount_basis_points RETURNING id`,
        [c.actor.tenantId, i.offerId, i.serviceId, i.includedQuantity, i.discountBps ?? 0],
      )
    ).rows[0] ?? conflict('Existing enrollments use this benefit revision.')
  );
}
export async function linkMembershipEquipment(
  db: PoolClient,
  c: JobContext,
  i: { membershipId: string; equipmentId: string },
) {
  membershipAccess(c, 'edit');
  const linked = await db.query(
    `INSERT INTO membership_equipment(tenant_id,membership_id,equipment_id)
    SELECT m.tenant_id,m.id,e.id FROM service_memberships m JOIN properties p ON(p.tenant_id,p.client_id)=(m.tenant_id,m.client_id)
    JOIN property_equipment e ON(e.tenant_id,e.property_id)=(p.tenant_id,p.id) WHERE m.tenant_id=$1 AND m.id=$2 AND e.id=$3 AND e.retired_on IS NULL
    ON CONFLICT(tenant_id,membership_id,equipment_id) DO UPDATE SET linked_at=membership_equipment.linked_at RETURNING membership_id id`,
    [c.actor.tenantId, i.membershipId, i.equipmentId],
  );
  return linked.rows[0] ?? missing();
}
export async function unlinkMembershipEquipment(
  db: PoolClient,
  c: JobContext,
  i: { membershipId: string; equipmentId: string },
) {
  membershipAccess(c, 'edit');
  return (
    (
      await db.query(
        'DELETE FROM membership_equipment WHERE tenant_id=$1 AND membership_id=$2 AND equipment_id=$3 RETURNING membership_id id',
        [c.actor.tenantId, i.membershipId, i.equipmentId],
      )
    ).rows[0] ?? missing()
  );
}
type Enrollment = {
  requestId: string;
  clientId: string;
  offerId: string;
  startsOn: string;
  billInitialTerm?: boolean;
  autoRenew?: boolean;
  autoCharge?: boolean;
  paymentMethodId?: string;
  equipmentIds?: string[];
};
export async function enrollMembership(db: PoolClient, tenant: string, i: Enrollment, enrollmentId?: string) {
  if (i.autoCharge && !i.paymentMethodId) invalid('Select a saved payment method for automatic billing.');
  const r =
    (
      await db.query(
        `INSERT INTO service_memberships(tenant_id,id,client_id,offer_id,starts_on,renews_on,auto_renew,auto_charge,payment_method_id,state,billing_starts_on)
      SELECT o.tenant_id,coalesce($8::uuid,gen_random_uuid()),c.id,o.id,$4::date,fsm.membership_due_on_or_after($4,($4::date+o.renewal_period)::date,o.renewal_period,(now() AT TIME ZONE n.timezone)::date),$5,$6,$7,'active',(now() AT TIME ZONE n.timezone)::date FROM membership_offers o
      JOIN clients c ON c.tenant_id=o.tenant_id AND c.id=$2 AND c.archived_at IS NULL AND c.merged_into IS NULL
      JOIN tenants n ON n.id=c.tenant_id AND n.currency=o.currency
      WHERE o.tenant_id=$1 AND o.id=$3 AND o.active AND ($7::uuid IS NULL OR EXISTS(SELECT FROM payment_methods p WHERE p.tenant_id=$1 AND p.id=$7
      AND p.client_id=$2 AND p.disabled_at IS NULL AND p.consented_at IS NOT NULL))
      RETURNING id, starts_on >= billing_starts_on AS current_or_future,
        fsm.next_membership_date(starts_on,starts_on,(SELECT renewal_period FROM membership_offers WHERE tenant_id=$1 AND id=$3)) > billing_starts_on AS active_initial_term,(SELECT fee_minor>0 FROM membership_offers WHERE tenant_id=$1 AND id=$3) AS "hasFee"`,
        [
          tenant,
          i.clientId,
          i.offerId,
          date(i.startsOn),
          i.autoRenew ?? true,
          i.autoCharge ?? false,
          i.paymentMethodId ?? null,
          enrollmentId ?? null,
        ],
      )
    ).rows[0] ?? missing();
  if ((r.current_or_future && (i.billInitialTerm ?? r.hasFee)) || (r.active_initial_term && i.billInitialTerm === true)) await billMembershipCycle(db, tenant, r.id, i.startsOn, true);
  await db.query(
    `INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,correlation_id,payload)
      VALUES($1,'membership.enrolled','service_membership',$2,1,$3,jsonb_build_object('clientId',$4::uuid,'offerId',$5::uuid))`,
    [tenant, r.id, i.requestId, i.clientId, i.offerId],
  );
  return { id: r.id as string };
}
export async function enrollClientMembership(db: PoolClient, c: JobContext, i: Enrollment) {
  membershipAccess(c, 'edit');
  return crmMutation(db, c.actor, 'membership.enrolled', i, 'service_membership', null, async () => {
    const result = await enrollMembership(db, c.actor.tenantId, i);
    for (const equipmentId of i.equipmentIds ?? [])
      await linkMembershipEquipment(db, c, { membershipId: result.id, equipmentId });
    return result;
  });
}
const today = `(now() AT TIME ZONE n.timezone)::date`;
const benefitPeriod = (
  asOf: string,
) => `coalesce(fsm.benefit_period_start(m.starts_on,o.benefit_period,${asOf}),(SELECT e.renewal_date FROM membership_renewal_events e WHERE e.tenant_id=m.tenant_id
  AND e.membership_id=m.id AND e.next_renewal_date=m.renews_on ORDER BY e.renewal_date DESC LIMIT 1),m.starts_on)`;
const period = benefitPeriod(today);
export async function membershipDetails(db: PoolClient, t: string, client: string, contact?: string) {
  return (
    await db.query(
      `SELECT m.id,m.offer_id AS "offerId",o.name,o.description,m.state,m.starts_on::text AS "startsOn",
    m.renews_on::text AS "renewsOn",m.auto_renew AS "autoRenew",m.auto_charge AS "autoCharge",o.priority_booking AS "priorityBooking",
    o.currency,(SELECT k.name FROM catalog_categories k WHERE k.tenant_id=o.tenant_id AND k.id=o.discount_category_id) AS "discountCategoryName",
    o.discount_mode AS "discountMode",o.discount_bps AS "discountBps",o.discount_fixed_minor::text AS "discountFixedMinor",o.discount_category_id AS "discountCategoryId",
    (SELECT coalesce(jsonb_agg(jsonb_build_object('id',b.id,'serviceId',b.service_id,'serviceName',(SELECT k.name FROM services s JOIN catalog_items k ON(k.tenant_id,k.id)=(s.tenant_id,s.catalog_item_id) WHERE s.tenant_id=b.tenant_id AND s.id=b.service_id),'includedQuantity',b.included_quantity::text,
      'remainingQuantity',greatest(0,b.included_quantity-coalesce((SELECT sum(r.quantity) FROM membership_redemptions r WHERE r.tenant_id=m.tenant_id AND r.membership_id=m.id
        AND r.benefit_id=b.id AND r.period_start=${period}),0))::text,'discountBps',b.discount_basis_points) ORDER BY b.id),'[]')
      FROM membership_benefits b WHERE b.tenant_id=m.tenant_id AND b.offer_id=m.offer_id) benefits,
    ARRAY(SELECT me.equipment_id FROM membership_equipment me JOIN property_equipment e ON(e.tenant_id,e.id)=(me.tenant_id,me.equipment_id)
      WHERE me.tenant_id=m.tenant_id AND me.membership_id=m.id AND ($3::uuid IS NULL OR NOT EXISTS(SELECT FROM property_contacts pc WHERE pc.tenant_id=$1 AND pc.contact_id=$3)
        OR EXISTS(SELECT FROM property_contacts pc WHERE pc.tenant_id=$1 AND pc.contact_id=$3 AND pc.property_id=e.property_id))) AS "equipmentIds",
    (SELECT coalesce(jsonb_agg(jsonb_build_object('id',x.id,'cycleDate',x.cycle_date,'status',x.status,'amountMinor',x.amount_minor::text) ORDER BY cycle_date DESC),'[]') FROM membership_billing_cycles x WHERE x.tenant_id=m.tenant_id AND x.membership_id=m.id) AS "billingCycles",
    (SELECT coalesce(jsonb_agg(jsonb_build_object('id',x.id,'benefitId',x.benefit_id,'dueOn',x.due_on,'status',x.status) ORDER BY due_on),'[]') FROM membership_benefit_reminders x WHERE x.tenant_id=m.tenant_id AND x.membership_id=m.id) reminders
    FROM service_memberships m JOIN tenants n ON n.id=m.tenant_id JOIN membership_offers o ON(o.tenant_id,o.id)=(m.tenant_id,m.offer_id)
    WHERE m.tenant_id=$1 AND m.client_id=$2 AND ($3::uuid IS NULL OR NOT EXISTS(
      SELECT FROM property_contacts pc WHERE pc.tenant_id=$1 AND pc.contact_id=$3)
      OR EXISTS(SELECT FROM membership_equipment me JOIN property_equipment e ON(e.tenant_id,e.id)=(me.tenant_id,me.equipment_id)
        JOIN property_contacts pc ON(pc.tenant_id,pc.property_id)=(e.tenant_id,e.property_id)
        WHERE me.tenant_id=m.tenant_id AND me.membership_id=m.id AND pc.contact_id=$3)
      OR EXISTS(SELECT FROM membership_properties p JOIN property_contacts pc ON(pc.tenant_id,pc.property_id)=(p.tenant_id,p.property_id)
        WHERE p.tenant_id=m.tenant_id AND p.membership_id=m.id AND pc.contact_id=$3)
      OR (NOT EXISTS(SELECT FROM membership_equipment me WHERE me.tenant_id=m.tenant_id AND me.membership_id=m.id)
        AND NOT EXISTS(SELECT FROM membership_properties p WHERE p.tenant_id=m.tenant_id AND p.membership_id=m.id)
        AND EXISTS(SELECT FROM contacts c WHERE c.tenant_id=$1 AND c.id=$3 AND c.billing_contact)))
    ORDER BY m.starts_on DESC,m.id`,
      [t, client, contact ?? null],
    )
  ).rows;
}
export async function membershipChoices(db: PoolClient, c: JobContext, client?: string) {
  membershipAccess(c, 'read');
  const t = c.actor.tenantId;
  const services = (
    await db.query(
      `SELECT s.id,k.name FROM services s JOIN catalog_items k ON(k.tenant_id,k.id)=(s.tenant_id,s.catalog_item_id)
    WHERE s.tenant_id=$1 AND k.archived_at IS NULL ORDER BY k.name`,
      [t],
    )
  ).rows;
  const categories = (
    await db.query(
      'SELECT id,name FROM catalog_categories WHERE tenant_id=$1 AND archived_at IS NULL ORDER BY name',
      [t],
    )
  ).rows;
  const equipment = (
    await db.query(
      `SELECT e.id,concat_ws(' ',e.model,e.serial_number) name FROM property_equipment e JOIN properties p ON(p.tenant_id,p.id)=(e.tenant_id,e.property_id)
    WHERE e.tenant_id=$1 AND p.client_id=$2 AND e.retired_on IS NULL ORDER BY e.model`,
      [t, client],
    )
  ).rows;
  const methods = (
    await db.query(
      `SELECT p.id,concat_ws(' ',coalesce(p.brand,p.type),p.last_four) name FROM payment_methods p JOIN payment_gateways g ON(g.tenant_id,g.id)=(p.tenant_id,p.gateway_id)
    WHERE p.tenant_id=$1 AND p.client_id=$2 AND g.enabled AND p.consented_at IS NOT NULL AND p.disabled_at IS NULL ORDER BY p.id`,
      [t, client],
    )
  ).rows;
  const settings = (await db.query('SELECT currency FROM tenants WHERE id=$1', [t])).rows[0];
  return { currency: settings.currency, services, categories, equipment, methods };
}
export async function listClientMemberships(db: PoolClient, c: JobContext, client: string) {
  membershipAccess(c, 'read');
  return membershipDetails(db, c.actor.tenantId, client);
}
const previousStates = {
  paused: ['active'],
  active: ['paused'],
  canceled: ['active','paused','past_due'],
} as const;
export async function updateMembershipState(
  db: PoolClient, tenant: string, membership: string, state: keyof typeof previousStates, reason?: string,
) {
  return (await db.query(
    `UPDATE service_memberships SET state=$3,updated_at=now(),
      canceled_at=CASE WHEN $3='canceled' THEN now() END,cancel_reason=$4
     WHERE tenant_id=$1 AND id=$2 AND state=ANY($5) RETURNING id,state`,
    [tenant,membership,state,reason ?? null,previousStates[state]],
  )).rows[0] ?? conflict('Invalid membership transition.');
}
function transition(state: keyof typeof previousStates) {
  return async (
    db: PoolClient, c: JobContext, i: {membershipId:string; reason?:string; requestId:string},
  ) => {
    membershipAccess(c,'edit');
    return crmMutation(db,c.actor,'membership.'+state,i,'service_membership',i.membershipId,
      () => updateMembershipState(db,c.actor.tenantId,i.membershipId,state,i.reason));
  };
}
export const pauseMembership = transition('paused'),
  resumeMembership = transition('active'),
  cancelMembership = transition('canceled');
export async function redeemMembershipBenefit(db: PoolClient, t: string, visit: string, benefitId?: string) {
  const visitPeriod = benefitPeriod('(v.completed_at AT TIME ZONE n.timezone)::date');
  const b = (
    await db.query(
      `SELECT m.id membership,b.id benefit,b.included_quantity,${visitPeriod}::text period FROM visits v
    JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id) JOIN tenants n ON n.id=j.tenant_id
    JOIN service_memberships m ON(m.tenant_id,m.client_id)=(j.tenant_id,j.client_id)
    JOIN membership_offers o ON(o.tenant_id,o.id)=(m.tenant_id,m.offer_id)
    JOIN membership_benefits b ON(b.tenant_id,b.offer_id)=(m.tenant_id,m.offer_id) JOIN services s ON(s.tenant_id,s.id)=(b.tenant_id,b.service_id)
    WHERE v.tenant_id=$1 AND v.id=$2 AND (v.completed_at AT TIME ZONE n.timezone)::date BETWEEN ${visitPeriod} AND m.renews_on-1 AND m.state='active' AND ${today}>=m.starts_on AND ${today}<m.renews_on AND b.included_quantity>0
    AND (b.id=$3 OR ($3::uuid IS NULL AND (EXISTS(SELECT FROM requested_services rs WHERE rs.tenant_id=j.tenant_id AND rs.request_id=j.request_id AND rs.service_id=s.id)
      OR EXISTS(SELECT FROM job_lines direct WHERE direct.tenant_id=j.tenant_id AND direct.job_id=j.id AND direct.catalog_item_id=s.catalog_item_id)
      OR EXISTS(SELECT FROM job_lines jl JOIN quote_lines q ON(q.tenant_id,q.id)=(jl.tenant_id,jl.source_quote_line_id)
        WHERE jl.tenant_id=j.tenant_id AND jl.job_id=j.id AND q.catalog_item_id=s.catalog_item_id))))
    ORDER BY m.renews_on,m.id,b.id LIMIT 1 FOR UPDATE OF m`,
      [t, visit, benefitId ?? null],
    )
  ).rows[0];
  if (!b) {
    if (benefitId) missing();
    return null;
  }
  const prior = (
    await db.query(
      'SELECT id FROM membership_redemptions WHERE tenant_id=$1 AND membership_id=$2 AND benefit_id=$3 AND visit_id=$4',
      [t, b.membership, b.benefit, visit],
    )
  ).rows[0];
  if (prior) return prior;
  const r =
    (
      await db.query(
        `INSERT INTO membership_redemptions(tenant_id,membership_id,benefit_id,visit_id,period_start,quantity)
    SELECT $1,$2,$3,$4,$5,1 WHERE 1+coalesce((SELECT sum(quantity) FROM membership_redemptions WHERE tenant_id=$1 AND membership_id=$2 AND benefit_id=$3 AND period_start=$5),0)<=$6
    RETURNING id`,
        [t, b.membership, b.benefit, visit, b.period, b.included_quantity],
      )
    ).rows[0] ?? conflict('The included visits for this period have been used.');
  await db.query(
    `INSERT INTO membership_benefit_reminders(tenant_id,membership_id,benefit_id,period_start,due_on,status,visit_id)
    VALUES($1,$2,$3,$4,$4,'redeemed',$5)
    ON CONFLICT(tenant_id,membership_id,benefit_id,period_start) DO UPDATE
    SET status='redeemed',visit_id=excluded.visit_id WHERE membership_benefit_reminders.status<>'redeemed'`,
    [t, b.membership, b.benefit, b.period, visit],
  );
  return r;
}
export async function generateDueMembershipBenefitReminders(db: PoolClient, t: string) {
  return (
    await db.query(
      `INSERT INTO membership_benefit_reminders(tenant_id,membership_id,benefit_id,period_start,due_on,status,visit_id)
    SELECT m.tenant_id,m.id,b.id,${period},${period},CASE WHEN used.visit_id IS NULL THEN 'pending' ELSE 'redeemed' END,used.visit_id
    FROM service_memberships m JOIN tenants n ON n.id=m.tenant_id
    JOIN membership_offers o ON(o.tenant_id,o.id)=(m.tenant_id,m.offer_id) JOIN membership_benefits b ON(b.tenant_id,b.offer_id)=(o.tenant_id,o.id)
    LEFT JOIN LATERAL (SELECT r.visit_id FROM membership_redemptions r WHERE r.tenant_id=m.tenant_id AND r.membership_id=m.id
      AND r.benefit_id=b.id AND r.period_start=${period} ORDER BY r.id LIMIT 1) used ON true
    WHERE m.tenant_id=$1 AND m.state='active' AND ${today} BETWEEN ${period} AND m.renews_on-1 AND b.included_quantity>0
    ON CONFLICT(tenant_id,membership_id,benefit_id,period_start) DO NOTHING`,
      [t],
    )
  ).rowCount;
}

export async function membershipWorkspaceOverview(db: PoolClient, c: JobContext, input?: { state?: string }) {
  if (membershipAccess(c, 'read').scope !== 'all') forbidden();
  const t = c.actor.tenantId;
  const enrollments = (
    await db.query(
      `SELECT m.id,m.client_id "clientId",cl.display_name "clientName",o.name,
    m.state,m.auto_renew "autoRenew",m.renews_on::text "renewsOn",m.past_due_since::text "pastDueSince"
    FROM service_memberships m JOIN clients cl ON (cl.tenant_id,cl.id)=(m.tenant_id,m.client_id)
    JOIN membership_offers o ON (o.tenant_id,o.id)=(m.tenant_id,m.offer_id)
    WHERE m.tenant_id=$1 ORDER BY m.past_due_since NULLS LAST,cl.display_name,m.id`,
      [t],
    )
  ).rows;
  const summary = (
    await db.query(
      `SELECT n.currency,round(coalesce(sum(o.fee_minor /
    nullif(extract(year FROM o.renewal_period)*12+extract(month FROM o.renewal_period)
      +extract(day FROM o.renewal_period)/30,0)),0))::text "mrrMinor",
    round(coalesce(sum(12*o.fee_minor::numeric / nullif(extract(year FROM o.renewal_period)*12+
      extract(month FROM o.renewal_period)+extract(day FROM o.renewal_period)/30,0)),0))::text "arrMinor"
    FROM tenants n LEFT JOIN service_memberships m ON m.tenant_id=n.id AND m.state='active' AND m.auto_renew
    LEFT JOIN membership_offers o ON(o.tenant_id,o.id)=(m.tenant_id,m.offer_id) WHERE n.id=$1 GROUP BY n.currency`,
      [t],
    )
  ).rows[0];
  return {
    ...summary,
    offers: await membershipOffers(db, t, false),
    enrollments: enrollments.filter((m) => !input?.state || m.state === input.state),
    pastDue: enrollments.filter((m) => m.state === 'past_due'),
  };
}
