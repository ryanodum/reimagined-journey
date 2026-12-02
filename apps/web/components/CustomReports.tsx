'use client';
import { useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type {
  CustomReportRecord,
  CustomReportPlan,
  CustomReportSchema,
  ReportOutput,
} from '../../../packages/contracts/src/custom-reports';
type Collection = { reports: CustomReportRecord[]; catalog: CustomReportSchema[]; viewer: string };
type Details = {
  report: CustomReportRecord;
  revision: number;
  plan: CustomReportPlan;
  prompt: string | null;
  model: string;
  snapshot: ReportOutput | null;
  needsRefresh: boolean;
};
async function api<T>(path = '', body?: unknown): Promise<T> {
  const res = await fetch('/api/custom-reports' + (path ? '/' + path : ''), {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  const o = await res.json();
  if (!res.ok) throw Error(o.error?.message ?? 'Report request failed.');
  return o as T;
}
function numberText(v: string | null, money: boolean) {
  if (v == null) return '—';
  if (!money) return v;
  if (!/^-?\d+(?:\.\d+)?$/.test(v)) return v;
  const neg = v.startsWith('-'),
    [n, frac] = v.replace('-', '').split('.');
  const wide = n.padStart(3, '0');
  return (
    (neg ? '−' : '') +
    wide.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ',') +
    '.' +
    wide.slice(-2) +
    (frac ? frac.replace(/0+$/, '') : '')
  );
}
function Chart({ output }: { output: ReportOutput }) {
  const axis = output.columns.find((c) => c.key.startsWith('g')),
    series = output.columns.filter((c) => c.key.startsWith('m'));
  if (output.chart === 'table' || !axis || !series.length || !output.rows.length) return null;
  const groupLabel = (row: Record<string, string | null>) =>
    output.columns
      .filter((c) => c.key.startsWith('g') && c.label !== 'clientId')
      .map((c) => row[c.key])
      .filter(Boolean)
      .join(' · ');
  const rows = output.rows,
    values = rows.flatMap((r) => series.map((c) => Number(r[c.key] ?? 0))),
    low = Math.min(0, ...values),
    high = Math.max(1, ...values),
    range = high - low;
  const palette = ['var(--fw-link)', 'var(--fw-orange-dark)', 'var(--fw-done)', 'var(--fw-attention-text)', 'var(--fw-late)', 'var(--fw-secondary)'];
  const y = (v: number) => 135 - ((v - low) / range) * 113,
    x = (i: number) => 32 + (i * 490) / Math.max(1, rows.length - 1);
  return (
    <figure className="report-figure">
      <figcaption>
        {series.map((c, i) => (
          <span key={c.key}>
            <b style={{ color: palette[i % palette.length] }}>●</b> {c.label}{' '}
          </span>
        ))}
      </figcaption>
      <svg
        viewBox="0 0 550 165"
        role="img"
        aria-label={
          output.chart === 'line' ? 'Report trend by ' + axis.label : 'Report values by ' + axis.label
        }
      >
        <line x1="27" x2="526" y1={y(0)} y2={y(0)} stroke="var(--fw-line)" />
        {series.map((c, i) =>
          output.chart === 'line' ? (
            <polyline
              key={c.key}
              fill="none"
              strokeWidth="3"
              stroke={palette[i % palette.length]}
              points={rows.map((r, n) => x(n) + ',' + y(Number(r[c.key] ?? 0))).join(' ')}
            />
          ) : (
            rows.map((r, n) => {
              const val = Number(r[c.key] ?? 0),
                width = 480 / rows.length / series.length;
              return (
                <rect
                  key={c.key + n}
                  x={31 + (n * 480) / rows.length + i * width}
                  width={Math.max(0.4, width * 0.82)}
                  y={Math.min(y(val), y(0))}
                  height={Math.abs(y(val) - y(0))}
                  fill={palette[i % palette.length]}
                >
                  <title>
                    {groupLabel(r)} · {c.label} · {numberText(r[c.key], c.kind === 'money')}
                  </title>
                </rect>
              );
            })
          ),
        )}
        <text x="29" y="158" fontSize="11">
          {groupLabel(rows[0])}
        </text>
        {rows.length > 1 && (
          <text x="525" y="158" textAnchor="end" fontSize="11">
            {groupLabel(rows[rows.length - 1])}
          </text>
        )}
      </svg>
    </figure>
  );
}
export default function CustomReports({
  reportId,
  published = false,
}: {
  reportId?: string;
  published?: boolean;
}) {
  const router = useRouter();
  const [index, setIndex] = useState<Collection | null>(null),
    [detail, setDetail] = useState<Details | null>(null),
    [title, setTitle] = useState(''),
    [prompt, setPrompt] = useState(''),
    [view, setView] = useState<'draft' | 'published'>(published ? 'published' : 'draft'),
    [page, setPage] = useState(1),
    [visibility, setVisibility] = useState<'private' | 'all_admins'>('private'),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const own = !!detail && detail.report.ownerId === index?.viewer;
  async function load(id = reportId) {
    const list = await api<Collection>();
    setIndex(list);
    if (!id) {
      setDetail(null);
      return;
    }
    const rec = list.reports.find((r) => r.id === id);
    if (!rec) throw Error('Report unavailable.');
    const v = rec.ownerId === list.viewer ? view : 'published';
    const d = await api<Details>(id + '?view=' + v + '&page=' + page);
    setDetail(d);
    setTitle(d.report.title);
    setVisibility(d.report.visibility);
  }
  useEffect(() => {
    setError('');
    setDetail(null);
    void load().catch((e) => setError(e.message));
  }, [reportId, view, page]);
  async function act(fn: () => Promise<void>) {
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Report request failed.');
    } finally {
      setBusy(false);
    }
  }
  async function generate(e: FormEvent) {
    e.preventDefault();
    await act(async () => {
      const res = await api<{ id: string; revision: number }>('generate', {
        commandId: crypto.randomUUID(),
        id: reportId,
        expectedRevision: detail?.report.revision,
        title,
        prompt,
      });
      setPrompt('');
      setNotice('Draft preview is ready.');
      setPage(1);
      setView('draft');
      if (reportId) await load();
      else router.push('/reports/custom/' + res.id);
    });
  }
  async function publish() {
    if (!detail) return;
    await act(async () => {
      await api('publish', {
        commandId: crypto.randomUUID(),
        id: detail.report.id,
        revision: detail.report.revision,
        visibility,
      });
      setNotice('Report published.');
      setPage(1);
      setView('published');
      await load();
    });
  }
  async function refresh() {
    if (!detail) return;
    await act(async () => {
      await api('refresh', {
        commandId: crypto.randomUUID(),
        id: detail.report.id,
        revision: detail.revision,
      });
      setPage(1);
      await load();
      setNotice('Snapshot refreshed.');
    });
  }
  return (
    <main className="page">
      <header className="page-head">
        <div>
          <Link href="/reports">Reports</Link>
          <h1>{detail?.report.title ?? 'Custom reports'}</h1>
          <p>
            {reportId
              ? 'Inspect the saved report and its source records.'
              : 'Build a report from the datasets you can access.'}
          </p>
        </div>
        {reportId && (
          <Link className="button" href="/reports/custom">
            All custom reports
          </Link>
        )}
      </header>
      {error && (
        <p role="alert" className="notice error">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {index && (!reportId || (own && view === 'draft')) && (
        <section className="panel">
          <h2>{reportId ? 'Revise this report' : 'New custom report'}</h2>
          <form onSubmit={generate} className="form">
            <label>
              Report title
              <input required maxLength={180} value={title} onChange={(e) => setTitle(e.target.value)} />
            </label>
            <label>
              {reportId ? 'Describe your changes' : 'What should the report show?'}
              <textarea
                required
                maxLength={4000}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="Compare invoice totals and number of visits by client as a bar chart"
              />
            </label>
            <details>
              <summary>Available datasets</summary>
              <ul>
                {index.catalog.map((c) => (
                  <li key={c.key}>
                    {c.label} · {c.columns.join(', ')}
                  </li>
                ))}
              </ul>
            </details>
            <button className="button primary" disabled={busy}>
              {busy ? 'Building report…' : 'Generate preview'}
            </button>
          </form>
        </section>
      )}
      {!reportId && index && (
        <section className="panel">
          <h2>Saved reports</h2>
          {!index.reports.length && <p>No saved reports.</p>}
          {index.reports.map((r) => (
            <div className="list-row" key={r.id}>
              <Link href={'/reports/custom/' + r.id}>{r.title}</Link>
              <span>
                {r.visibility === 'private' ? 'Private' : 'All administrators'} ·{' '}
                {r.publishedRevision ? 'Published' : 'Draft'}
              </span>
            </div>
          ))}
        </section>
      )}
      {detail && (
        <>
          <section className="panel">
            <header className="page-head">
              <h2>{view === 'draft' && own ? 'Draft preview' : 'Published report'}</h2>
              <div>
                {own && detail.report.publishedRevision && (
                  <button
                    disabled={busy}
                    onClick={() => {
                      setPage(1);
                      setView(view === 'draft' ? 'published' : 'draft');
                    }}
                  >
                    {view === 'draft' ? 'View published report' : 'Edit draft'}
                  </button>
                )}
                <button disabled={busy} onClick={refresh}>
                  Refresh snapshot
                </button>
              </div>
            </header>
            {detail.needsRefresh && <p>Refresh the snapshot using your current report access.</p>}
            {detail.snapshot && (
              <>
                <p>
                  Revision {detail.revision} · As of {new Date(detail.snapshot.asOf).toLocaleString()} ·{' '}
                  {detail.snapshot.totalRows} rows
                </p>
                <Chart output={detail.snapshot} />
                <div style={{ overflowX: 'auto' }}>
                  <table>
                    <thead>
                      <tr>
                        {detail.snapshot.columns.map((c) => (
                          <th key={c.key}>{c.label}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {detail.snapshot.rows.map((r, i) => (
                        <tr key={i}>
                          {detail.snapshot!.columns.map((c) => (
                            <td key={c.key}>{numberText(r[c.key], c.kind === 'money')}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {detail.snapshot.totalRows === 0 && <p>No records matched the report.</p>}
                {detail.snapshot.totalRows > 5000 && (
                  <p>The table displays the first 5,000 rows. Add a filter to narrow the result.</p>
                )}
                {detail.snapshot.pageCount > 1 && (
                  <nav aria-label="Result pages">
                    <button disabled={page === 1} onClick={() => setPage(page - 1)}>
                      Previous page
                    </button>
                    <span>
                      Page {page} of {detail.snapshot.pageCount}
                    </span>
                    <button disabled={page === detail.snapshot.pageCount} onClick={() => setPage(page + 1)}>
                      Next page
                    </button>
                  </nav>
                )}
              </>
            )}
          </section>
          {own && view === 'draft' && (
            <section className="panel">
              <h2>Publish revision</h2>
              <label>
                Who can view this report?
                <select
                  value={visibility}
                  onChange={(e) => setVisibility(e.target.value as typeof visibility)}
                >
                  <option value="private">Only me</option>
                  <option value="all_admins">All administrators</option>
                </select>
              </label>
              <button className="button primary" disabled={busy || detail.needsRefresh} onClick={publish}>
                Publish report
              </button>
            </section>
          )}
        </>
      )}
    </main>
  );
}
