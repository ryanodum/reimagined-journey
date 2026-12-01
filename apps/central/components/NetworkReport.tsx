'use client';
import { useState, useRef, type FormEvent } from 'react';
export const reports = {
  performance: {
    label: 'Location performance',
    query: 'locationPerformance',
    kind: 'performance',
    detail: ['month', 'currency', 'issuedMinor', 'closedJobs', 'averageJobMinor'],
    summary: ['currency', 'issuedMinor', 'closedJobs', 'averageJobMinor'],
  },
  funnel: {
    label: 'Lead funnel',
    query: 'centralLeadFunnel',
    kind: 'funnel',
    detail: ['leads', 'quoted', 'booked'],
    summary: [],
  },
  'lead-sources': {
    label: 'Lead sources',
    query: 'centralLeadAttribution',
    kind: 'sources',
    detail: ['month', 'source', 'currency', 'leads', 'converted', 'estimatedMinor', 'revenueMinor'],
    summary: ['currency', 'leads', 'converted', 'estimatedMinor', 'revenueMinor'],
  },
  'lead-sources/trends': {
    label: 'Source trends',
    query: 'centralSourceTrends',
    kind: 'trends',
    detail: ['month', 'source', 'currency', 'revenueMinor'],
    summary: ['currency', 'revenueMinor'],
  },
  quotes: {
    label: 'Network quotes',
    query: 'networkQuotes',
    kind: 'quotes',
    detail: [
      'number',
      'client',
      'status',
      'created',
      'issued',
      'approved',
      'assigned',
      'currency',
      'valueMinor',
    ],
    summary: ['currency', 'count', 'converted', 'conversionRateBps', 'valueMinor'],
  },
  invoices: {
    label: 'Network invoices',
    query: 'networkInvoices',
    kind: 'invoices',
    detail: [
      'number',
      'client',
      'status',
      'issued',
      'due',
      'assigned',
      'currency',
      'totalMinor',
      'taxMinor',
      'balanceMinor',
    ],
    summary: ['currency', 'count', 'totalMinor', 'taxMinor', 'balanceMinor'],
  },
  reviews: {
    label: 'Review comparison',
    query: 'networkReviewMetrics',
    kind: 'reviews',
    detail: ['reviews', 'rating', 'responses', 'responseRateBps', 'averageResponseSeconds'],
    summary: [],
  },
  campaigns: {
    label: 'Campaign funnel',
    query: 'networkCampaignMetrics',
    kind: 'campaigns',
    detail: ['name', 'sent', 'delivered', 'opened', 'clicked', 'converted', 'attributedRevenue'],
    summary: ['sent', 'delivered', 'opened', 'clicked', 'converted', 'attributedRevenue'],
  },
} satisfies Record<
  string,
  { label: string; query: string; kind: string; detail: string[]; summary: string[] }
