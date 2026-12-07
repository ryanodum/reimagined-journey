import type { PoolClient } from 'pg';
export interface DiscountRule {
  membershipId: string;
  name: string;
  fixedMinor: string;
  rates: Record<string, number>;
  eligibleIds: string[];
}
export async function computeActiveMemberDiscount(
  db: PoolClient,
  t: string,
  client: string,
  lines: { id: string; catalogItemId?: string | null }[],
  currency: string,
) {
  const rules: DiscountRule[] = [];
  const offers = (
    await db.query(
      `SELECT m.id,o.currency,o.name,o.discount_mode,o.discount_bps,o.discount_fixed_minor,o.discount_category_id,
    coalesce((SELECT jsonb_object_agg(s.catalog_item_id,b.discount_basis_points) FROM membership_benefits b
      JOIN services s ON (s.tenant_id,s.id)=(b.tenant_id,b.service_id) WHERE b.tenant_id=o.tenant_id AND b.offer_id=o.id),'{}') benefits
    FROM service_memberships m JOIN membership_offers o ON(o.tenant_id,o.id)=(m.tenant_id,m.offer_id)
    JOIN tenants n ON n.id=m.tenant_id WHERE m.tenant_id=$1 AND m.client_id=$2 AND m.state='active'
    AND (now() AT TIME ZONE n.timezone)::date >=m.starts_on AND (now() AT TIME ZONE n.timezone)::date<m.renews_on ORDER BY m.id`,
      [t, client],
    )
  ).rows;
  if (!offers.length) return rules;
  const categories = new Map(
    (
      await db.query('SELECT id,category_id FROM catalog_items WHERE tenant_id=$1 AND id=ANY($2::uuid[])', [
        t,
        lines.map((l) => l.catalogItemId).filter(Boolean),
      ])
    ).rows.map((r) => [r.id, r.category_id]),
  );
  for (const o of offers) {
    const rates: Record<string, number> = {},
      eligibleIds: string[] = [];
    for (const l of lines) {
      const eligible = !o.discount_category_id || categories.get(l.catalogItemId) === o.discount_category_id;
      if (eligible) eligibleIds.push(l.id);
      rates[l.id] = Math.max(eligible ? o.discount_bps : 0, o.benefits[l.catalogItemId ?? ''] ?? 0);
    }
    rules.push({ membershipId: o.id, name: o.name, fixedMinor: o.currency === currency ? o.discount_fixed_minor : '0', rates, eligibleIds });
  }
  return rules;
}
