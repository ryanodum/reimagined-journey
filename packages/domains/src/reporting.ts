import type { PoolClient } from 'pg';
import {
  authorize,
  authorizeNamed,
  type TrustedPolicyContext,
  type PolicyDecision
} from '../../policy/src/index.ts';
import { grantedScope } from '../../policy/src/facts.ts';
import { readsProfitFlags } from './workforce-costs.ts';
import { reportDatasets, type ReportDataset } from './report-datasets.ts';
import { fieldsForReport, projectReportFields, reportFieldDefinitions } from './report-custom-fields.ts';
import { TeamError } from './team.ts';

export interface ReportInput {
  dataset: string;
  format?: 'csv' | 'pdf';
  from?: string | null;
  to?: string | null;
  clientId?: string | null;
  status?: string | null;
  workerId?: string | null;
  jobId?: string | null;
  accountingCode?: string | null;
  dateBasis?: string | null;
  checklistId?: string | null;
  questionIds?: string[] | null;
  columns?: string[] | null;
  limit?: number | null;
  offset?: number | null;
  includeAccountBenchmark?: boolean | null;
}
const base = ['id', 'clientId', 'clientName', 'label', 'date', 'status', 'currency', 'amountMinor'];
function deny(): never {
  throw new TeamError('FORBIDDEN', 'Your permissions do not include the source records for this report.');
}
function bad(s: string): never {
  throw new TeamError('INVALID_INPUT', s);
}
function auth(db: PoolClient, p: TrustedPolicyContext, d: ReportDataset) {
  const ctx = { ...p, transaction: db };
  const proofs: Extract<PolicyDecision, { allowed: true }>[] = [];
  for (const resource of d.resources) {
    const featureId = 'OPS001';
    const decision = authorizeNamed(ctx, 'reportSource.' + resource, {
      featureId,
      operation: 'read',
      surface: 'api',
      target: { tenantId: p.account.id, id: d.key + '/' + resource, collection: true }
    });
    if (!decision.allowed) deny();
    // Catalog reports combine several source objects. A narrower source can be used only
    // when a verified per-record scope expression is available for this dataset.
    const scope = grantedScope(
      ctx.grants,
      resource === 'waypoints' ? 'timesheets' : resource,
      resource === 'checklists' ? 'complete' : 'read'
    );
    if (
      scope !== 'all' &&
      !(
        ['jobs', 'clients', 'schedule'].includes(resource) &&
        ['one-off-jobs', 'recurring-jobs', 'visits'].includes(d.key)
      )
    )
      deny();
    proofs.push(decision);
  }
  const bound = {
    ...ctx,
    evidence: {
      ...ctx.evidence,
      requiredChecks: proofs.map((x) => ({
        kind: 'source' as const,
        featureId: x.featureId,
        targetId: x.targetId!
      })),
      nestedChecks: proofs.map((x) => ({ kind: 'source' as const, decision: x }))
    }
  };
  const report = authorize(bound, {
    featureId: d.feature,
    operation: 'read',
    surface: 'api',
    target: { id: d.key, tenantId: p.account.id, collection: true }
  });
  if (!report.allowed) deny();
  const reportScope = grantedScope(ctx.grants, 'reports', 'read');
  if (reportScope !== 'all' && !['one-off-jobs', 'recurring-jobs', 'visits'].includes(d.key)) deny();
  return { proofs, reportScope, report };
}
function available(p: TrustedPolicyContext, d: ReportDataset) {
  const price = grantedScope(p.grants, 'pricing', 'read') === 'all';
  const cost =
    price &&
    grantedScope(p.grants, 'margin', 'read') === 'all' &&
    ['Grow', 'Plus', 'Solo', 'Crew'].includes(
      String(
        p.account.subscription?.plan === 'Custom'
          ? p.account.subscription.customAgreement?.basePlan
          : p.account.subscription?.plan
      )
    );
  return base
    .concat(d.extras, d.aggregateColumns ?? [])
    .filter(
      (k) =>
        (k !== 'trackedCalls' || grantedScope(p.grants, 'voip', 'read') === 'all') &&
        !(['amountMinor', ...d.monetary].includes(k) && !price) &&
        !(!cost && d.costs.includes(k)) &&
        (k !== 'belowThreshold' || readsProfitFlags(p)),
    );
}
// The tool directory uses the same record and column decisions as report execution.
export function reportSourcePermissions(db: PoolClient, p: TrustedPolicyContext, d: ReportDataset) {
  return { ...auth(db, p, d), columns: available(p, d) };
}
export async function reportCatalog(db: PoolClient, p: TrustedPolicyContext) {
  const list = [];
  const definitions = await reportFieldDefinitions(db,p);
  for (const d of reportDatasets) {
    try {
      auth(db, p, d);
    } catch (e) {
      if (e instanceof TeamError && e.code === 'FORBIDDEN') continue;
      throw e;
    }
    const customFields=fieldsForReport(d.key,p,definitions);
    list.push({
      customFields,
      key: d.key,
      label: d.label,
      columns: [...available(p, d),...customFields.map(f=>f.key)],
      dateBases: Object.keys(d.dateBases),
      canExport: !!grantedScope(p.grants, 'reports', 'export')
    });
  }
  return list;
}
function day(s: string | null | undefined) {
  if (s == null) return null;
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(s) ||
    Number.isNaN(Date.parse(s)) ||
    new Date(s).toISOString().slice(0, 10) !== s
  )
    bad('Use an ISO calendar date.');
  return s;
}
function quote(col: string) {
  return '"' + col + '"';
}
function rowscope(d: ReportDataset, p: TrustedPolicyContext, reportScope: string | undefined) {
  const guards: string[] = [];
  for (const [resource, scope] of [
    ...d.resources.map((r) => [r, grantedScope(p.grants, r, 'read')] as const),
    ['reports', reportScope] as const
  ]) {
    if (scope === 'all' || !scope) continue;
    if (!['one-off-jobs', 'recurring-jobs', 'visits'].includes(d.key)) deny();
    const job = `EXISTS(SELECT FROM fsm.job_access a WHERE a.tenant_id=$1 AND a.id=raw."jobId" AND (a.owner_id=$7::uuid ${scope === 'own' ? '' : 'OR $7::uuid=ANY(a.member_ids)'} ${scope === 'crew' ? 'OR a.crew_ids && ARRAY(SELECT crew_id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND member_id=$7)' : ''}))`;
    if (resource === 'clients') {
      guards.push(
        `(c.created_by=$7::uuid ${scope === 'own' ? '' : `OR EXISTS(SELECT FROM jobs cj JOIN fsm.job_access ca ON(ca.tenant_id,ca.id)=(cj.tenant_id,cj.id) WHERE cj.tenant_id=$1 AND cj.client_id=c.id AND ($7::uuid=ANY(ca.member_ids) ${scope === 'crew' ? 'OR ca.crew_ids && ARRAY(SELECT crew_id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND member_id=$7)' : ''}))`})`
      );
    } else if (resource === 'schedule') {
      guards.push(
        `EXISTS(SELECT FROM visits v JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id) WHERE v.tenant_id=$1 AND v.id=raw.id AND (s.created_by=$7::uuid ${scope === 'own' ? '' : `OR EXISTS(SELECT FROM schedule_assignments a WHERE a.tenant_id=$1 AND a.schedule_item_id=s.id AND a.member_id=$7)`} ${scope === 'crew' ? `OR EXISTS(SELECT FROM schedule_crews sc JOIN fsm.current_crew_memberships cm ON(cm.tenant_id,cm.crew_id)=(sc.tenant_id,sc.crew_id) WHERE sc.tenant_id=$1 AND sc.schedule_item_id=s.id AND cm.member_id=$7)` : ''}))`
      );
    } else guards.push(job);
  }
  return guards.length ? ' AND ' + guards.join(' AND ') : '';
}
const validId = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export interface QuestionColumn {id: string; heading: string}
export async function checklistReportChoices(db: PoolClient,p: TrustedPolicyContext, template?: string|null) {
  auth(db,p,reportDatasets.find(d=>d.key==='checklist-responses')!);
  if (template && !validId.test(template)) bad('Choose a valid checklist.');
  const templates=(await db.query<{id:string; name:string}>('SELECT id,name FROM checklist_templates WHERE tenant_id=$1 ORDER BY name,id',[p.account.id])).rows;
  if (!template) return {templates,questions:[] as QuestionColumn[]};
  if (!templates.some(t=>t.id===template)) bad('This checklist is unavailable.');
  const questions=(await db.query<QuestionColumn>(
    `SELECT q.id,q.prompt||' (v'||v.revision||', Q'||(q.position+1)||')' AS heading
     FROM checklist_versions v JOIN checklist_questions q ON(q.tenant_id,q.version_id)=(v.tenant_id,v.id)
     WHERE v.tenant_id=$1 AND v.template_id=$2 ORDER BY v.revision,q.position,q.id`,[p.account.id,template])).rows;
  return {templates,questions};
}
export async function buildScopedReportSource(db: PoolClient, p: TrustedPolicyContext, input: ReportInput) {
  const d = reportDatasets.find((x) => x.key === input.dataset);
  if (!d) bad('Unknown report.');
  const { proofs, reportScope, report } = auth(db, p, d);
  const columns = input.columns ?? available(p, d);
  const customFields=columns.some(c=>c.startsWith('cf')) ? fieldsForReport(d.key,p,await reportFieldDefinitions(db,p)).filter(f=>columns.includes(f.key)) : [];
  const approvedColumns=[...available(p,d), ...customFields.map(f=>f.key)];
  if (
    !columns.length ||
    new Set(columns).size !== columns.length ||
    columns.some((k) => !approvedColumns.includes(k))
  )
    bad('Select visible report columns.');
  const dateKey = input.dateBasis ?? Object.keys(d.dateBases)[0];
  if (!Object.hasOwn(d.dateBases, dateKey)) bad('Invalid date basis.');
  const date = d.dateBases[dateKey],
    from = day(input.from),
    to = day(input.to);
  if (from && to && from > to) bad('The start date must precede the end date.');
  if (input.clientId && !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.clientId))
    bad('Invalid client ID.');
  const selectedIds=input.questionIds ?? [];
  if ((input.checklistId || selectedIds.length) && (d.key!=='checklist-responses' || !input.checklistId)) bad('Choose a checklist before selecting fields.');
  let questionColumns: QuestionColumn[]=[];
  if (input.checklistId){
    const choices=await checklistReportChoices(db,p,input.checklistId);
    const ids=new Set(selectedIds);
    questionColumns=choices.questions.filter(q=>ids.has(q.id));
    if(questionColumns.length!==selectedIds.length) bad('Select distinct questions from the chosen checklist.');
  }
  const extra = d.extras.map((k) => selectedIds.length && k==='answers'
    ? `coalesce((SELECT jsonb_object_agg(key,value) FROM jsonb_each(raw.answers) WHERE key=ANY($9::text[])),'{}') answers`
    : 'raw.' + quote(k));
  const values: unknown[] = [
    p.account.id,
    from,
    to,
    input.clientId || null,
    input.status?.trim() || null,
    null,
    p.principal.memberId
  ];
  if(input.checklistId) values.push(input.checklistId);
  if(selectedIds.length) values.push(selectedIds);
  const expensePredicates: string[] = [];
  for (const field of ['workerId', 'jobId', 'accountingCode'] as const) {
    const value = input[field];
    if (!value) continue;
    if (d.key !== 'expenses') bad('These filters apply only to expense reports.');
    const isCode = field === 'accountingCode';
    if (isCode ? value.length > 200 : !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value))
      bad('Invalid expense filter.');
    values.push(value);
    expensePredicates.push(` AND raw."${field}"=$${values.length}::${isCode ? 'text' : 'uuid'}`);
  }
  // Typed placeholders remain present even when the current member has account-wide grants.
  const recordAccess = rowscope(d, p, reportScope);
  const sourceSql = input.clientId && d.clientSql ? d.clientSql : d.sql;
  const callScope =
    d.key === 'lead-sources' &&
    (grantedScope(p.grants, 'voip', 'read') !== 'all' || !input.columns?.includes('trackedCalls'))
      ? ' AND raw."leadCount">0'
      : '';
  const filtered = `SELECT raw.id,raw.client_id AS "clientId",c.display_name AS "clientName",raw.label,raw.${date}::text date,raw.status,raw.currency,raw.amount_minor::text AS "amountMinor"${extra.length ? ', ' + extra.join(', ') : ''} FROM (${sourceSql}) raw LEFT JOIN clients c ON c.tenant_id=$1 AND c.id=raw.client_id
 WHERE ($2::date IS NULL OR raw.${date}>=$2) AND ($3::date IS NULL OR raw.${date}<=$3) AND ($4::uuid IS NULL OR raw.client_id=$4) AND ($5::text IS NULL OR lower(raw.status::text)=lower($5)) AND $6::text IS NULL AND $7::uuid IS NOT NULL ${recordAccess}${callScope}${expensePredicates.join('')} ${input.checklistId ? 'AND raw."templateId"=$8::uuid' : ''}`;
  let relation = filtered;
  if (d.aggregate) {
    const kind = d.aggregate;
    const detail =
      kind === 'source'
        ? ',sum("leadCount")::int AS "leadCount",sum("trackedCalls")::int AS "trackedCalls"'
        : kind === 'tax'
          ? ',sum("taxableMinor"::numeric)::text AS "taxableMinor",sum("unallocatedMinor"::numeric)::text AS "unallocatedMinor"'
          : kind === 'products'
            ? ',sum(quantity::numeric)::text AS quantity'
            : kind === 'team'
              ? `,sum(seconds::numeric)::text AS seconds,sum(visits)::int AS visits,
                coalesce(sum(seconds::numeric) FILTER(WHERE status<>'general_time'),0)::text AS "jobSeconds",
                coalesce(sum(seconds::numeric) FILTER(WHERE status='general_time'),0)::text AS "generalSeconds",
                round(sum("amountMinor"::numeric)*3600/nullif(sum(seconds::numeric) FILTER(WHERE status<>'general_time'),0))::text AS "revenuePerJobHourMinor",
                round(sum("amountMinor"::numeric)*3600/nullif(sum(seconds::numeric),0))::text AS "revenuePerTotalHourMinor"`
              : ',min("dueOn") AS "dueOn",max("daysOverdue") AS "daysOverdue"';
    const byClient = kind === 'aging' && d.key === 'aged-receivables',
      byStatus = ['tax', 'products', 'aging'].includes(kind);
    const label = kind === 'aging' ? (byClient ? '"clientName"' : 'status') : 'label';
    relation = `SELECT min(id::text) id,${byClient ? '"clientId"' : 'NULL::uuid'} "clientId",${byClient ? '"clientName"' : 'NULL::text'} "clientName",${label} label,max(date) date,${byStatus ? 'status' : "'summary'::text"} status,currency,sum("amountMinor"::numeric)::text "amountMinor"${detail} FROM (${filtered}) f GROUP BY ${[label, 'currency', ...(kind==='team'?['id']:[]), ...(byClient ? ['"clientId"'] : []), ...(byStatus && label !== 'status' ? ['status'] : [])].join(',')}`;
  }
  const provenanceValues=[...values];
  relation=projectReportFields(d.key,relation,customFields,values);
  const sql = `SELECT ${columns.map(quote).join(', ')} FROM (${relation}) report`;
  return { sql, values, columns, proofs, report, customFields, questionColumns, recordScoped: Boolean(recordAccess),
    provenanceValues,provenanceSql: `SELECT DISTINCT id FROM (${filtered}) permitted` };
}
export async function expenseFilterChoices(db: PoolClient, policy: TrustedPolicyContext) {
  await db.query("SET LOCAL statement_timeout = '15000ms'");
  const source = await buildScopedReportSource(db, policy, {
    dataset: 'expenses', columns: ['workerId', 'workerName', 'jobId', 'jobName', 'accountingCode']
  });
  return (await db.query(`WITH permitted AS (${source.sql})
    SELECT DISTINCT f.field, f.value, f.label FROM permitted p CROSS JOIN LATERAL (VALUES
      ('workerId',p."workerId"::text,p."workerName"),('jobId',p."jobId"::text,p."jobName"),
      ('accountingCode',p."accountingCode",p."accountingCode")) f(field,value,label)
    WHERE f.value IS NOT NULL ORDER BY f.field,f.label,f.value`, source.values)).rows;
}
export async function runReport(db: PoolClient, p: TrustedPolicyContext, input: ReportInput) {
  const d = reportDatasets.find((x) => x.key === input.dataset);
  if (!d) bad('Unknown report.');
  auth(db, p, d);
  const columns = input.columns ?? available(p, d),
    availableCols = [...available(p,d), ...columns.filter(k=>k.startsWith('cf'))];
  if (
    !columns.length ||
    columns.some((k) => !availableCols.includes(k)) ||
    new Set(columns).size !== columns.length
  )
    bad('Select visible report columns.');
  const limit = input.limit ?? 50,
    offset = input.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500 || !Number.isInteger(offset) || offset < 0)
    bad('Choose a page of 1 to 500 rows.');
  const money = availableCols.includes('amountMinor');
  const metrics = ['currency', ...(d.hasVoidRows ? ['status'] : []), ...(money ? ['amountMinor'] : []),
    ...(d.key === 'quote-conversion' ? ['sentAt', 'convertedAt'] : [])];
  // Only materialize fields used by the page, its deterministic ordering or its KPIs.
  const populationColumns = [...new Set([...columns, 'date', 'id', 'label', ...metrics])];
  async function roll(benchmark: boolean) {
    const source = await buildScopedReportSource(db, p, {
      ...input,
      clientId: benchmark ? null : input.clientId,
      status: benchmark ? null : input.status,
      jobId: benchmark ? null : input.jobId,
      workerId: benchmark ? null : input.workerId,
      accountingCode: benchmark ? null : input.accountingCode,
      columns: populationColumns
    });
    const quoteMetrics = input.dataset==='quote-conversion' ? `,
       count(*) FILTER(WHERE "sentAt" IS NOT NULL)::int AS "sentCount",
       count(*) FILTER(WHERE "sentAt" IS NOT NULL AND "convertedAt" IS NOT NULL)::int AS "sentAndConvertedCount",
       count(*) FILTER(WHERE "sentAt" IS NULL AND "convertedAt" IS NOT NULL)::int AS "unsentConvertedCount",
       coalesce(sum("amountMinor"::numeric) FILTER (WHERE "sentAt" IS NOT NULL),0)::text AS "sentMinor",
       coalesce(sum("amountMinor"::numeric) FILTER (WHERE "convertedAt" IS NOT NULL),0)::text AS "convertedMinor"` : '';
    const splitVoids = money && d?.hasVoidRows;
    const effective = splitVoids ? `coalesce(sum("amountMinor"::numeric) FILTER (WHERE status<>'void'),0)::text` :
      money ? 'sum("amountMinor"::numeric)::text' : 'NULL::text';
    const voidMetrics = splitVoids ? `,coalesce(sum("amountMinor"::numeric) FILTER (WHERE status='void'),0)::text AS "voidedMinor"` : '';
    const result = await db.query(
      `WITH population AS MATERIALIZED(${source.sql}),metrics AS(SELECT currency,count(*)::int count,${effective} AS "amountMinor"${voidMetrics}${quoteMetrics} FROM population GROUP BY currency),
 page AS(SELECT ${columns.map(quote).join(',')} FROM population ORDER BY date DESC NULLS LAST,id,label LIMIT $${source.values.length+1} OFFSET $${source.values.length+2})
 SELECT coalesce((SELECT jsonb_agg(to_jsonb(m) ORDER BY currency NULLS LAST) FROM metrics m),'[]') summary,(SELECT count(*)::int FROM population) AS "totalRows",
 coalesce((SELECT jsonb_agg(to_jsonb(p)) FROM page p),'[]') rows`,
      [...source.values, benchmark ? 0 : limit, offset]
    );
    return result.rows[0];
  }
  await db.query("SET LOCAL statement_timeout = '15000ms'");
  const data = await roll(false);
  const benchmark = input.includeAccountBenchmark ? (await roll(true)).summary : null;
  if (d.hasVoidRows && money) {
    const totals = (rows: {currency:string;amountMinor:string;voidedMinor:string}[]) =>
      rows.map(({currency,amountMinor,voidedMinor}) => ({currency,effectiveMinor:amountMinor,voidedMinor}));
    const summary = (rows: {currency:string;count:number;amountMinor:string}[]) =>
      rows.map(({currency,count,amountMinor}) => ({currency,count,amountMinor}));
    return {columns,...data,summary:summary(data.summary),financialTotals:totals(data.summary),
      benchmark:benchmark && summary(benchmark),benchmarkFinancialTotals:benchmark && totals(benchmark)};
  }
  return { columns, ...data, benchmark };
}
