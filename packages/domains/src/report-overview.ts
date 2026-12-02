import type { PoolClient } from 'pg';
import type { TrustedPolicyContext } from '../../policy/src/index.ts';
import { buildScopedReportSource, reportCatalog, type ReportInput } from './reporting.ts';
import { TeamError } from './team.ts';

type Period = 'week' | 'month' | 'year';
export async function reportOverview(db: PoolClient, policy: TrustedPolicyContext, period: Period) {
  if (!['week', 'month', 'year'].includes(period))
    throw new TeamError('INVALID_INPUT', 'Unknown report period.');
  const datasets = await reportCatalog(db, policy);
  if (!datasets.length) throw new TeamError('FORBIDDEN', 'Reports are unavailable.');
  const {
    rows: [bounds],
  } = await db.query(
    `WITH account AS (SELECT ($2::timestamptz AT TIME ZONE timezone)::date today,
    week_start,currency FROM tenants WHERE id=$1)
    SELECT (CASE $3 WHEN 'week' THEN today-((extract(isodow FROM today)::int-week_start+7)%7)
      WHEN 'month' THEN (date_trunc('month',today)-interval '1 month')::date ELSE date_trunc('year',today)::date END)::text AS first,
      (CASE WHEN $3='month' THEN date_trunc('month',today)::date-1 ELSE today END)::text AS last,currency FROM account`,
    [policy.account.id, policy.asOf, period],
  );
  async function select(
    dataset: string,
    columns: string[],
    aggregate: string,
    options: Partial<ReportInput> = {},
  ) {
    const allowed = datasets.find((d) => d.key === dataset);
    if (!allowed || !columns.every((c) => allowed.columns.includes(c))) return null;
    const source = await buildScopedReportSource(db, policy, {
      dataset,
      columns,
      from: bounds.first,
      to: bounds.last,
      ...options,
    });
    return (await db.query(aggregate.replace('SOURCE', source.sql), source.values)).rows;
  }
  const unit = period === 'year' ? 'month' : period === 'month' ? 'week' : 'day';
  const revenue = await select(
    'invoices',
    ['currency', 'date', 'amountMinor', 'taxMinor', 'status'],
    `
    SELECT currency,date_trunc('${unit}',date::date)::date::text AS bucket,count(*)::int AS invoices,
      sum("amountMinor"::numeric-"taxMinor"::numeric)::text AS minor FROM (SOURCE) s
      WHERE status IN ('issued','paid','written_off') GROUP BY currency,bucket ORDER BY bucket,currency`,
  );
  const jobCount = async (dataset: string) =>
    (
      await select(dataset, ['id'], 'SELECT count(*)::int n FROM (SOURCE) s', {
        dateBasis: 'closed',
        status: 'closed',
      })
    )?.[0].n;
  const one = await jobCount('one-off-jobs'),
    recurring = await jobCount('recurring-jobs');
  const newClients = { status: 'client', dateBasis: 'converted' };
  const clients = await select('clients', ['id'], 'SELECT count(*)::int n FROM (SOURCE) s', newClients);
  const sources = await select(
    'lead-sources',
    ['label', 'leadCount'],
    'SELECT label,sum("leadCount")::int AS n FROM (SOURCE) s GROUP BY label ORDER BY n DESC,label',
    newClients,
  );
  const services = await select(
    'products-services',
    ['label', 'currency', 'amountMinor'],
    'SELECT label,currency,"amountMinor" AS minor FROM (SOURCE) s ORDER BY currency,"amountMinor"::numeric DESC,label',
    { status: 'invoiced' },
  );
  return {
    ...bounds,
    unit,
    revenue,
    jobs: one != null && recurring != null ? one + recurring : null,
    clients: clients?.[0].n ?? null,
    sources,
    services,
  };
}
