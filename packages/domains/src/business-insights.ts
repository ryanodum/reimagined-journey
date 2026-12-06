import type { PoolClient } from 'pg';
import { authorize, type TrustedPolicyContext } from '../../policy/src/index.ts';
import { buildScopedReportSource, type ReportInput } from './reporting.ts';
import { reportDatasets } from './report-datasets.ts';
import { reportSourcePermissions } from './reporting.ts';
import { canReadCustomReports } from './custom-report-query.ts';
import { marketplaceAuthority } from './report-schedule-scope.ts';
import { TeamError } from './team.ts';
type Filters = Pick<ReportInput, 'from' | 'to' | 'clientId' | 'status'>;
function scope(
  p: TrustedPolicyContext,
  db: PoolClient,
  featureId: string,
  source: Pick<Awaited<ReturnType<typeof buildScopedReportSource>>, 'proofs'>,
  write = false
) {
  const proofs = source.proofs;
  const requiredChecks = proofs.map((d) => ({
      kind: 'source' as const,
      featureId: d.featureId,
      targetId: d.targetId!
    })),
    nestedChecks = proofs.map((d) => ({ kind: 'source' as const, decision: d }));
  if (
    !authorize(
      { ...p, transaction: db, evidence: { ...p.evidence, requiredChecks, nestedChecks } },
      {
        featureId,
        operation: write ? 'write' : 'read',
        surface: 'api',
        target: { tenantId: p.account.id, id: featureId }
      }
    ).allowed
  )
    throw new TeamError('FORBIDDEN', 'Your role cannot access these business metrics.');
}
const invoiceColumns = ['id', 'currency', 'amountMinor', 'taxMinor', 'status'];
const cashColumns = ['currency', 'amountMinor', 'tipMinor', 'feeMinor'];
const activityDatasets = ['requests', 'quote-conversion', 'one-off-jobs', 'recurring-jobs'];
export function reportingTools(db: PoolClient, p: TrustedPolicyContext) {
  function permitted(check: () => boolean) {
    try { return check(); } catch (error) {
      if (error instanceof TeamError && error.code === 'FORBIDDEN') return false;
      throw error;
    }
  }
  function source(key: string, columns: string[], feature?: string) {
    const access = reportSourcePermissions(db, p, reportDatasets.find(d => d.key === key)!);
    if (feature) scope(p, db, feature, access);
    return columns.every(column => access.columns.includes(column));
  }
  return {
    insights: permitted(() => source('invoices', invoiceColumns, 'OPS116') &&
      source('payment-transactions', cashColumns) && activityDatasets.every(key => source(key, ['id']))),
    geography: permitted(() => source('invoices', invoiceColumns, 'OPS117')),
    schedules: permitted(() => marketplaceAuthority(db, p, false).allowed),
    custom: canReadCustomReports(db, p),
  };
}
export async function businessInsights(db: PoolClient, p: TrustedPolicyContext, input: Filters) {
  const invoice = await buildScopedReportSource(db, p, {
    ...input,
    dataset: 'invoices',
    columns: invoiceColumns
  });
  scope(p, db, 'OPS116', invoice);
  const financial = (
    await db.query(
      `SELECT currency,count(*)::int "issuedInvoices",sum("amountMinor"::numeric-"taxMinor"::numeric)::text "revenueMinor",sum("taxMinor"::numeric)::text "taxMinor" FROM (${invoice.sql}) q WHERE status NOT IN ('void','reverted','draft') GROUP BY currency ORDER BY currency`,
      invoice.values
    )
  ).rows;
  const cashSource = await buildScopedReportSource(db, p, {
    ...input,
    status: null,
    dataset: 'payment-transactions',
    columns: cashColumns
  });
  const cash = (
    await db.query(
      `SELECT currency,sum("amountMinor"::numeric)::text "principalMinor",sum("tipMinor"::numeric)::text "tipMinor",sum("feeMinor"::numeric)::text "feeMinor" FROM (${cashSource.sql}) p GROUP BY currency ORDER BY currency`,
      cashSource.values
    )
  ).rows;
  const activity: Record<string, number> = {};
  for (const dataset of activityDatasets) {
    const src = await buildScopedReportSource(db, p, { ...input, status: null, dataset, columns: ['id'] });
    activity[dataset] = (
      await db.query(`SELECT count(*)::int count FROM (${src.sql}) r`, src.values)
    ).rows[0].count;
  }
  return { financial, cash, activity };
}
export async function revenueHeatmap(db: PoolClient, p: TrustedPolicyContext, input: Filters) {
  const src = await buildScopedReportSource(db, p, {
    ...input,
    dataset: 'invoices',
    columns: invoiceColumns
  });
  scope(p, db, 'OPS117', src);
  return (
    await db.query(
      `WITH matching AS (${src.sql}), geocoded AS(
 SELECT r.currency,r."amountMinor"::numeric-r."taxMinor"::numeric revenue,p.country_code country,p.location::geometry pin,
 CASE WHEN p.country_code='CA' THEN left(upper(replace(p.postal_code,' ','')),3) WHEN p.country_code='US' THEN left(p.postal_code,5) ELSE upper(trim(p.postal_code)) END postal
 FROM matching r JOIN invoices i ON i.tenant_id=$1 AND i.id=r.id JOIN properties p ON(p.tenant_id,p.id)=(i.tenant_id,i.property_id) WHERE r.status NOT IN ('void','draft','reverted') AND nullif(trim(p.postal_code),'') IS NOT NULL),
 groups AS(SELECT country,postal,currency,sum(revenue)::text "revenueMinor",count(*)::int invoices,ST_Centroid(ST_Collect(pin)) centroid FROM geocoded GROUP BY country,postal,currency)
 SELECT g.country,g.postal,g.currency,g."revenueMinor",g.invoices,ST_X(coalesce(g.centroid,ST_Centroid(b.boundary))) longitude,ST_Y(coalesce(g.centroid,ST_Centroid(b.boundary))) latitude,ST_AsGeoJSON(b.boundary)::json boundary
 FROM groups g LEFT JOIN LATERAL(SELECT boundary FROM postal_boundaries WHERE country=g.country AND postal_group=g.postal ORDER BY vintage DESC LIMIT 1)b ON true ORDER BY g.country,g.postal,g.currency`,
      src.values
    )
  ).rows;
}
export async function setRevenueGoal(db: PoolClient, p: TrustedPolicyContext, year: number, minor: string) {
  if (
    !Number.isInteger(year) ||
    year < 1900 ||
    year > 9999 ||
    !/^\d{1,18}$/.test(minor) ||
    BigInt(minor) <= 0n
  )
    throw new TeamError('INVALID_INPUT', 'Enter a positive annual goal.');
  const s = await buildScopedReportSource(db, p, { dataset: 'invoices', columns: ['id'] });
  scope(p, db, 'OPS118', s, true);
  return (
    await db.query(
      `INSERT INTO revenue_goals(tenant_id,target_year,target_minor,currency,set_by) SELECT id,$2,$3,currency,$4 FROM tenants WHERE id=$1 ON CONFLICT(tenant_id,target_year) DO UPDATE SET target_minor=excluded.target_minor,set_by=excluded.set_by,currency=excluded.currency RETURNING target_year AS "year",target_minor::text "targetMinor",currency`,
      [p.account.id, year, minor, p.principal.memberId]
    )
  ).rows[0];
}
export async function readRevenueGoal(db: PoolClient, p: TrustedPolicyContext, year: number) {
  if (!Number.isInteger(year) || year < 1900 || year > 9999)
    throw new TeamError('INVALID_INPUT', 'Invalid goal year.');
  const s = await buildScopedReportSource(db, p, {
    dataset: 'invoices',
    columns: ['currency', 'amountMinor', 'taxMinor', 'status'],
    from: year + '-01-01',
    to: year + '-12-31'
  });
  scope(p, db, 'OPS116', s);
  return (
    (
      await db.query(
        `SELECT g.target_year AS "year",g.target_minor::text "targetMinor",g.currency,coalesce(sum(q."amountMinor"::numeric-q."taxMinor"::numeric),0)::text "achievedMinor" FROM revenue_goals g LEFT JOIN (${s.sql}) q ON q.currency=g.currency AND q.status NOT IN('void','draft','reverted') WHERE g.tenant_id=$1 AND g.target_year=$8 GROUP BY g.tenant_id,g.id`,
        [...s.values, year]
      )
    ).rows[0] ?? null
  );
}
