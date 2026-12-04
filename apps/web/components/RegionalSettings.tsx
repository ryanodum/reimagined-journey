'use client';
import { useEffect, useState } from 'react';
import { graph, message } from '../lib/staff';

type Region = {
  country: string;
  currency: string;
  timezone: string;
  weekStart: number;
  dateFormat: string;
  hourCycle: number;
};
const fields = 'country currency timezone weekStart dateFormat hourCycle';
const countries = { US: 'USD', CA: 'CAD', GB: 'GBP', AU: 'AUD', NZ: 'NZD' };
export function RegionalSettings() {
  const [region, setRegion] = useState<Region | null>(null),
    [error, setError] = useState(''),
    [saved, setSaved] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    graph<{ regionalSettings: Region }>('{regionalSettings{' + fields + '}}')
      .then((d) => {
        if (live) setRegion(d.regionalSettings);
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, []);
  function change(patch: Partial<Region>) {
    setRegion((v) => (v ? { ...v, ...patch } : null));
    setSaved('');
  }
  return (
    <main className="page">
      <h1>Regional settings</h1>
      {error && <p role="alert">{error}</p>}
      {saved && <p role="status">{saved}</p>}
      {region && (
        <form
          className="panel form"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError('');
            try {
              const d = await graph<{ updateRegionalSettings: Region }>(
                'mutation($i:RegionalSettingsInput!){updateRegionalSettings(input:$i){' + fields + '}}',
                { i: { ...region, requestId: crypto.randomUUID() } }
              );
              setRegion(d.updateRegionalSettings);
              setSaved('Regional settings saved.');
            } catch (err) {
              setError(message(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          <label>
            Country and currency
            <select
              value={region.country}
              onChange={(e) =>
                change({
                  country: e.target.value,
                  currency: countries[e.target.value as keyof typeof countries],
                })
              }
            >
              {Object.entries(countries).map(([country, currency]) => (
                <option key={country} value={country}>
                  {country} · {currency}
                </option>
              ))}
            </select>
          </label>
          <label>
            Time zone
            <input required value={region.timezone} onChange={(e) => change({ timezone: e.target.value })} />
          </label>
          <label>
            First day of week
            <select value={region.weekStart} onChange={(e) => change({ weekStart: Number(e.target.value) })}>
              {['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map(
                (day, i) => (
                  <option key={day} value={i + 1}>
                    {day}
                  </option>
                )
              )}
            </select>
          </label>
          <label>
            Date format
            <select value={region.dateFormat} onChange={(e) => change({ dateFormat: e.target.value })}>
              {['YYYY-MM-DD', 'MM/DD/YYYY', 'DD/MM/YYYY', 'DD.MM.YYYY', 'DD-MM-YYYY', 'MM-DD-YYYY'].map(
                (v) => (
                  <option key={v}>{v}</option>
                )
              )}
            </select>
          </label>
          <label>
            Clock
            <select value={region.hourCycle} onChange={(e) => change({ hourCycle: Number(e.target.value) })}>
              <option value={12}>12-hour</option>
              <option value={24}>24-hour</option>
            </select>
          </label>
          <button disabled={busy}>Save regional settings</button>
        </form>
      )}
    </main>
  );
}
