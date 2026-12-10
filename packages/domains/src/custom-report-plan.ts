import type {
  CustomReportPlan,
  CustomReportSchema,
  ReportFilter,
  ReportMetric,
} from '../../contracts/src/custom-reports.ts';
import { assistantTextRail, type AssistantProvider } from '../../connectors/src/assistant-llm.ts';
import { bad, day } from './workforce-access.ts';
import { recordAiUsageLog } from './ai-metering.ts';
function object(value: unknown, keys: string[]): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !keys.includes(k))
  )
    return bad('Unsupported report instruction.');
  return value as Record<string, unknown>;
}
function list(v: unknown, min: number, max: number): unknown[] {
  if (!Array.isArray(v) || v.length < min || v.length > max)
    return bad('Report exceeds the supported projection size.');
  return v;
}
function field(v: unknown, allowed: string[]): string {
  if (typeof v !== 'string' || !allowed.includes(v) || !/^[A-Za-z][A-Za-z0-9]*$/.test(v))
    return bad('Unknown or unavailable report column.');
  return v;
}
const periodGroups = ['month', 'week', 'year'];
export function validateReportPlan(value: unknown, catalog: CustomReportSchema[]): CustomReportPlan {
  const p = object(value, ['kind', 'series', 'groupBy', 'columns', 'chart', 'from', 'to']);
  if (p.kind !== 'table' && p.kind !== 'summary') return bad('Choose table or summary reporting.');
  const series = list(p.series, 1, 4).map((s) => {
    const item = object(s, ['dataset', 'metrics', 'filters']),
      schema = catalog.find((c) => c.key === item.dataset);
    if (!schema) return bad('Report source unavailable.');
    const metrics = list(item.metrics, 0, 8).map((x) => {
      const m = object(x, ['column', 'aggregate']),
        column = field(m.column, schema.columns);
      if (!['count', 'distinct', 'sum', 'mean', 'min', 'max'].includes(String(m.aggregate)))
        return bad('Unsupported aggregation.');
      if (
        ['sum', 'mean'].includes(String(m.aggregate)) &&
        !schema.monetary.includes(column) &&
        !['minutes', 'hours', 'jobs', 'quotes', 'quantity', 'count', 'durationMinutes', 'rating'].includes(
          column,
        )
      )
        return bad('A numeric field is required for this aggregation.');
      return { column, aggregate: m.aggregate as ReportMetric['aggregate'] };
    });
    if ((p.kind === 'summary' && !metrics.length) || (p.kind === 'table' && metrics.length))
      return bad('Table and summary projections require different measures.');
    const filters = list(item.filters, 0, 12).map((x) => {
      const f = object(x, ['column', 'test', 'value']),
        column = field(f.column, schema.columns);
      if (
        typeof f.value !== 'string' ||
        f.value.length > 400 ||
        f.value.includes('\0') ||
        !['equals', 'contains', 'gte', 'lte', 'gt', 'lt', 'neq'].includes(String(f.test))
      )
        return bad('Invalid report filter.');
      if (schema.monetary.includes(column) && !/^-?\d{1,18}$/.test(f.value))
        return bad('Money filters require minor currency units.');
      if (column === 'date' && f.test !== 'contains') day(f.value);
      return { column, test: f.test as ReportFilter['test'], value: f.value };
    });
    return { dataset: schema.key, metrics, filters };
  });
  if (new Set(series.map((s) => s.dataset)).size !== series.length)
    return bad('Each report source must be unique.');
  const schemas = series.map((s) => catalog.find((c) => c.key === s.dataset)!);
  const common = schemas[0].columns.filter((k) => schemas.every((s) => s.columns.includes(k)));
  const groupBy = list(p.groupBy, 0, 4).map((x) =>
    field(x, [...common, ...(common.includes('date') ? periodGroups : [])]),
  );
  if (new Set(groupBy).size !== groupBy.length) return bad('Duplicate grouping.');
  const columns = list(p.columns, p.kind === 'table' ? 1 : 0, 20).map((x) => field(x, common));
  if (
    (p.kind === 'table' && (series.length !== 1 || groupBy.length || p.chart !== 'table')) ||
    (p.kind === 'summary' && columns.length)
  )
    return bad('Invalid report layout.');
  if (!['bar', 'line', 'table'].includes(String(p.chart))) return bad('Choose a chart type.');
  if (p.chart !== 'table' && !groupBy.length) return bad('A chart needs a grouping.');
  if (
    p.kind === 'summary' &&
    series.some((s, i) =>
      s.metrics.some(
        (m) => schemas[i].monetary.includes(m.column) && !['count', 'distinct'].includes(m.aggregate),
      ),
    ) &&
    !groupBy.includes('currency')
  ) {
    if (!common.includes('currency')) return bad('A currency grouping is required.');
    groupBy.push('currency');
  }
  if (p.from !== undefined) day(p.from);
  if (p.to !== undefined) day(p.to);
  if (p.from && p.to && String(p.from) > String(p.to)) return bad('Start date follows end date.');
  return {
    kind: p.kind,
    series,
    columns,
    groupBy,
    chart: p.chart as CustomReportPlan['chart'],
    ...(p.from ? { from: String(p.from) } : {}),
    ...(p.to ? { to: String(p.to) } : {}),
  };
}
function localPlan(text: string, catalog: CustomReportSchema[], prior?: CustomReportPlan) {
  const q = text.toLowerCase(),
    aliases: Record<string, RegExp> = {
      invoices: /\binvoic|\brevenue|\bbillings/,
      clients: /\bclients?\b|\bcustomers?\b/,
      requests: /\brequests?\b|\binquiries\b/,
      visits: /\bvisits?\b/,
      quotes: /\bquotes?\b/,
      'one-off-jobs': /\bjobs?\b/,
      'recurring-jobs': /\brecurring (?:jobs|contracts)\b/,
      payments: /\bpayments?\b/,
    };
  const selected = catalog
    .filter(
      (s) =>
        (aliases[s.key]?.test(q) || q.includes(s.key.replaceAll('-', ' '))) &&
        !(
          s.key === 'clients' &&
          /\b(?:by|per|each)\s+(?:client|customer)\b/.test(q) &&
          Object.entries(aliases).some(([k, rx]) => k !== 'clients' && rx.test(q))
        ),
    )
    .slice(0, 4);
  const schemas = selected.length
    ? selected
    : prior
      ? prior.series.map((s) => catalog.find((c) => c.key === s.dataset)!).filter(Boolean)
      : [];
  if (!schemas.length) return bad('Name a report source, such as invoices or visits.');
  const common = schemas[0].columns.filter((k) => schemas.every((item) => item.columns.includes(k)));
  const groupText = q.match(
    /\b(?:by|per|each)\s+(.+?)(?:\s+(?:from|for|where|as|with|only|using)\s|[.;]|$)/,
  )?.[1];
  const grouping: string[] = [];
  if (groupText) {
    const words: Record<string, string[]> = {
      clientName: ['client', 'clients', 'customer', 'customers'],
      clientId: ['client id'],
      date: ['day', 'date'],
      status: ['status', 'state'],
      label: ['label', 'name'],
      currency: ['currency'],
      month: ['month', 'months'],
      week: ['week', 'weeks'],
      year: ['year', 'years'],
    };
    for (const k of [...common, ...(common.includes('date') ? ['month', 'week', 'year'] : [])]) {
      const spellings = words[k] ?? [k.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()];
      if (spellings.some((w) => new RegExp('\\b' + w + '\\b').test(groupText))) grouping.push(k);
    }
    if (!grouping.length)
      return bad('Choose a shared source field, client, status, or date interval to group by.');
  } else if (/\bmonthly\b/.test(q)) grouping.push('month');
  else if (/\bweekly\b/.test(q)) grouping.push('week');
  else if (/\b(?:yearly|annual)\b/.test(q)) grouping.push('year');
  else grouping.push(...(prior?.groupBy.filter((g) => g !== 'currency') ?? []));
  const count = /\bcount\b|\bnumber of\b|\bhow many\b/.test(q),
    average = /\b(?:average|mean)\b/.test(q),
    summary =
      schemas.length > 1 ||
      grouping.length > 0 ||
      count ||
      average ||
      /\b(?:revenue|total|sum|profit)\b/.test(q) ||
      prior?.kind === 'summary';
  const series = schemas.map((s) => {
    const old = prior?.series.find((x) => x.dataset === s.key);
    const clause =
      q
        .split(/\band\b|\bversus\b|,/)
        .find((part) => aliases[s.key]?.test(part) || part.includes(s.key.replaceAll('-', ' '))) ?? q;
    const countSource = /\bcount\b|\bnumber of\b|\bhow many\b/.test(clause);
    const moneyField = /\b(?:profit|margin)\b/.test(clause)
      ? s.monetary.find((k) => /profit|margin/i.test(k))
      : s.monetary.includes('amountMinor')
        ? 'amountMinor'
        : undefined;
    if (/\b(?:profit|margin)\b/.test(clause) && !moneyField)
      return bad('A permitted profit or margin column is needed for this request.');
    const unique =
      /\b(?:unique|distinct)\s+(?:clients?|customers?)\b/.test(clause) && s.columns.includes('clientId');
    const metric = unique
      ? { column: 'clientId', aggregate: 'distinct' }
      : moneyField && !countSource && !['clients', 'requests', 'visits'].includes(s.key)
        ? { column: moneyField, aggregate: average ? 'mean' : 'sum' }
        : { column: 'id', aggregate: 'count' };
    const literal = clause
      .match(
        /\b(?:status(?:\s+is)?|only|exclude)\s*[:=]?\s*["']?(paid|issued|draft|closed|completed|approved|archived|new)\b/i,
      )?.[1]
      ?.toLowerCase();
    const filters: ReportFilter[] = [...(old?.filters ?? [])];
    if (literal)
      filters.push({ column: 'status', test: /exclude\s/.test(clause) ? 'neq' : 'equals', value: literal });
    const amount = clause.match(
      /\b(over|above|more than|at least|under|below|less than|at most|equal to)\s*\$?([\d,]+(?:\.\d{1,2})?)/,
    );
    if (amount && s.monetary.includes('amountMinor')) {
      const [major, minor = ''] = amount[2].replaceAll(',', '').split('.');
      const compare = (
        {
          over: 'gt',
          above: 'gt',
          'more than': 'gt',
          'at least': 'gte',
          under: 'lt',
          below: 'lt',
          'less than': 'lt',
          'at most': 'lte',
          'equal to': 'equals',
        } as Record<string, ReportFilter['test']>
      )[amount[1]];
      filters.push({
        column: 'amountMinor',
        test: compare,
        value: (BigInt(major) * 100n + BigInt(minor.padEnd(2, '0'))).toString(),
      });
    }
    return {
      dataset: s.key,
      metrics: summary
        ? !count && !average && !/\b(?:total|sum|revenue|profit)\b/.test(q) && old?.metrics.length
          ? old.metrics
          : [metric]
        : [],
      filters,
    };
  });
  const beforeOnly =
    /\b(?:before|until|through|up to)\s+\d{4}-\d{2}-\d{2}/i.test(text) &&
    !/\b(?:since|from|after|between)\s+/i.test(text);
  const dates = text.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? [];
  const chart =
    summary && grouping.length && /\b(?:chart|trend|plot|graph)\b/.test(q)
      ? /\b(?:line|trend)\b/.test(q)
        ? 'line'
        : 'bar'
      : (prior?.chart ?? 'table');
  return {
    kind: summary ? 'summary' : 'table',
    series,
    columns: summary
      ? []
      : ['label', 'date', 'status', 'currency', 'amountMinor'].filter((k) =>
          schemas[0].columns.includes(k),
        ),
    groupBy: summary ? grouping : [],
    chart: summary ? chart : 'table',
    ...((!beforeOnly && dates[0]) || prior?.from
      ? { from: (!beforeOnly ? dates[0] : undefined) ?? prior?.from }
      : {}),
    ...(dates[1] || (beforeOnly && dates[0]) || prior?.to
      ? { to: dates[1] ?? (beforeOnly ? dates[0] : undefined) ?? prior?.to }
      : {}),
  };
}
export async function generateReportPlan(
  tenant: string,
  requestId: string,
  prompt: string,
  catalog: CustomReportSchema[],
  prior?: CustomReportPlan,
) {
  const provider = (process.env.FSM_CUSTOM_REPORT_MODEL ??
    (process.env.NODE_ENV === 'production' ? 'openai' : 'simulator')) as AssistantProvider;
  if (!prompt.trim() || prompt.length > 4000) return bad('Describe the report in 1–4,000 characters.');
  if (provider === 'simulator') {
    if (process.env.NODE_ENV === 'production') throw Error('Configure the report planner model.');
    const model = 'local-semantic-report-v1';
    const plan = validateReportPlan(localPlan(prompt, catalog, prior), catalog);
    recordAiUsageLog({ tenantId: tenant, purpose: 'custom_report', model, inputTokens: 0, outputTokens: 0, totalTokens: 0 });
    return { plan, model };
  }
  if (!['openai', 'gemini', 'anthropic'].includes(provider)) throw Error('Unsupported report planner.');
  const completion = await assistantTextRail(provider).complete({
    tenantId: tenant,
    requestId,
    purpose: 'business',
    instructions:
      'Return only a JSON report plan. kind summary or table; series is an array of {dataset,metrics:[{column,aggregate: count|distinct|sum|mean|min|max}],filters:[{column,test: equals|contains|gte|lte|gt|lt|neq,value:string}]}. groupBy is an array of common fields or month/week/year, columns is a nonempty array only for tables (one source only), chart bar|line|table, optional from/to YYYY-MM-DD. Compare multiple sources by preaggregating each series at the common group grain. Use only provided schemas. Summing amounts groups by currency. Never produce SQL.',
    prompt,
    evidence: catalog.map((c) => ({
      label: c.key,
      value: JSON.stringify({ columns: c.columns, money: c.monetary }),
    })),
    history: prior ? [{ role: 'assistant', text: JSON.stringify(prior) }] : [],
  });
  recordAiUsageLog({ tenantId: tenant, purpose: 'custom_report', model: completion.model, ...completion.usage });
  let value: unknown;
  try {
    value = JSON.parse(completion.text.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, ''));
  } catch {
    return bad('The model returned an invalid report specification.');
  }
  return { plan: validateReportPlan(value, catalog), model: completion.model };
}
