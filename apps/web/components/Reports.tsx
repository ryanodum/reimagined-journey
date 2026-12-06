'use client';
import Link from 'next/link';
import { formatMinor } from '../lib/format-minor';
import {useRouter} from 'next/navigation';
import { useOffice } from './workspace/OfficeContext';
import ReportOverview from './ReportOverview';
import ReportSchedules from './ReportSchedules';
import ReportClientFilter from './ReportClientFilter';
import ReportChecklistFields from './ReportChecklistFields';
import ReportExpenseFields from './ReportExpenseFields';
import { useEffect, useRef, useState } from 'react';
import { graph, message, titleCase } from '../lib/staff';
import { Alert } from './ui';
import { restoreReportSelection, updateReportUrl, type ReportSelection } from '../lib/report-selection';
import './workforce/workforce.css';
interface Dataset {
  key: string;
  label: string;
  columns: string[];
  dateBases: string[];
  canExport: boolean;
  customFields: {key:string;heading:string}[];
}
interface Metric {
  currency: string | null;
  count: number;
  amountMinor: string | null;
  sentCount?: number; sentAndConvertedCount?: number; unsentConvertedCount?: number;
  sentMinor?: string; convertedMinor?: string;
}
interface Result {
  columns: string[];
  rows: Record<string, unknown>[];
  summary: Metric[];
  benchmark: Metric[] | null;
  totalRows: number;
}
const heading = (s: string) =>
  titleCase(
    s
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/ Minor$/, '')
      .replaceAll('Id', ' ID')
  );
const value = (x: unknown): string =>
  x == null
    ? '—'
    : Array.isArray(x)
      ? x.map(value).join(', ')
      : typeof x === 'object'
        ? JSON.stringify(x)
        : String(x);
