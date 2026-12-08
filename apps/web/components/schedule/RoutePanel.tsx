'use client';
import { useRef, useState } from 'react';
import { Alert } from '../ui';
import { graph, message } from '../../lib/staff';
import { dispatchCommand, type Item, type Resources, type Route } from './model';
import { MasterRoute } from './MasterRoute';
import { Panel, commandKey } from './WorkPanels';

export function RoutePanel({
  day,
  items,
  resources,
  routes,
  initialMember,
  refresh,
  close
}: {
  day: string;
  items: Item[];
  resources: Resources;
  routes: Route[];
  initialMember: string;
  refresh: () => Promise<void>;
  close: () => void;
}) {
  const [member, setMember] = useState(initialMember || resources.members[0]?.id || ''),
    [days, setDays] = useState(1),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false);
  const [proposal,setProposal]=useState<{order:string;signature:string}>();
  const [comparison,setComparison]=useState<{label:string;before:string;after:string}[]>([]);
  const [rebalanceDays, setRebalance] = useState(false);
  const [depot, setDepot] = useState(() => ({ startLat: String(resources.routeDepot?.latitude ?? ''), startLon: String(resources.routeDepot?.longitude ?? ''), endLat: '', endLon: '', address: resources.routeDepot?.address ?? '' }));
  const point = (lat: string, lon: string) =>
    lat.trim() && lon.trim() ? { latitude: Number(lat), longitude: Number(lon) } : undefined;
  const startPoint = point(depot.startLat, depot.startLon),
    endPoint = point(depot.endLat, depot.endLon);
  const incomplete = !!depot.startLat !== !!depot.startLon || !!depot.endLat !== !!depot.endLon;
  const key = useRef({ id: '', payload: '' });
  const route = routes.find((r) => r.memberId === member && r.day === day),
    arranged = new Map(route?.stops.map((s) => [s.itemId, s]) ?? []);
  const stops = items
    .filter(
      (i) => i.visitId && i.day === day && i.state === 'open' && !i.startsAt && i.memberIds.includes(member)
    )
    .sort(
      (a, b) =>
        (arranged.get(a.id)?.position ?? Infinity) - (arranged.get(b.id)?.position ?? Infinity) ||
        a.title.localeCompare(b.title)
    );
  async function perform(op: 'pin' | 'optimize', body: Record<string, unknown>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const input = { ...body, commandId: commandKey(key, [op, body]) };
      if (op === 'pin')
        await dispatchCommand(
          'pinRouteEndpoint',
          'DispatchPinInput',
          input,
          'day stops{visitId position pin}'
        );
      else {
        const signature=JSON.stringify(body);
        const expected=proposal?.signature===signature ? proposal.order : null;
        const {review}=await graph<{review:{routes:Route[];order:string}}>(
          'mutation($i:DispatchOptimizeInput!,$order:String){review:reviewOfficeRoutes(input:$i,expectedOrder:$order){order routes{memberId day stops{itemId visitId position pin}}}}',
          {i:input,order:expected});
        const optimized=review.routes;
        const title=(id:string)=>items.find(i=>i.id===id)?.title ?? id;
        setComparison(optimized.map(result=>{
          const before=routes.find(r=>r.memberId===result.memberId && r.day===result.day)?.stops.map(s=>s.itemId)
            ?? items.filter(i=>i.visitId && i.day===result.day && !i.startsAt && i.state==='open' && i.memberIds.includes(result.memberId)).map(i=>i.id);
          return {label:result.day+' · '+(resources.members.find(m=>m.id===result.memberId)?.name || ''),
            before:before.map(title).join(' → ') || '—',after:result.stops.map(s=>title(s.itemId)).join(' → ') || '—'};
        }));
        if (!expected) {
          setProposal({signature,order:review.order});
          setNotice(optimized.length ? 'Review the stop order before saving.' : 'No eligible stops for this selection.');
          return;
        }
      }
      setProposal(undefined);
      await refresh();
      setNotice(op === 'pin' ? 'Route endpoint saved.' : 'Route order saved.');
      key.current = { id: '', payload: '' };
    } catch (e) {
      setProposal(undefined);
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  const routeInput={memberId:member||null,fromDay:day,days,startPoint,endPoint,rebalanceDays};
  const reviewed=proposal?.signature===JSON.stringify(routeInput);
  return (
    <Panel title="Route planning" close={close}>
      <Alert>{error}</Alert>
      {notice && <p role="status">{notice}</p>}
      <fieldset disabled={busy} className="dc-stack">
        <label>
          Route worker
          <select aria-label="Route worker" value={member} onChange={(e) => setMember(e.target.value)}>
            <option value="">Entire team</option>
            {resources.members.map((r) => (
              <option value={r.id} key={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        </label>
        {!member && (
          <p>
            Each active worker’s open anytime visits will be optimized separately. Existing pinned stops are
            preserved.
          </p>
        )}
        {member && (
          <>
            <h3>Anytime visits · {day}</h3>
            {!stops.length && <p>No open anytime visits assigned to this worker on this date.</p>}
            <ol className="dc-stops">
              {stops.map((i) => (
                <li key={i.id}>
                  <strong>{i.title}</strong>
                  <label>
                    Endpoint for {i.title}
                    <select
                      aria-label={'Endpoint for ' + i.title}
                      value={arranged.get(i.id)?.pin ?? ''}
                      onChange={(e) =>
                        perform('pin', {
                          memberId: member,
                          day,
                          visitId: i.visitId,
                          pin: e.target.value || null,
                        })
                      }
                    >
                      <option value="">Flexible stop</option>
                      <option value="first">Pin first</option>
                      <option value="last">Pin last</option>
                    </select>
                  </label>
                </li>
              ))}
            </ol>
          </>
        )}
        <label>
          Optimize from {day}
          <select
            aria-label="Days to optimize"
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
          >
            {Array.from({ length: 7 }, (_, i) => (
              <option key={i} value={i + 1}>
                {i + 1} day{i ? 's' : ''}
              </option>
            ))}
          </select>
        </label>
        {days > 1 && (
          <label>
            <input type="checkbox" checked={rebalanceDays} onChange={(e) => setRebalance(e.target.checked)} />
            Balance flexible visits across selected days
          </label>
        )}
        <fieldset>
          <legend>Route endpoints</legend>
          <label>Default depot address<input value={depot.address} onChange={e=>setDepot({...depot,address:e.target.value,startLat:'',startLon:''})}/></label>
          <details><summary>Coordinate overrides</summary>
          {(
            [
              ['startLat', 'Start latitude'],
              ['startLon', 'Start longitude'],
              ['endLat', 'End latitude'],
              ['endLon', 'End longitude'],
            ] as const
          ).map(([k, label]) => (
            <label key={k}>
              {label}
              <input
                type="number"
                step="any"
                value={depot[k]}
                onChange={(e) => setDepot({ ...depot, [k]: e.target.value })}
              />
            </label>
          ))}
          </details>
          <button
            type="button"
            disabled={!depot.address.trim() || incomplete}
            onClick={async () => {
              if (busy) return;
              setBusy(true);
              setError('');
              try {
                const resolved=startPoint ?? (await graph<{depotCoordinates:{latitude:number;longitude:number}}>(
                  'query($address:String!){depotCoordinates(address:$address)}',{address:depot.address})).depotCoordinates;
                await graph('mutation($i:DispatchDepotInput!){setRouteDepot(input:$i)}', {
                  i: { commandId: crypto.randomUUID(), address: depot.address.trim(), point: resolved },
                });
                setDepot({...depot,startLat:String(resolved.latitude),startLon:String(resolved.longitude)});
                setNotice('Default depot saved.');
                await refresh();
              } catch (e) {
                setError(message(e));
              } finally { setBusy(false); }
            }}
          >
            Save start as default depot
          </button>
        </fieldset>
        <button
          className="primary"
          disabled={!resources.members.length || incomplete || (reviewed && !comparison.length)}
          type="button"
          onClick={() =>
            perform('optimize', routeInput)
          }
        >
          {reviewed ? 'Save reviewed routes' : 'Preview optimized routes'}
        </button>
      </fieldset>
      {comparison.length>0 && <section><h3>Route changes</h3>{comparison.map(r=><div key={r.label}><strong>{r.label}</strong>
        <p>Before · {r.before}</p><p>After · {r.after}</p></div>)}</section>}
      {member && <MasterRoute memberId={member} day={day} items={items} refresh={refresh} />}
    </Panel>
  );
}
export function CrewPanel({
  resources,
  refresh,
  close
}: {
  resources: Resources;
  refresh: () => Promise<void>;
  close: () => void;
}) {
  const [name, setName] = useState(''),
    [editing, setEditing] = useState(''),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false);
  const key = useRef({ id: '', payload: '' });
  async function run(
    name: string,
    type: string,
    body: Record<string, unknown>,
    fields: string,
    success: string
  ) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await dispatchCommand(name, type, { ...body, commandId: commandKey(key, [name, body]) }, fields);
      await refresh();
      setNotice(success);
      key.current = { id: '', payload: '' };
    } catch (e) {
      setError(message(e));
      return false;
    } finally {
      setBusy(false);
    }
    return true;
  }
  return (
    <Panel title="Named crews" close={close}>
      <Alert>{error}</Alert>
      {notice && <p role="status">{notice}</p>}
      <fieldset disabled={busy} className="dc-stack">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (
              await run(
                'saveDispatchCrew',
                'DispatchCrewInput',
                { name: name.trim(), crewId: editing || null },
                'id name',
                'Crew saved.'
              )
            ) {
              setName('');
              setEditing('');
            }
          }}
        >
          <label>
            Crew name
            <input required value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />
          </label>
          <button className="secondary">{editing ? 'Save crew name' : 'Create crew'}</button>
        </form>
        {resources.crews.map((c) => (
          <div key={c.id} className="dc-split">
            <strong>{c.name}</strong>
            <button
              type="button"
              className="dc-link"
              onClick={() => {
                setEditing(c.id);
                setName(c.name);
              }}
            >
              Rename
            </button>
          </div>
        ))}
        <h3>Crew membership</h3>
        <p>Moving a worker updates the crew assignments on their upcoming visits.</p>
        {resources.members.map((m) => (
          <label key={m.id}>
            {m.name}
            <select
              aria-label={'Crew for ' + m.name}
              value={resources.crews.find((c) => c.memberIds.includes(m.id))?.id ?? ''}
              onChange={(e) =>
                run(
                  'moveCrewMember',
                  'DispatchMembershipInput',
                  { memberId: m.id, crewId: e.target.value || null },
                  'members{id} crews{id memberIds}',
                  'Crew assignments updated.'
                )
              }
            >
              <option value="">No crew</option>
              {resources.crews.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
        ))}
      </fieldset>
    </Panel>
  );
}
