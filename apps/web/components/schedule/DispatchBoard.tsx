'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, Feedback } from '../ui';
import { message } from '../../lib/staff';
import { CalendarTools, type CalendarPreferences } from '../CalendarTools';
import { DispatchBacklog } from './DispatchBacklog';
import { MonthGrid, Timeline, type Drop } from './CalendarGrid';
import { ScheduleMap } from './ScheduleMap';
import { NewWork, ScheduleEditor } from './WorkPanels';
import { CrewPanel, RoutePanel } from './RoutePanel';
import {
  addDays,
  advance,
  bootstrap,
  clock,
  dates,
  dayLabel,
  editSchedule,
  fetchRoutes,
  fetchSchedule,
  instantAt,
  kindNames,
  kinds,
  minutesOf,
  todayIn,
  type CalendarLayout,
  type Item,
  type Resources,
  type Access,
  type Route,
  type ScheduleChange
} from './model';
import './schedule.css';

type Inspector = { type: 'edit'; items: Item[] } | { type: 'new' | 'crews' | 'routes' } | null;
export function DispatchBoard() {
  const [day, setDay] = useState(''),
    [zone, setZone] = useState('UTC'),
    [layout, setLayout] = useState<CalendarLayout>('week');
  const [prefs, setPrefs] = useState<CalendarPreferences | null>(null),
    [resources, setResources] = useState<Resources>({ members: [], crews: [] }),
    [access, setAccess] = useState<Access | null>(null);
  const [member, setMember] = useState(''),
    [crew, setCrew] = useState(''),
    [items, setItems] = useState<Item[]>([]),
    [backlog, setBacklog] = useState<Item[]>([]),
    [routes, setRoutes] = useState<Route[]>([]);
  const [chosen, setChosen] = useState<Set<string>>(new Set()),
    [panel, setPanel] = useState<Inspector>(null),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [loading, setLoading] = useState(true),
    [refreshCount, setRefreshCount] = useState(0);

  const applyPreferences = useCallback((p: CalendarPreferences) => {
    setPrefs(p);
    setLayout(p.layout);
  }, []);
  const loadResources = useCallback(async () => {
    const d = await bootstrap();
    setResources(d.dispatchResources);
    setAccess(d.dispatchAccess);
    setZone(d.regionalSettings.timezone);
    setDay((v) => v || todayIn(d.regionalSettings.timezone));
  }, []);
  useEffect(() => {
    loadResources().catch((e) => {
      setError(message(e));
      setLoading(false);
    });
  }, [loadResources]);
  const days = useMemo(() => (day ? dates(day, layout) : []), [day, layout]),
    from = days[0],
    to = days.at(-1);
  useEffect(() => {
    if (!access || !from || !to) return;
    if (!access.schedule) {
      setLoading(false);
      return;
    }
    let current = true;
    setLoading(true);
    setError('');
    const work = fetchSchedule(from, to, member || null, crew || null, layout === 'map'),
      route = access.optimize ? fetchRoutes(from, to, member || null) : Promise.resolve([]);
    Promise.all([work, route])
      .then(([data, rs]) => {
        if (current) {
          setItems(data);
          setRoutes(rs);
        }
      })
      .catch((e) => {
        if (current) {
          setError(message(e));
          setItems([]);
          setRoutes([]);
        }
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [access, from, to, crew, member, layout, refreshCount]);
  async function refresh() {
    await loadResources();
    setRefreshCount((n) => n + 1);
  }
  const matches = (i: Item) =>
    (!prefs || prefs.workKinds.includes(i.kind)) &&
    (!prefs?.visibleMembers.length || i.memberIds.some((m) => prefs.visibleMembers.includes(m))) &&
    (!member || i.memberIds.includes(member)) &&
    (!crew || i.crewIds.includes(crew));
  const visible = useMemo(() => items.filter(matches), [items, prefs, member, crew]),
    queue = useMemo(() => backlog.filter(matches), [backlog, prefs, member, crew]);
  const all = new Map([...visible, ...queue].map((i) => [i.id, i]));
  const selected = [...chosen].flatMap((id) => (all.has(id) ? [all.get(id)!] : []));
  function toggle(id: string) {
    setChosen((old) => {
      const next = new Set(old);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  async function save(changes: ScheduleChange[], id: string) {
    await editSchedule(changes, id);
    setNotice(changes.length === 1 ? 'Schedule updated.' : changes.length + ' appointments updated.');
    setChosen(new Set());
    await refresh();
  }
  async function drop(action: Drop) {
    const i = all.get(action.id);
    if (!i || !i.canEdit) return;
    setError('');
    setNotice('');
    try {
      const c: ScheduleChange = { itemId: i.id, expectedVersion: i.version };
      if (action.mode === 'resize') {
        if (!i.startsAt || i.day !== action.day || action.minutes === null)
          throw new Error('Drag the end within the appointment’s day.');
        const start = Date.parse(i.startsAt),
          end = Date.parse(instantAt(action.day, clock(action.minutes), zone));
        if (end <= start) throw new Error('The end must follow the start.');
        c.durationMinutes = Math.round((end - start) / 60000);
      } else {
        c.day = action.day;
        c.startsAt = action.minutes === null ? null : instantAt(action.day, clock(action.minutes), zone);
      }
      await save([c], crypto.randomUUID());
    } catch (e) {
      setError(message(e));
    }
  }
  function chooseDate(s: string) {
    if (/^\d{4}-\d\d-\d\d$/.test(s)) {
      setDay(s);
      setChosen(new Set());
      setPanel(null);
    }
  }
  const grid = {
    dates: days,
    items: visible,
    zone,
    today: todayIn(zone),
    colors: prefs?.colorRules ?? {},
    selected: chosen,
    onDrop: drop,
    onToggle: toggle,
    onOpen: (item: Item) => setPanel({ type: 'edit', items: [item] })
  };
  let label = day ? dayLabel(day, { month: 'long', year: 'numeric' }) : '';
  if (layout === 'week' && from && to)
    label =
      dayLabel(from, { month: 'short', day: 'numeric' }) +
      ' – ' +
      dayLabel(to, { month: 'short', day: 'numeric', year: 'numeric' });
  if ((layout === 'map' || layout === 'day') && day)
    label = dayLabel(day, { weekday: 'short', month: 'long', day: 'numeric', year: 'numeric' });
  return (
    <section className="dc-shell">
      <header className="dc-title">
        <div>
          <h1>Schedule</h1>
        </div>
        <div className="dc-actions">
          {access?.crew && (
            <button className="secondary" onClick={() => setPanel({ type: 'crews' })}>
              Crews
            </button>
          )}
          {access?.optimize && (
            <button className="secondary" onClick={() => setPanel({ type: 'routes' })}>
              Plan routes
            </button>
          )}
          {access?.edit && (
            <button className="primary" onClick={() => setPanel({ type: 'new' })}>
              Add work
            </button>
          )}
        </div>
      </header>
      <Alert>{error}</Alert>
      <Feedback>{notice}</Feedback>
      {access && !access.schedule ? (
        <p>Your workspace permissions restrict schedule access.</p>
      ) : (
        <>
          <div className="dc-toolbar">
            <div className="dc-date-tools">
              <button
                aria-label="Previous period"
                onClick={() => day && chooseDate(advance(day, layout, -1))}
              >
                ‹
              </button>
              <label className="dc-date-picker">
                {label || 'Schedule date'}
                <input
                  aria-label="Schedule date"
                  type="date"
                  value={day}
                  onChange={(e) => chooseDate(e.target.value)}
                />
              </label>
              <button aria-label="Next period" onClick={() => day && chooseDate(advance(day, layout, 1))}>
                ›
              </button>
              <button onClick={() => chooseDate(todayIn(zone))}>Today</button>
            </div>
            <div className="dc-views" aria-label="Calendar views">
              {(['day', 'week', 'month', 'map'] as const).map((v) => (
                <button
                  key={v}
                  aria-pressed={v === layout}
                  onClick={() => {
                    setLayout(v);
                    setPanel(null);
                  }}
                >
                  {v[0].toUpperCase() + v.slice(1)}
                </button>
              ))}
            </div>
          </div>
          <div className="dc-filterbar">
            <label>
              Worker
              <select
                aria-label="Filter by worker"
                value={member}
                onChange={(e) => {
                  setMember(e.target.value);
                  setChosen(new Set());
                }}
              >
                <option value="">All visible staff</option>
                {resources.members.map((m) => (
                  <option value={m.id} key={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
            {resources.crews.length > 0 && (
              <label>
                Crew
                <select
                  aria-label="Filter by crew"
                  value={crew}
                  onChange={(e) => {
                    setCrew(e.target.value);
                    setChosen(new Set());
                  }}
                >
                  <option value="">All crews</option>
                  {resources.crews.map((m) => (
                    <option value={m.id} key={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {access && day && (
              <CalendarTools
                day={day}
                members={resources.members}
                crews={resources.crews}
                onPreferences={applyPreferences}
              />
            )}
          </div>
          <div className={'dc-workbench' + (panel ? ' with-panel' : '')}>
            <div className="dc-main">
              {!!selected.length && (
                <div className="dc-selected">
                  <strong>{selected.length} selected</strong>
                  <button className="secondary" onClick={() => setPanel({ type: 'edit', items: selected })}>
                    Edit selected work
                  </button>
                  <button className="dc-link" onClick={() => setChosen(new Set())}>
                    Clear selection
                  </button>
                </div>
              )}
              {loading ? (
                <div className="dc-loading" role="status">
                  Loading scheduled work…
                </div>
              ) : layout === 'map' ? (
                <ScheduleMap items={visible} routes={routes} open={grid.onOpen} />
              ) : layout === 'month' ? (
                <MonthGrid
                  grid={grid}
                  activeMonth={day.slice(0, 7)}
                  openDay={(d) => {
                    chooseDate(d);
                    setLayout('day');
                  }}
                />
              ) : (
                <Timeline grid={grid} routes={routes} />
              )}
              <div className="dc-legend" aria-label="Work types">
                {kinds
                  .filter((k) => !prefs || prefs.workKinds.includes(k))
                  .map((k) => (
                    <span key={k}>
                      <i
                        className={'dc-kind-' + k}
                        style={prefs?.colorRules[k] ? { background: prefs.colorRules[k] } : undefined}
                      />
                      {kindNames[k]}
                    </span>
                  ))}
                <small>{zone}</small>
              </div>
              <DispatchBacklog
                grid={grid}
                refreshKey={refreshCount}
                memberId={member || null}
                crewId={crew || null}
                workKinds={prefs?.workKinds}
                visibleMembers={prefs?.visibleMembers}
                onItems={setBacklog}
              />{' '}
            </div>
            {panel && (
              <aside className="dc-inspector">
                {panel.type === 'edit' && access && (
                  <ScheduleEditor
                    key={panel.items.map((i) => i.id + ':' + i.version).join(',')}
                    items={panel.items}
                    resources={resources}
                    access={access}
                    activeDay={day}
                    zone={zone}
                    save={save}
                    close={() => setPanel(null)}
                  />
                )}
                {panel.type === 'new' && (
                  <NewWork
                    day={day}
                    zone={zone}
                    resources={resources}
                    refresh={refresh}
                    close={() => setPanel(null)}
                  />
                )}
                {panel.type === 'crews' && (
                  <CrewPanel resources={resources} refresh={refresh} close={() => setPanel(null)} />
                )}
                {panel.type === 'routes' && (
                  <RoutePanel
                    day={day}
                    resources={resources}
                    items={items}
                    routes={routes}
                    initialMember={member}
                    refresh={refresh}
                    close={() => setPanel(null)}
                  />
                )}
              </aside>
            )}
          </div>
        </>
      )}
    </section>
  );
}