function amount(m: Metric) {
  return m.amountMinor != null && m.currency ? formatMinor(m.amountMinor, m.currency, 'en-US', 'code') : '';
}
export default function Reports({ initialKey }: { initialKey?: string }) {
  const tools = useOffice().card?.reportTools;
  const router=useRouter();
  const [exported, setExported] = useState<{ id: string; destination: string; format:string }>();
  const [catalog, setCatalog] = useState<Dataset[]>([]),
    [dataset, setDataset] = useState<Dataset>(),
    [draft, setDraft] = useState<ReportSelection>(),
    [applied, setApplied] = useState<{ selection: ReportSelection; result: Result; offset: number }>(),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const result = applied?.result;
  function edit(changes: Partial<ReportSelection>) {
    setDraft(current => current && { ...current, ...changes });
  }
  const fieldHeading = (k:string) => dataset?.customFields.find(f=>f.key===k)?.heading ?? heading(k);
  useEffect(() => {
    let live = true;
    graph<{ reportWorkspace: Dataset[] }>('{reportWorkspace{key label columns dateBases canExport customFields{key heading}}}')
      .then(({ reportWorkspace: c }) => {
        if (!live) return;
        setCatalog(c);
        const d = c.find((r) => r.key === initialKey) ?? (!initialKey ? c[0] : undefined);
        if (d) {
          setDataset(d);
          const selection = restoreReportSelection(d, new URLSearchParams(window.location.search));
          setDraft(selection);
          if (initialKey) void load(d, selection, 0);
        } else setError('No accessible report found.');
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
      generation.current++;
    };
  }, [initialKey]);
  async function load(d: Dataset, selection: ReportSelection, offset: number, saveUrl = false) {
    if (!selection.columns.length) return;
    const request = ++generation.current;
    setError('');
    setBusy(true);
    try {
      const { columns } = selection;
      const needsCurrency = columns.some(column => column.endsWith('Minor')) && !columns.includes('currency');
      const input = {
        ...selection, columns: needsCurrency ? [...columns, 'currency'] : columns, offset, limit: 50,
      };
      const { runBuiltInReport } = await graph<{ runBuiltInReport: Result }>(
        'query($i:ReportSelection!){runBuiltInReport(input:$i)}', { i: input }
      );
      if (request !== generation.current) return;
      setApplied({ selection, offset, result: {
        ...runBuiltInReport, columns: runBuiltInReport.columns.filter(column => !needsCurrency || column !== 'currency')
      } });
      setExported(undefined);
      if (saveUrl) {
        setDraft(selection);
        window.history.replaceState(null, '', updateReportUrl(new URL(window.location.href), d, selection));
      }
    } catch (e) {
      if (request === generation.current) setError(message(e));
    } finally {
      if (request === generation.current) setBusy(false);
    }
  }
  async function exportFile(format:'csv'|'pdf') {
    if (!applied) return;
    setBusy(true);
    setError('');
    try {
      setExported(
        (
          await graph<{ exportReportOrDocument: { id: string; destination: string; format:string } }>(
            'mutation($i:ReportSelection!){exportReportOrDocument(input:$i)}',
            { i: {...applied.selection,format} }
          )
        ).exportReportOrDocument
      );
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  function quoteMetrics(m:Metric) {
    if (m.sentCount===undefined) return null;
    return <div><dt>Sent quote conversion</dt><dd>{m.sentAndConvertedCount} of {m.sentCount} sent quotes
      {m.sentCount>0 ? ' ('+((m.sentAndConvertedCount ?? 0)*100/m.sentCount).toFixed(1)+'%)' : ''}</dd>
      <dt>Sent value</dt><dd>{amount({...m,amountMinor:m.sentMinor ?? '0'})}</dd>
      <dt>Converted value</dt><dd>{amount({...m,amountMinor:m.convertedMinor ?? '0'})}</dd>
      {!!m.unsentConvertedCount && <><dt>Converted before sending</dt><dd>{m.unsentConvertedCount}</dd></>}</div>;
  }
  return (
    <section className="wf-page reports-workspace">
      {!initialKey && <ReportOverview/>}
      <header>
        {initialKey ? <h1>Reports</h1> : <h2>Report catalog</h2>}
        <nav className="wf-tabs">
          {initialKey && <Link href="/reports">Reporting overview</Link>}
          {tools?.insights && <Link href="/reports/insights">Business insights</Link>}
          {tools?.geography && <Link href="/reports/geography">Revenue by postal area</Link>}
          {tools?.custom && <Link href="/reports/custom">Custom reports</Link>}
          {tools?.schedules && <Link href="/reports/schedules">Scheduled emails</Link>}
        </nav>
      </header>
      <Alert>{error}</Alert>
      {dataset && draft && (
        <>
          <section className="wf-card">
            <label>
              Report
              <select aria-label="Report"
                value={dataset.key}
                onChange={e=>router.push('/reports/'+e.target.value)}
              >
                {catalog.map((d) => (
                  <option key={d.key} value={d.key}>
                    {d.label}
                  </option>
                ))}
              </select>
            </label>
            {!initialKey && <Link className="secondary" href={'/reports/'+dataset.key}>Open selected report</Link>}
            {initialKey && <form
              onSubmit={(e) => {
                e.preventDefault();
                void load(dataset, { ...draft, status: draft.status?.trim() || undefined }, 0, true);
              }}
            >
              <fieldset disabled={busy}>
                <label>
                  Date basis
                  <select aria-label="Date basis" value={draft.dateBasis} onChange={(e) => edit({dateBasis: e.target.value})}>
                    {dataset.dateBases.map((k) => (
                      <option key={k} value={k}>
                        {fieldHeading(k)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  From
                  <input type="date" value={draft.from ?? ''} onChange={(e) => edit({from: e.target.value || undefined})} />
                </label>
                <label>
                  Through
                  <input type="date" value={draft.to ?? ''} min={draft.from} onChange={(e) => edit({to: e.target.value || undefined})} />
                </label>
                {dataset.key==='checklist-responses' && <ReportChecklistFields value={{checklistId: draft.checklistId ?? '', questionIds: draft.questionIds ?? []}} onChange={v => edit({checklistId: v.checklistId || undefined, questionIds: v.questionIds})}/>}
                {dataset.key === 'expenses' && <ReportExpenseFields value={{workerId: draft.workerId, jobId: draft.jobId, accountingCode: draft.accountingCode}} onChange={edit}/>}
                <ReportClientFilter value={draft.clientId ?? ''} onChange={clientId => edit({clientId: clientId || undefined})}/>
                <label>
                  Status
                  <input value={draft.status ?? ''} onChange={(e) => edit({status: e.target.value || undefined})} />
                </label>
                <details>
                  <summary>Choose columns</summary>
                  {dataset.columns.map((k) => (
                    <label key={k}>
                      <input
                        type="checkbox"
                        checked={draft.columns.includes(k)}
                        onChange={(e) =>
                          edit({columns: e.target.checked ? [...draft.columns, k] : draft.columns.filter((v) => v !== k)})
                        }
                      />
                      {fieldHeading(k)}
                    </label>
                  ))}
                </details>
                <label>
                  <input
                    type="checkbox"
                    checked={!!draft.includeAccountBenchmark}
                    onChange={(e) => edit({includeAccountBenchmark: e.target.checked})}
                  />
                  Show account benchmark for these dates
                </label>
                <button type="submit" disabled={!draft.columns.length}>
                  Apply filters
                </button>
                {dataset.canExport && (
                  <><button type="button" disabled={!applied} onClick={()=>void exportFile('csv')}>
                    Email selected columns
                  </button><button type="button" disabled={!applied} onClick={()=>void exportFile('pdf')}>Export PDF</button></>
                )}
                {applied && JSON.stringify(draft) !== JSON.stringify(applied.selection) && (
                  <p role="status">Unapplied changes. The table and CSV use the last applied filters and columns.</p>
                )}
                {exported && (
                  <p role="status">
                    Queued for {exported.destination}.{' '}
                    <a href={'/api/reports/exports/' + exported.id}>Download {exported.format.toUpperCase()}</a>
                  </p>
                )}
              </fieldset>
            </form>}
          </section>
          {tools?.schedules && <ReportSchedules selection={applied?.selection ?? draft}/>}
          {initialKey && result && applied && (
            <section className="wf-card">
              <h2>{dataset.label}</h2>
              <p>
                {result.totalRows} matching {result.totalRows === 1 ? 'row' : 'rows'}
              </p>
              <dl>
                {result.summary
                  .filter((m) => m.amountMinor != null)
                  .map((m) => (
                    <div key={m.currency}>
                      <dt>Filtered total</dt>
                      <dd>{amount(m)}</dd>
                    </div>
                  ))}
                {result.benchmark?.length === 0 && (
                  <div><dt>Account benchmark</dt><dd>No account records for these dates.</dd></div>
                )}
                {result.benchmark?.map((m) => (
                  <div key={'bench' + m.currency}>
                    <dt>Account benchmark</dt>
                    <dd>
                      {m.count} rows {amount(m)}
                    </dd>
                  </div>
                ))}
              </dl>
              <dl>{result.summary.map(m=><div key={m.currency}>{quoteMetrics(m)}</div>)}</dl>
              <div className="wf-scroll">
                <table>
                  <thead>
                    <tr>
                      {result.columns.map((c) => (
                        <th key={c}>{fieldHeading(c)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {result.rows.map((row, i) => (
                      <tr key={i}>
                        {result.columns.map((c) => (
                          <td key={c}>{c.endsWith('Minor') && row[c] != null && typeof row.currency === 'string'
                            ? formatMinor(String(row[c]), row.currency, 'en-US', 'code')
                            : value(row[c])}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {result.totalRows > 50 && (
                <div>
                  <button disabled={applied.offset === 0 || busy} onClick={() => load(dataset, applied.selection, applied.offset - 50)}>
                    Previous 50
                  </button>
                  <button
                    disabled={applied.offset + 50 >= result.totalRows || busy}
                    onClick={() => load(dataset, applied.selection, applied.offset + 50)}
                  >
                    Next 50
                  </button>
                </div>
              )}
            </section>
          )}
        </>
      )}
    </section>
  );
}
