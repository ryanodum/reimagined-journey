'use client';
import { useEffect, useState, useRef } from 'react';
import { graph, message } from '../../lib/staff';
import { dispatchCommand, type Item } from './model';
import { Alert } from '../ui';
import './dispatch-backlog.css';
type Stop = { propertyId: string; address: string };
type Master = { revision: string; stops: Stop[] };
export function MasterRoute({
  memberId,
  day,
  items,
  refresh
}: {
  memberId: string;
  day: string;
  items: Item[];
  refresh: () => Promise<void>;
}) {
  const [saved, setSaved] = useState<Master | null>(null),
    [order, setOrder] = useState<Stop[]>([]),
    [shown, setShown] = useState(false),
    [search, setSearch] = useState(''),
    [choices, setChoices] = useState<Stop[]>([]),
    [pick, setPick] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const command = useRef<{ hash: string; id: string } | null>(null),
    generation = useRef(0);
  useEffect(() => {
    generation.current++;
    let live = true;
    setSaved(null);
    setOrder([]);
    setNotice('');
    setError('');
    setBusy(false);
    setPick('');
    setSearch('');
    if (shown && memberId)
      graph<{ masterRoute: Master }>(
        'query($m:ID!){masterRoute(memberId:$m){revision stops{propertyId address}}}',
        { m: memberId }
      )
        .then(({ masterRoute: r }) => {
          if (live) {
            setSaved(r);
            setOrder(r.stops);
          }
        })
        .catch((e) => {
          if (live) setError(message(e));
        });
    return () => {
      live = false;
    };
  }, [memberId, shown]);
  useEffect(() => {
    let live = true;
    setChoices([]);
    setPick('');
    if (!shown) return;
    const timer = setTimeout(() => {
      graph<{ masterRouteProperties: Stop[] }>(
        'query($q:String!){masterRouteProperties(search:$q,limit:30){propertyId address}}',
        { q: search }
      )
        .then((r) => {
          if (live) setChoices(r.masterRouteProperties);
        })
        .catch((e) => {
          if (live) setError(message(e));
        });
    }, 180);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [search, shown]);
  const known = new Map(choices.map((s) => [s.propertyId, s]));
  if (!search.trim())
    for (const item of items) {
      if (item.propertyId && item.address)
        known.set(item.propertyId, { propertyId: item.propertyId, address: item.address });
    }
  const available = [...known.values()].filter((s) => !order.some((o) => o.propertyId === s.propertyId));
  const dirty = saved?.stops.map((s) => s.propertyId).join() !== order.map((s) => s.propertyId).join();
  async function submit(op: 'save' | 'apply') {
    if (!saved || busy) return;
    setError('');
    setNotice('');
    setBusy(true);
    const run = generation.current;
    const body =
      op === 'save'
        ? { memberId, expectedRevision: saved.revision, propertyIds: order.map((s) => s.propertyId) }
        : { memberId, day };
    const hash = JSON.stringify([op, body]);
    if (command.current?.hash !== hash) command.current = { hash, id: crypto.randomUUID() };
    try {
      if (op === 'save') {
        const data = await dispatchCommand<Master>(
          'saveMasterRoute',
          'DispatchMasterInput',
          { ...body, commandId: command.current.id },
          'revision stops{propertyId address}'
        );
        if (run !== generation.current) return;
        setSaved(data);
        setOrder(data.stops);
        setNotice('Property order saved.');
      } else {
        await dispatchCommand(
          'replanRemainingStops',
          'DispatchReplanInput',
          { ...body, commandId: command.current.id },
          'day stops{position visitId}'
        );
        if (run !== generation.current) return;
        await refresh();
        setNotice('Remaining stops reordered.');
      }
      command.current = null;
    } catch (e) {
      if (run === generation.current) setError(message(e));
    } finally {
      if (run === generation.current) setBusy(false);
    }
  }
  function shift(i: number, delta: number) {
    setOrder((old) => {
      const next = [...old];
      [next[i], next[i + delta]] = [next[i + delta], next[i]];
      return next;
    });
  }
  return (
    <section className="db-master" aria-label="Master property route">
      <button className="dc-link" type="button" aria-expanded={shown} onClick={() => setShown(!shown)}>
        {shown ? 'Close master route' : 'Edit master route'}
      </button>
      {shown && (
        <>
          <h3>Master property order</h3>
          <Alert>{error}</Alert>
          {notice && <p role="status">{notice}</p>}
          <fieldset disabled={busy || !saved} className="dc-stack">
            <label>
              Find property
              <input
                type="search"
                aria-label="Find master route property"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </label>
            <label>
              Property to add
              <select value={pick} onChange={(e) => setPick(e.target.value)}>
                <option value="">Choose a property</option>
                {available.map((s) => (
                  <option key={s.propertyId} value={s.propertyId}>
                    {s.address}
                  </option>
                ))}
              </select>
            </label>
            <button
              className="secondary"
              type="button"
              disabled={!pick}
              onClick={() => {
                const add = available.find((s) => s.propertyId === pick);
                if (add) setOrder([...order, add]);
                setPick('');
              }}
            >
              Add property
            </button>
            <ol aria-label="Master property order" className="db-stops">
              {order.map((s, i) => (
                <li key={s.propertyId}>
                  <span>{s.address}</span>
                  <div className="db-order">
                    <button
                      type="button"
                      disabled={!i}
                      aria-label={'Move ' + s.address + ' earlier'}
                      onClick={() => shift(i, -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      disabled={i === order.length - 1}
                      aria-label={'Move ' + s.address + ' later'}
                      onClick={() => shift(i, 1)}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      aria-label={'Remove ' + s.address}
                      onClick={() => setOrder(order.filter((r) => r.propertyId !== s.propertyId))}
                    >
                      ×
                    </button>
                  </div>
                </li>
              ))}
            </ol>
            <button className="secondary" type="button" disabled={!dirty} onClick={() => submit('save')}>
              Save property order
            </button>
            <button
              className="primary"
              type="button"
              disabled={dirty || !order.length}
              onClick={() => submit('apply')}
            >
              Reorder remaining stops
            </button>
          </fieldset>
        </>
      )}
    </section>
  );
}