>;
const columns: Record<string, string> = {
  month: 'Month',
  currency: 'Currency',
  issuedMinor: 'Issued revenue',
  closedJobs: 'Jobs closed',
  averageJobMinor: 'Average job value',
  leads: 'Leads',
  quoted: 'Quoted',
  booked: 'Booked',
  source: 'Lead source',
  converted: 'Converted',
  estimatedMinor: 'Estimated value',
  revenueMinor: 'First-invoice revenue',
  number: 'Number',
  client: 'Customer',
  status: 'Status',
  created: 'Created',
  issued: 'Issued',
  approved: 'Approved',
  assigned: 'Assigned to',
  valueMinor: 'Quote value',
  count: 'Records',
  conversionRateBps: 'Conversion rate',
  due: 'Due',
  totalMinor: 'Invoice total',
  taxMinor: 'Tax',
  balanceMinor: 'Balance',
  reviews: 'Reviews',
  rating: 'Average rating',
  responses: 'Replies',
  responseRateBps: 'Response rate',
  averageResponseSeconds: 'Average response time',
  name: 'Campaign',
  sent: 'Sent',
  delivered: 'Delivered',
  opened: 'Opened',
  clicked: 'Clicked',
  attributedRevenue: 'Attributed revenue',
};
type Row = Record<string, string | number | null | Record<string, string>>;
type Graph = (q: string, vars: object) => Promise<Record<string, unknown>>;
type Unit = { unitId: string; name: string; eligible: boolean; records: Row[]; summary: Row[] };
function cell(k: string, r: Row) {
  const v = r[k];
  if (v == null) return '—';
  const money = (n: string, iso: string) =>
    new Intl.NumberFormat(undefined, { style: 'currency', currency: iso }).format(Number(n) / 100);
  if (k.endsWith('Minor')) return money(String(v), String(r.currency));
  if (k.endsWith('Bps')) return String(Number(v) / 100) + '%';
  if (k === 'averageResponseSeconds')
    return (Number(v) / 3600).toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' h';
  if (typeof v === 'object')
    return (
      Object.entries(v)
        .map(([iso, n]) => money(n, iso))
        .join(', ') || '—'
    );
  return String(v);
}
export default function NetworkReport({
  route,
  locations,
  defaultFrom, defaultUntil, graph,
}: {
  route: keyof typeof reports;
  locations: { id: string; name: string }[];
  defaultFrom:string; defaultUntil:string; graph: Graph;
}) {
  const report = reports[route], generation=useRef(0);
  const [nextCursor,setCursor]=useState<string|null>(null),[history,setHistory]=useState<(string|null)[]>([]);
  const [from, setFrom] = useState(defaultFrom),
    [until, setUntil] = useState(defaultUntil),
    [unitIds, setUnits] = useState<string[]>([]),
    [result, setResult] = useState<Unit[] | null>(null),
    [feedback, setFeedback] = useState(''),
    [busy, setBusy] = useState(false);
  const input = { from, until, ...(unitIds.length ? { unitIds } : {}) };
  function clear() {
    generation.current++;setCursor(null);setHistory([]);setBusy(false);
    setResult(null);
    setFeedback('');
  }
  async function run(action: 'view' | 'email' | 'save', pages:(string|null)[]=[null]) {
    const ticket=++generation.current;
    setBusy(true);
    setFeedback('');
    try {
      if (action === 'view') {
        const fields = [...new Set([...report.detail, ...report.summary])].join(' ');
        const data = await graph(
          'query($input:NetworkScope!){' +
            report.query +
            '(input:$input){nextCursor units{unitId name eligible records{' +
            fields +
            '} summary{' +
            fields +
            '}}}}',
          { input:{...input,after:pages.at(-1),limit:50} },
        );
        if(ticket!==generation.current)return;
        const answer=data[report.query] as {units:Unit[];nextCursor:string|null};
        setResult(answer.units);setCursor(answer.nextCursor);setHistory(pages);
      } else {
        const data = await graph(
          'mutation($input:ExportNetworkReportInput!){exportNetworkReport(input:$input){exportId filename contentBase64}}',
          {
            input: {
              commandId: crypto.randomUUID(),
              kind: report.kind,
              scope: input,
              email: action === 'email',
            },
          },
        );
        if(ticket!==generation.current) return;
        if (action === 'email') {
          setFeedback('Report queued for your account email.');
          return;
        }
        const exported = data.exportNetworkReport as { filename: string; contentBase64: string;exportId?:string };
        if(exported.exportId){window.location.assign('/api/central/exports/'+exported.exportId);return;}
        const blob = new Blob([Uint8Array.from(atob(exported.contentBase64), (c) => c.charCodeAt(0))], {
            type: 'text/csv;charset=utf-8',
          });
        const url = URL.createObjectURL(blob),
          a = document.createElement('a');
        a.href = url;
        a.download = exported.filename;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (e) {
      if(ticket===generation.current){setResult(null);setFeedback((e as Error).message);}
    } finally {
      if(ticket===generation.current)setBusy(false);
    }
  }
  function table(rows: Row[], cols: string[]) {
    return (
      <div className="fw-table-wrap">
        <table className="fw-table">
          <thead>
            <tr>
              {cols.map((k) => (
                <th key={k}>{columns[k]}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                {cols.map((k) => (
                  <td key={k}>{cell(k, r)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  return (
    <>
      <form
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          void run('view');
        }}
      >
        <div className="pair">
          <label>
            Period start
            <input
              type="date"
              value={from}
              required
              onChange={(e) => {
                setFrom(e.target.value);
                clear();
              }}
            />
          </label>
          <label>
            Period end (exclusive)
            <input
              type="date"
              required
              value={until}
              onChange={(e) => {
                setUntil(e.target.value);
                clear();
              }}
            />
          </label>
        </div>
        <label>
          Locations
          <select
            aria-label="Locations"
            multiple
            value={unitIds}
            onChange={(e) => {
              setUnits(Array.from(e.target.selectedOptions, (o) => o.value));
              clear();
            }}
          >
            {locations.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </select>
        </label>
        <span>Leave locations unselected to include every connected location you can access.</span>
        <button disabled={busy}>Run report</button>
      </form>
      {feedback && <p role="status">{feedback}</p>}
      {result && (
        <>
          <div className="actions">
            <button disabled={busy} onClick={() => void run('save')}>
              Download CSV
            </button>{' '}
            <button disabled={busy} onClick={() => void run('email')}>
              Email CSV to me
            </button>
          </div>
          {(history.length>1 || nextCursor) && <nav aria-label="Report pages"><button type="button" disabled={busy||history.length<2} onClick={()=>void run('view',history.slice(0,-1))}>Previous page</button><button type="button" disabled={busy||!nextCursor} onClick={()=>void run('view',[...history,nextCursor])}>Next page</button></nav>}
          {result.map((u) => (
            <section key={u.unitId}>
              <h2>{u.name}</h2>
              {!u.eligible ? (
                <p>Marketing Suite is required at this location.</p>
              ) : !u.records.length && !u.summary.length ? (
                <p>No activity in the selected period.</p>
              ) : (
                <>
                  {report.summary.length > 0 && table(u.summary, report.summary)}
                  {route === 'lead-sources/trends' && (
                    <p>
                      Top five sources by first-invoice revenue within each currency. Totals include all
                      sources.
                    </p>
                  )}
                  {table(u.records, report.detail)}
                </>
              )}
            </section>
          ))}
        </>
      )}
    </>
  );
}
