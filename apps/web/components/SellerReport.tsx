'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { graph, message } from '../lib/staff';
import { Alert } from './ui';
import './seller-report.css';

interface Seller {
  sellerId: string;
  name: string;
  sent: number;
  converted: number;
  conversionPercent: string;
}
interface Filters {
  from: string;
  to: string;
  sellerId: string;
}
const initial: Filters = { from: '', to: '', sellerId: '' };
const reportQuery = `query SellerReport($seller:ID,$from:String,$to:String){
 sellerConversion(sellerId:$seller,from:$from,to:$to){sellerId name sent converted conversionPercent}}`;
const percent = (value: number) =>
  new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 2 }).format(value);

export function SellerReport() {
  const [filter, setFilter] = useState<Filters>(initial),
    [draft, setDraft] = useState<Filters>(initial);
  const [access, setAccess] = useState<boolean | null>(null),
    [initialData, setInitialData] = useState<Seller[] | null>(null);
  const [rows, setRows] = useState<Seller[] | null>(null),
    [error, setError] = useState(''),
    [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0),
    [order, setOrder] = useState<'name' | 'sent' | 'conversion'>('name');
  useEffect(() => {
    let active = true;
    setAccess(null);
    setInitialData(null);
    setError('');
    setLoading(true);
    async function open() {
      const allowed = await graph<{ sellerConversionAccess: boolean }>('{sellerConversionAccess}');
      if (!active) return;
      setAccess(allowed.sellerConversionAccess);
      if (!allowed.sellerConversionAccess) {
        setRows(null);
        setLoading(false);
        return;
      }
      const all = await graph<{ sellerConversion: Seller[] }>(reportQuery);
      if (active) setInitialData(all.sellerConversion);
    }
    open().catch((e) => {
      if (active) {
        setRows(null);
        setError(message(e));
        setLoading(false);
      }
    });
    return () => {
      active = false;
    };
  }, [retry]);
  useEffect(() => {
    if (!access || !initialData) return;
    let active = true;
    setError('');
    if (!filter.from && !filter.to && !filter.sellerId) {
      setRows(initialData);
      setLoading(false);
      return;
    }
    setRows(null);
    setLoading(true);
    graph<{ sellerConversion: Seller[] }>(reportQuery, {
      seller: filter.sellerId || null,
      from: filter.from || null,
      to: filter.to || null,
    })
      .then((data) => {
        if (active) {
          setRows(data.sellerConversion);
          setLoading(false);
        }
      })
      .catch((e) => {
        if (active) {
          setRows(null);
          setError(message(e));
          setLoading(false);
        }
      });
    return () => {
      active = false;
    };
  }, [filter, access, initialData]);
  const sorted = (rows ?? []).slice().sort((a, b) => {
    const by =
      order === 'sent'
        ? b.sent - a.sent
        : order === 'conversion'
          ? +b.conversionPercent - +a.conversionPercent
          : 0;
    return by || a.name.localeCompare(b.name) || a.sellerId.localeCompare(b.sellerId);
  });
  const sent = sorted.reduce((n, r) => n + r.sent, 0),
    converted = sorted.reduce((n, r) => n + r.converted, 0);
  const rate = sent ? percent(converted / sent) : '—';
  return (
    <section className="seller-conversion">
      <header>
        <h1>Salesperson conversion</h1>
        <Link href="/quotes">Back to quotes</Link>
      </header>
      {access === false && <p role="status">Your workspace or role does not include this report.</p>}
      <Alert>{error}</Alert>
      {error && (
        <button className="secondary" onClick={() => setRetry((r) => r + 1)}>
          Retry report
        </button>
      )}
      {access && (
        <form
          aria-label="Report filters"
          className="seller-filters"
          onSubmit={(e) => {
            e.preventDefault();
            setFilter({ ...draft });
          }}
        >
          <label>
            Salesperson
            <select
              aria-label="Salesperson"
              value={draft.sellerId}
              onChange={(e) => setDraft({ ...draft, sellerId: e.target.value })}
            >
              <option value="">All salespeople</option>
              {(initialData ?? []).map((s) => (
                <option key={s.sellerId} value={s.sellerId}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Sent from
            <input
              type="date"
              value={draft.from}
              max={draft.to || undefined}
              onChange={(e) => setDraft({ ...draft, from: e.target.value })}
            />
          </label>
          <label>
            Sent through
            <input
              type="date"
              value={draft.to}
              min={draft.from || undefined}
              onChange={(e) => setDraft({ ...draft, to: e.target.value })}
            />
          </label>
          <button className="primary" disabled={loading}>
            Apply filters
          </button>
          {(draft.from || draft.to || draft.sellerId || filter.from || filter.to || filter.sellerId) && (
            <button
              className="text-button"
              type="button"
              onClick={() => {
                setFilter(initial);
                setDraft(initial);
              }}
            >
              Clear filters
            </button>
          )}
        </form>
      )}
      {loading && <p role="status">Loading report…</p>}
      {access && rows && !loading && (
        <>
          <dl className="seller-summary">
            <div>
              <dt>Sent quotes</dt>
              <dd>{sent.toLocaleString()}</dd>
            </div>
            <div>
              <dt>Converted quotes</dt>
              <dd>{converted.toLocaleString()}</dd>
            </div>
            <div>
              <dt>Conversion rate</dt>
              <dd>{rate}</dd>
            </div>
          </dl>
          {!sorted.length ? (
            <p role="status">No sent quotes match these filters.</p>
          ) : (
            <>
              <section className="seller-panel" aria-labelledby="conversion-chart">
                <h2 id="conversion-chart">Conversion by salesperson</h2>
                <ul aria-label="Conversion rates">
                  {[...sorted]
                    .sort(
                      (a, b) => +b.conversionPercent - +a.conversionPercent || a.name.localeCompare(b.name),
                    )
                    .map((row) => (
                      <li key={row.sellerId}>
                        <span>{row.name}</span>
                        <div aria-hidden="true" className="seller-track">
                          <span style={{ width: Math.max(0, Math.min(100, +row.conversionPercent)) + '%' }} />
                        </div>
                        <strong>{percent(+row.conversionPercent / 100)}</strong>
                      </li>
                    ))}
                </ul>
              </section>
              <section className="seller-panel">
                <div className="seller-table-head">
                  <h2>Quote counts</h2>
                  <label>
                    Sort by{' '}
                    <select value={order} onChange={(e) => setOrder(e.target.value as typeof order)}>
                      <option value="name">Name</option>
                      <option value="sent">Most sent</option>
                      <option value="conversion">Highest conversion</option>
                    </select>
                  </label>
                </div>
                <div className="seller-table">
                  <table>
                    <caption className="sr-only">Sent and converted quotes by salesperson</caption>
                    <thead>
                      <tr>
                        <th scope="col">Salesperson</th>
                        <th scope="col">Sent</th>
                        <th scope="col">Converted</th>
                        <th scope="col">Conversion rate</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sorted.map((row) => (
                        <tr key={row.sellerId}>
                          <th scope="row">{row.name}</th>
                          <td>{row.sent}</td>
                          <td>{row.converted}</td>
                          <td>{percent(+row.conversionPercent / 100)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          )}
          <p className="seller-footnote">
            Each quote counts once if it was sent during the selected dates. Converted quotes are those that
            became jobs.
          </p>
        </>
      )}
    </section>
  );
}
