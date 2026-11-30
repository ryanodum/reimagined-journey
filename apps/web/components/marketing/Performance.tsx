'use client';
import { useState, useEffect } from 'react';
import { graph, message } from '../../lib/staff';
type Summary = {
  start: string;
  end: string;
  visits90: number | null;
  visitors90: number | null;
  requests90: number | null;
  liveSites: number | null;
  connectedProfiles: number;
  campaignReceipts: number | null;
  actions: { label: string; tab: string }[];
  bySource: { name: string; leads30: number; firstJobRevenue90: string | null }[];
};
export function Performance({ choose }: { choose: (tab: string) => void }) {
  const [v, setV] = useState<Summary | null>(null),
    [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    graph<{ marketingPerformance: Summary }>(
      'query{marketingPerformance{start end visits90 visitors90 requests90 liveSites connectedProfiles campaignReceipts actions{label tab} bySource{name leads30 firstJobRevenue90}}}'
    )
      .then((r) => {
        if (live) setV(r.marketingPerformance);
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, []);
  return (
    <section className="studio-panel">
      <h2>Marketing performance</h2>
      {error && <p role="alert">{error}</p>}
      {v && (
        <>
          <p>
            {v.start} through {v.end}
          </p>
          <dl className="studio-row">
            {[
              ['Website visits', v.visits90],
              ['Unique consenting visitors', v.visitors90],
              ['Website requests', v.requests90],
              ['Connected Google profiles', v.connectedProfiles],
              ['Campaign email deliveries', v.campaignReceipts]
            ]
              .filter(([, n]) => n !== null)
              .map(([l, n]) => (
                <div key={String(l)}>
                  <dt>{l}</dt>
                  <dd>{n}</dd>
                </div>
              ))}
          </dl>
          <h3>Lead sources</h3>
          <table>
            <thead>
              <tr>
                <th>Source</th>
                <th>Leads · 30 days</th>
                <th>First-job revenue · 90 days</th>
              </tr>
            </thead>
            <tbody>
              {v.bySource.map((s) => (
                <tr key={s.name}>
                  <td>{s.name}</td>
                  <td>{s.leads30}</td>
                  <td>
                    {s.firstJobRevenue90 === null
                      ? 'Restricted'
                      : (Number(s.firstJobRevenue90) / 100).toLocaleString(undefined, {
                          minimumFractionDigits: 2,
                          maximumFractionDigits: 2
                        })}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {v.actions.length > 0 && (
            <>
              <h3>Recommended actions</h3>
              <ul>
                {v.actions.map((a) => (
                  <li key={a.tab}>
                    {a.tab === 'Campaigns' ? (
                      <a href="/marketing/retention">{a.label}</a>
                    ) : a.tab === 'Website' ? (
                      <a href="/website">{a.label}</a>
                    ) : (
                      <button className="text-button" onClick={() => choose(a.tab)}>
                        {a.label}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </section>
  );
}
