'use client';
import { useEffect, useState } from 'react';
import { graph, message } from '../lib/staff';
import { useWebLocale } from './WebLocale';
import { formatMinor } from '../lib/format-minor';
import { Alert } from './ui';

type Period = 'week' | 'month' | 'year';
type Overview = {
  first: string;
  last: string;
  currency: string;
  unit: 'month' | 'week' | 'day';
  revenue: { currency: string; bucket: string; minor: string; invoices: number }[] | null;
  jobs: number | null;
  clients: number | null;
  sources: { label: string; n: number }[] | null;
  services: { label: string; currency: string; minor: string }[] | null;
};
const dates = (s: string) => new Date(s + 'T12:00:00Z');
function intervals(data: Overview) {
  const date = dates(data.first),
    end = dates(data.last),
    keys: string[] = [];
  if (data.unit === 'week') date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  while (date <= end) {
    keys.push(date.toISOString().slice(0, 10));
    if (data.unit === 'month') date.setUTCMonth(date.getUTCMonth() + 1);
    else date.setUTCDate(date.getUTCDate() + (data.unit === 'week' ? 7 : 1));
  }
  return keys;
}
export default function ReportOverview() {
  const { t, locale } = useWebLocale();
  const [period, setPeriod] = useState<Period>('month'),
    [data, setData] = useState<Overview>();
  const [currency, changeCurrency] = useState(''),
    [selected, select] = useState(''),
    [error, setError] = useState(''),
    [retry, refresh] = useState(0);
  useEffect(() => {
    let live = true;
    setError('');
    setData(undefined);
    select('');
    graph<{ staffReportOverview: Overview }>('query($p:String!){staffReportOverview(period:$p)}', {
      p: period,
    })
      .then(({ staffReportOverview: d }) => {
        if (live) {
          setData(d);
          changeCurrency(d.currency);
        }
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [period, retry]);
  const currencies = data
    ? [
        ...new Set([
          data.currency,
          ...(data.revenue ?? []).map((r) => r.currency),
          ...(data.services ?? []).map((s) => s.currency),
        ]),
      ]
    : [];
  const money = (minor: string | bigint) => formatMinor(minor, currency || 'USD', locale);
  const label = (s: string, monthOnly = false) =>
    dates(s).toLocaleDateString(locale, {
      month: 'short',
      ...(!monthOnly ? { day: 'numeric' as const } : {}),
      timeZone: 'UTC',
    });
  const revenue = data?.revenue?.filter((r) => r.currency === currency) ?? [];
  const total = revenue.reduce((sum, r) => sum + BigInt(r.minor), 0n),
    invoices = revenue.reduce((sum, r) => sum + r.invoices, 0);
  const bars = data
    ? intervals(data).map((key) => ({
        key,
        amount: BigInt(revenue.find((r) => r.bucket === key)?.minor ?? 0),
      }))
    : [];
  const maximum = Math.max(1, ...bars.map((b) => Math.abs(Number(b.amount))));
  const active = bars.find((b) => b.key === selected) ?? bars.at(-1);
  const services = data?.services?.filter((r) => r.currency === currency).slice(0, 5);
  const sourceTotal = data?.sources?.reduce((sum, r) => sum + r.n, 0) ?? 0;
  return (
    <section className="report-overview" aria-label={t('Reporting overview')}>
      <header className="office-heading">
        <div>
          <h1>{t('Reports')}</h1>
          {data && (
            <p>
              {label(data.first)} – {label(data.last)}, {data.last.slice(0, 4)}
            </p>
          )}
        </div>
        <div className="office-filters">
          {(['week', 'month', 'year'] as const).map((p, i) => (
            <button type="button" key={p} aria-pressed={period === p} onClick={() => setPeriod(p)}>
              {t(['This week', 'Last month', 'This year'][i])}
            </button>
          ))}
          {currencies.length > 1 && (
            <select
              className="fw-input"
              aria-label={t('Report currency')}
              value={currency}
              onChange={(e) => changeCurrency(e.target.value)}
            >
              {currencies.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          )}
        </div>
      </header>
      <Alert>{t(error)}</Alert>
      {error && (
        <button className="secondary" onClick={() => refresh((n) => n + 1)}>
          {t('Retry')}
        </button>
      )}
      {!data && !error && <p role="status">{t('Loading reports…')}</p>}
      {data && (
        <>
          <dl className="report-kpis">
            {[
              [t('Pre-tax invoiced'), data.revenue !== null ? money(total) : null],
              [t('Jobs closed'), data.jobs],
              [
                t('Average invoice'),
                data.revenue !== null && invoices
                  ? money((total + BigInt(Math.floor(invoices / 2))) / BigInt(invoices))
                  : null,
              ],
              [t('New clients'), data.clients],
            ].map(([key, val]) => (
              <div className="fw-card" key={key}>
                <dt>{key}</dt>
                <dd>{val ?? '—'}</dd>
              </div>
            ))}
          </dl>
          {data.revenue !== null && (
            <section className="fw-card revenue-chart">
              <header>
                <div>
                  <h2>{t('Invoiced revenue')}</h2>
                  <p>{t('Pre-tax value by issue date')}</p>
                </div>
                {active && (
                  <output aria-live="polite">
                    {label(active.key, data.unit === 'month')} <strong>{money(active.amount)}</strong>
                  </output>
                )}
              </header>
              {revenue.length ? (
                <div className="revenue-bars">
                  {bars.map((b) => (
                    <button
                      type="button"
                      key={b.key}
                      aria-pressed={active?.key === b.key}
                      aria-label={label(b.key) + ' · ' + money(b.amount)}
                      onClick={() => select(b.key)}
                      onFocus={() => select(b.key)}
                      onPointerEnter={() => select(b.key)}
                    >
                      <span className="bar-track">
                        <span
                          style={{ height: Math.max(1, (Math.abs(Number(b.amount)) / maximum) * 100) + '%' }}
                        />
                      </span>
                      <small>{label(b.key, data.unit === 'month')}</small>
                    </button>
                  ))}
                </div>
              ) : (
                <p className="empty">{t('No issued invoices in this period.')}</p>
              )}
            </section>
          )}
          <div className="report-breakdowns">
            {services && (
              <section className="fw-card">
                <h2>{t('What each service earns')}</h2>
                {services.length ? (
                  <table className="fw-table">
                    <thead>
                      <tr>
                        <th>{t('Service')}</th>
                        <th data-align="number">{t('Invoiced')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {services.map((s) => (
                        <tr key={s.label}>
                          <td>{s.label}</td>
                          <td data-align="number">{money(s.minor)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <p>{t('No invoiced line items in this period.')}</p>
                )}
              </section>
            )}
            {data.sources && (
              <section className="fw-card">
                <h2>{t('How new clients found you')}</h2>
                {sourceTotal ? (
                  <ul className="source-list">
                    {data.sources.slice(0, 5).map((s) => (
                      <li key={s.label}>
                        <span>{s.label}</span>
                        <strong>{Math.round((s.n * 100) / sourceTotal)}%</strong>
                        <progress value={s.n} max={sourceTotal} aria-label={s.label} />
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p>{t('No new clients in this period.')}</p>
                )}
              </section>
            )}
          </div>
        </>
      )}
    </section>
  );
}
