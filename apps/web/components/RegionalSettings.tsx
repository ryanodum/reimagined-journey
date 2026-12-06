'use client';
import { useEffect, useRef, useState } from 'react';
import { message, StaffGraphError } from '../lib/staff';
import { useWorkspaceGraph } from './WorkspaceActor';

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
  const graph = useWorkspaceGraph();
  const [region, setRegion] = useState<Region | null>(null),
    [original, setOriginal] = useState<Region | null>(null),
    [conflict, setConflict] = useState(false),
    [error, setError] = useState(''),
    [saved, setSaved] = useState(''),
    [busy, setBusy] = useState(false);
  const pending = useRef<{ intent: string; id: string } | null>(null);
  useEffect(() => {
    let live = true;
    graph<{ regionalSettings: Region }>('{regionalSettings{' + fields + '}}')
      .then((d) => {
        if (live) { setRegion(d.regionalSettings); setOriginal(d.regionalSettings); }
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [graph]);
  function change(patch: Partial<Region>) {
    setRegion((v) => (v ? { ...v, ...patch } : null));
    setSaved('');
  }
  return (
    <main className="page">
      <h1>Regional settings</h1>
      {error && <p role="alert">{error}</p>}
      {saved && <p role="status">{saved}</p>}
      {conflict && <button type="button" onClick={() => window.location.reload()}>Reload latest settings</button>}
      {region && original && (
        <form
          className="panel form"
          onSubmit={async (e) => {
            e.preventDefault();
            if (busy || conflict) return;
            const changes = Object.entries(region).filter(([key, value]) => original[key as keyof Region] !== value);
            if (!changes.length) return;
            const patch = Object.fromEntries(changes);
            const expected = Object.fromEntries(changes.map(([key]) => [key, original[key as keyof Region]]));
            const intent = JSON.stringify([patch, expected]);
            if (pending.current?.intent !== intent) pending.current = { intent, id: crypto.randomUUID() };
            setBusy(true);
            setError('');
            try {
              const d = await graph<{ updateRegionalSettings: Region }>(
                'mutation($i:RegionalSettingsInput!){updateRegionalSettings(input:$i){' + fields + '}}',
                { i: { ...patch, expected, requestId: pending.current.id } }
              );
              setRegion(d.updateRegionalSettings);
              setOriginal(d.updateRegionalSettings);
              pending.current = null;
              setSaved('Regional settings saved.');
            } catch (err) {
              setConflict(err instanceof StaffGraphError && (err.code === 'CONFLICT' || err.code === 'WORKSPACE_CHANGED'));
              setError(message(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          <fieldset disabled={busy || conflict} style={{display:'contents'}}>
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
          <button disabled={busy || conflict || Object.entries(region).every(([k, v]) => original[k as keyof Region] === v)}>Save regional settings</button>
          </fieldset>
        </form>
      )}
    </main>
  );
}
