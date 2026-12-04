'use client';
import Link from 'next/link';
import { formatMinor } from '../lib/format-minor';
import {useRouter} from 'next/navigation';
import ReportOverview from './ReportOverview';
import ReportSchedules from './ReportSchedules';
import ReportClientFilter from './ReportClientFilter';
import ReportChecklistFields, {type ChecklistFilter} from './ReportChecklistFields';
import ReportExpenseFields, { type ExpenseFilters } from './ReportExpenseFields';
import { useEffect, useState } from 'react';
import { graph, message, titleCase } from '../lib/staff';
import { Alert } from './ui';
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
  const router=useRouter();
  const [expenseFilters, setExpenseFilters] = useState<ExpenseFilters>({});
  const [exported, setExported] = useState<{ id: string; destination: string }>();
  const [checklist,setChecklist]=useState<ChecklistFilter>({checklistId:'',questionIds:[]});
  const [catalog, setCatalog] = useState<Dataset[]>([]),
    [dataset, setDataset] = useState<Dataset>(),
    [result, setResult] = useState<Result>(),
    [columns, setColumns] = useState<string[]>([]),
    [basis, setBasis] = useState(''),
    [from, setFrom] = useState(''),
    [to, setTo] = useState(''),
    [status, setStatus] = useState(''),
    [clientId, setClient] = useState(''),
    [benchmark, setBenchmark] = useState(false),
    [offset, setOffset] = useState(0),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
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
          setBasis(d.dateBases[0]);
          setColumns(
            d.columns.filter((k) => !['id', 'clientId', 'jobId', 'actorId', 'objectId'].includes(k))
          );
        } else setError('No accessible report found.');
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [initialKey]);
  async function load(start: number) {
    if (!dataset || !columns.length) return;
    setError('');
    setBusy(true);
    try {
      const needsCurrency = columns.some(column => column.endsWith('Minor')) && !columns.includes('currency');
      const queryColumns = needsCurrency ? [...columns, 'currency'] : columns;
      const input = {
        dataset: dataset.key,
        ...(dataset.key === 'expenses' ? expenseFilters : {}),
        ...(dataset.key==='checklist-responses' && checklist.checklistId ? checklist : {}),
        from: from || null,
        to: to || null,
        status: status.trim() || null,
        clientId: clientId.trim() || null,
        columns: queryColumns,
        dateBasis: basis,
        includeAccountBenchmark: benchmark,
        offset: start,
        limit: 50
      };
      setExported(undefined);
      const { runBuiltInReport } = await graph<{ runBuiltInReport: Result }>(
        'query($i:ReportSelection!){runBuiltInReport(input:$i)}', { i: input }
      );
      setResult({ ...runBuiltInReport, columns: runBuiltInReport.columns.filter(column => !needsCurrency || column !== 'currency') });
      setOffset(start);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function exportCsv() {
    if (!dataset) return;
    setBusy(true);
    setError('');
    try {
      const input = {
        dataset: dataset.key,
        ...(dataset.key === 'expenses' ? expenseFilters : {}),
        ...(dataset.key==='checklist-responses' && checklist.checklistId ? checklist : {}),
        from: from || null,
        to: to || null,
        dateBasis: basis,
        status: status || null,
        clientId: clientId || null,
        columns
      };
      setExported(
        (
          await graph<{ exportReportOrDocument: { id: string; destination: string } }>(
            'mutation($i:ReportSelection!){exportReportOrDocument(input:$i)}',
            { i: input }
          )
        ).exportReportOrDocument
      );
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    if (initialKey && dataset && columns.length) {
      void load(0);
    }
  }, [dataset]);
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
          <Link href="/reports/insights">Business insights</Link>
          <Link href="/reports/geography">Revenue by postal area</Link>
          <Link href="/reports/custom">Custom reports</Link>
          <Link href="/reports/schedules">Scheduled emails</Link>
        </nav>
      </header>
      <Alert>{error}</Alert>
      {dataset && (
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
                void load(0);
              }}
            >
              <fieldset disabled={busy}>
                <label>
                  Date basis
                  <select aria-label="Date basis" value={basis} onChange={(e) => setBasis(e.target.value)}>
                    {dataset.dateBases.map((k) => (
                      <option key={k} value={k}>
                        {fieldHeading(k)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  From
                  <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
                </label>
                <label>
                  Through
                  <input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} />
                </label>
                {dataset.key==='checklist-responses' && <ReportChecklistFields value={checklist} onChange={setChecklist}/>}
                {dataset.key === 'expenses' && <ReportExpenseFields value={expenseFilters} onChange={setExpenseFilters}/>}
                <ReportClientFilter value={clientId} onChange={setClient}/>
                <label>
                  Status
                  <input value={status} onChange={(e) => setStatus(e.target.value)} />
                </label>
                <details>
                  <summary>Choose columns</summary>
                  {dataset.columns.map((k) => (
                    <label key={k}>
                      <input
                        type="checkbox"
                        checked={columns.includes(k)}
                        onChange={(e) =>
                          setColumns(e.target.checked ? [...columns, k] : columns.filter((v) => v !== k))
                        }
                      />
                      {fieldHeading(k)}
                    </label>
                  ))}
                </details>
                <label>
                  <input
                    type="checkbox"
                    checked={benchmark}
                    onChange={(e) => setBenchmark(e.target.checked)}
                  />
                  Show account benchmark for these dates
                </label>
                <button type="submit" disabled={!columns.length}>
                  Apply filters
                </button>
                {dataset.canExport && (
                  <button type="button" disabled={!columns.length} onClick={exportCsv}>
                    Email selected columns
                  </button>
                )}
                {exported && (
                  <p role="status">
                    Queued for {exported.destination}.{' '}
                    <a href={'/api/reports/exports/' + exported.id}>Download CSV</a>
                  </p>
                )}
              </fieldset>
            </form>}
          </section>
          <ReportSchedules selection={{dataset:dataset.key,columns,dateBasis:basis,from:from||null,to:to||null,clientId:clientId||null,status:status||null}}/>
          {initialKey && result && (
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
                  <button disabled={offset === 0 || busy} onClick={() => load(offset - 50)}>
                    Previous 50
                  </button>
                  <button
                    disabled={offset + 50 >= result.totalRows || busy}
                    onClick={() => load(offset + 50)}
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
