import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type {
  CustomReportPlan,
  CustomReportSchema,
  ReportOutput,
} from '../../contracts/src/custom-reports.ts';
import { authorizeNamed, authorize } from '../../policy/src/index.ts';
import type { PolicyDecision, TrustedPolicyContext } from '../../policy/src/types.ts';
import { buildScopedReportSource, reportCatalog, reportSourcePermissions } from './reporting.ts';
import { reportDatasets } from './report-datasets.ts';
import { WorkError } from './workforce-access.ts';
const deny = (): never => { throw new WorkError('FORBIDDEN', 'Custom reports require access to the report builder and its source records.'); };
import { grantedScope } from '../../policy/src/facts.ts';
import { validateReportPlan } from './custom-report-plan.ts';
type Proof = Extract<PolicyDecision, { allowed: true }>;
type Column = ReportOutput['columns'][number];
export async function accessibleReportSchema(
  db: PoolClient,
  p: TrustedPolicyContext,
): Promise<CustomReportSchema[]> {
  const list = await reportCatalog(db, p);
  return list.map((d) => ({
    key: d.key,
    label: d.label,
    columns: d.columns,
    monetary: ['amountMinor', ...(reportDatasets.find((r) => r.key === d.key)?.monetary ?? [])].filter((x) =>
      d.columns.includes(x),
    ),
  }));
}
function permit(
  db: PoolClient,
  p: TrustedPolicyContext,
  key: string,
  feature: string,
  proofs: Proof[],
  write: boolean,
) {
  const ctx = {
    ...p,
    transaction: db,
    evidence: {
      ...p.evidence,
      requiredChecks: proofs.map((x) => ({
        kind: 'source' as const,
        featureId: x.featureId,
        targetId: x.targetId,
      })),
      nestedChecks: proofs.map((decision) => ({ kind: 'source' as const, decision })),
    },
  };
  const req = {
    featureId: feature,
    target: { id: key, tenantId: p.account.id },
    surface: 'api' as const,
    operation: write ? ('write' as const) : ('read' as const),
  };
  const verdict = write ? authorize(ctx, req) : authorizeNamed(ctx, 'readCustomReport.' + feature, req);
  if (!verdict.allowed) deny();
}
const identifier = (s: string) => '"' + s + '"'; // All source column names passed here come from validated catalog membership.
export async function compileCustomReport(
  db: PoolClient,
  p: TrustedPolicyContext,
  plan: CustomReportPlan,
  key: string,
  feature: string,
  write: boolean,
) {
  const provenance: { dataset: string; sql: string; values: unknown[] }[] = [];
  const schema = await accessibleReportSchema(db, p);
  plan = validateReportPlan(plan, schema);
  const values: unknown[] = [],
    sqlParts: string[] = [],
    proofs: Proof[] = [],
    cols: Column[] = [],
    rollups: string[] = [];
  const bind = (v: unknown) => {
    values.push(v);
    return '$' + values.length;
  };
  const groups = [...plan.groupBy];
  if (groups.includes('clientName') && !groups.includes('clientId')) groups.push('clientId');
  let metricIndex = 0;
  for (const [i, s] of plan.series.entries()) {
    const dims = schema.find((x) => x.key === s.dataset)!;
    const actual = (g: string) => (['month', 'week', 'year'].includes(g) ? 'date' : g);
    const selected = new Set([
      'id',
      ...groups.map(actual),
      ...plan.columns,
      ...s.filters.map((f) => f.column),
      ...s.metrics.map((m) => m.column),
    ]);
    const src = await buildScopedReportSource(db, p, {
      dataset: s.dataset,
      columns: [...selected],
      from: plan.from,
      to: plan.to,
    });
    if (src.recordScoped && !provenance.some((source) => source.dataset === s.dataset))
      provenance.push({ dataset: s.dataset, sql: src.provenanceSql, values: src.provenanceValues });
    for (const d of src.proofs) {
      if (!d.allowed) return deny();
      proofs.push(d);
    }
    const offset = values.length;
    const shifted = src.sql.replace(/\$(\d+)\b/g, (_, n) => '$' + (Number(n) + offset));
    values.push(...src.values);
    const filters = s.filters.map((f) => {
      const name = identifier(f.column),
        v = bind(f.value);
      if (f.test === 'contains') return 'strpos(lower(' + name + '::text),lower(' + v + '::text))>0';
      const cast = dims.monetary.includes(f.column) ? '::numeric' : f.column === 'date' ? '::date' : '::text';
      return (
        name +
        cast +
        ({ equals: '=', gte: '>=', lte: '<=', gt: '>', lt: '<', neq: '<>' } as const)[f.test] +
        v +
        cast
      );
    });
    const cte = 'source' + i;
    sqlParts.push(
      cte +
        ' AS (SELECT * FROM (' +
        shifted +
        ') allowed' +
        (filters.length ? ' WHERE ' + filters.join(' AND ') : '') +
        ')',
    );
    if (plan.kind === 'table') {
      const projections = plan.columns.map((col, n) => {
        cols.push({ key: 'v' + n, label: col, kind: dims.monetary.includes(col) ? 'money' : 'text' });
        return identifier(col) + '::text AS v' + n;
      });
      sqlParts.push('output AS (SELECT ' + projections.join(',') + ',id::text AS stable FROM ' + cte + ')');
      continue;
    }
    const dimFields = groups.map((g, n) => {
      if (i === 0) cols.push({ key: 'g' + n, label: g, kind: 'text' });
      const name = identifier(actual(g)),
        v = actual(g) !== g ? "date_trunc('" + g + "'," + name + '::date)::date::text' : name + '::text';
      return v + ' AS g' + n;
    });
    const aggregates = s.metrics.map((m) => {
      const col = identifier(m.column),
        a = m.aggregate;
      const value =
        a === 'count'
          ? 'count(' + col + ')'
          : a === 'distinct'
            ? 'count(DISTINCT ' + col + ')'
            : a === 'mean'
              ? 'round(avg(' + col + '::numeric),2)'
              : a === 'sum'
                ? 'sum(' + col + '::numeric)'
                : a + '(' + col + (dims.monetary.includes(m.column) ? '::numeric' : '') + ')';
      const k = 'm' + metricIndex++;
      cols.push({
        key: k,
        label: dims.label + ' ' + a + ' ' + m.column,
        kind: dims.monetary.includes(m.column) && a !== 'distinct' && a !== 'count' ? 'money' : 'number',
      });
      return value + '::text AS ' + k;
    });
    const row = 'rollup' + i;
    sqlParts.push(
      row +
        ' AS (SELECT ' +
        [...dimFields, ...aggregates].join(',') +
        ' FROM ' +
        cte +
        (groups.length ? ' GROUP BY ' + groups.map((_, n) => 'g' + n).join(',') : '') +
        ')',
    );
    rollups.push(row);
  }
  permit(db, p, key, feature, proofs, write);
  if (plan.kind === 'summary') {
    // Each source contributes one row per dimension tuple before any combination. Distinct jobs/invoices never multiply.
    const metrics = cols.filter((c) => c.key.startsWith('m'));
    const dim = groups.map((_, i) => 'g' + i);
    let seen = 0;
    const unions = rollups.map((r, i) => {
      const start = seen;
      seen += plan.series[i].metrics.length;
      const mapped = metrics.map((m, n) => (n >= start && n < seen ? m.key : 'NULL::text AS ' + m.key));
      return 'SELECT ' + [...dim, ...mapped].join(',') + ' FROM ' + r;
    });
    const outer = [...dim, ...metrics.map((m) => 'max(' + m.key + ') AS ' + m.key)];
    sqlParts.push(
      'output AS (SELECT ' +
        outer.join(',') +
        ' FROM (' +
        unions.join(' UNION ALL ') +
        ') merged' +
        (dim.length ? ' GROUP BY ' + dim.join(',') : '') +
        ')',
    );
  }
  const sql =
    'WITH ' +
    sqlParts.join(', ') +
    ' SELECT ' +
    cols.map((c) => c.key).join(', ') +
    ',count(*) OVER()::text AS "__count" FROM output ORDER BY ' +
    (plan.kind === 'table'
      ? 'stable'
      : groups.length
        ? groups.map((_, n) => 'g' + n + ' NULLS LAST').join(',')
        : '1') +
    ' LIMIT 5000';
  const scopes = proofs
    .map((d) => [
      d.featureId,
      d.targetId,
      d.scope,
      d.scope === 'all' ? null : [d.principalId, d.filter.crewIds],
    ])
    .sort();
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        plan,
        scopes,
        cols,
        reportScope: grantedScope(p.grants, 'reports', 'read'),
        reportSubject: grantedScope(p.grants, 'reports', 'read') === 'all' ? null : p.principal.memberId,
      }),
    )
    .digest('hex');
  return { sql, values, columns: cols, plan, scopeDigest: digest, provenance };
}
export function canReadCustomReports(db: PoolClient, p: TrustedPolicyContext) {
  return reportDatasets.some(d => {
    try {
      const { proofs } = reportSourcePermissions(db, p, d);
      permit(db, p, p.account.id, 'OPS119', proofs, false);
      return true;
    } catch (e) {
      if ((e as {code?: string}).code === 'FORBIDDEN') return false;
      throw e;
    }
  });
}
export async function checkCustomCatalog(db: PoolClient, p: TrustedPolicyContext) {
  if (!canReadCustomReports(db, p)) deny();
  return accessibleReportSchema(db, p);
}
