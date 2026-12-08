'use client';
import { DispatchProPanel } from '../DispatchProPanel';
import { useWebLocale } from '../WebLocale';
import '../operations.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Feedback } from '../ui';
import { OfficeOperations, useOfficeOperations } from '../OfficeOperations';
import { message } from '../../lib/staff';
import { CalendarTools, type CalendarPreferences } from '../CalendarTools';
import { TeamBoard } from './TeamBoard';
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
  const { t, locale } = useWebLocale();
  const [day, setDay] = useState(''),
    [zone, setZone] = useState('UTC'),
    [weekStart,setWeekStart] = useState(1),
    [layout, setLayout] = useState<CalendarLayout>('day'),
    [teamView, setTeamView] = useState(true);
  const [recommend, setRecommend] = useState(false);
  const [showCompactTools, setShowCompactTools] = useState(false);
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

  const board = useRef<HTMLElement>(null);
  const editorOrigin = useRef<{ element: HTMLElement | null; itemId?: string } | null>(null);
  const returnToEditorOrigin = useRef(false);

  function openEditor(items: Item[]) {
    editorOrigin.current = {
      element: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      itemId: items.length === 1 ? items[0].id : undefined
    };
    returnToEditorOrigin.current = false;
    setPanel({ type: 'edit', items });
  }
  function closeEditor() {
    returnToEditorOrigin.current = true;
    setPanel(null);
  }
  useEffect(() => {
    if (panel?.type === 'edit') {
      board.current?.querySelector<HTMLButtonElement>('.dc-inspector header button')?.focus();
    }
  }, [panel]);
  useEffect(() => {
    if (panel || loading || !returnToEditorOrigin.current) return;
    const origin = editorOrigin.current;
    const moved = origin?.itemId && board.current?.querySelector<HTMLButtonElement>(
      '[data-open-schedule-item="' + CSS.escape(origin.itemId) + '"]'
    );
    const target = origin?.element?.isConnected ? origin.element : moved || board.current?.querySelector<HTMLHeadingElement>('h1');
    if (target) target.focus();
    editorOrigin.current = null;
    returnToEditorOrigin.current = false;
  }, [panel, loading]);

  const linkedItem=useRef<string|null>(null);
  useEffect(()=>{
    const selected=items.find(i=>i.id===linkedItem.current);
    if(selected){linkedItem.current=null;openEditor([selected]);}
  },[items]);
  const routeView = useRef<CalendarLayout | 'team' | null>(null);
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    setShowCompactTools(['preferences', 'calendar-feeds', 'day-sheet'].includes(q.get('tools') ?? ''));
    linkedItem.current=q.get('item');
    const requestedDate = q.get('date') ?? '';
    const parsed = new Date(requestedDate + 'T12:00:00Z');
    if (
      /^\d{4}-\d{2}-\d{2}$/.test(requestedDate) &&
      Number.isFinite(parsed.getTime()) &&
      parsed.toISOString().slice(0, 10) === requestedDate
    )
      setDay(requestedDate);
    const requestedView = q.get('view');
    if (
      requestedView === 'team' ||
      requestedView === 'day' ||
      requestedView === 'week' ||
      requestedView === 'month' ||
      requestedView === 'map'
    ) {
      routeView.current = requestedView;
      setTeamView(requestedView === 'team');
      setLayout(requestedView === 'team' ? 'day' : requestedView);
    }
  }, []);
  const applyPreferences = useCallback((p: CalendarPreferences) => {
    setPrefs(p);
    const view = routeView.current ?? (p.revision === 0 ? 'team' : p.layout);
    routeView.current = null;
    setLayout(view === 'team' ? 'day' : view);
    setTeamView(view === 'team');
  }, []);
  const loadResources = useCallback(async () => {
    const d = await bootstrap();
    setResources(d.dispatchResources);
    setAccess(d.dispatchAccess);
    setZone(d.dispatchResources.timezone);
    setWeekStart(d.dispatchResources.weekStart);
    setDay((v) => v || todayIn(d.dispatchResources.timezone));
  }, []);
  useEffect(() => {
    loadResources().catch((e) => {
      setError(message(e));
      setLoading(false);
    });
  }, [loadResources]);
  const days = useMemo(() => (day ? dates(day, layout, weekStart) : []), [day, layout, weekStart]),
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
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const invalidate = () => {
      if (document.visibilityState !== 'visible') return;
      clearTimeout(timer);
      timer = setTimeout(() => setRefreshCount((n) => n + 1), 250);
    };
    window.addEventListener('workspace-schedule', invalidate);
    document.addEventListener('visibilitychange', invalidate);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('workspace-schedule', invalidate);
      document.removeEventListener('visibilitychange', invalidate);
    };
  }, []);
  async function refresh() {
    setLoading(true);
    try {
      await loadResources();
      setRefreshCount((n) => n + 1);
    } catch (problem) {
      setLoading(false);
      throw problem;
    }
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
  const submittedItems = useRef(new Map<string, Set<string>>());
  const operations = useOfficeOperations('dispatch', op => {
    const submitted = submittedItems.current.get(op.id);
    submittedItems.current.delete(op.id);
    if (op.state === 'failed') {
      setError(op.errorMessage ?? t('The schedule could not be updated.'));
    } else {
      setNotice(op.affected + t(' appointments updated.'));
      if (submitted) setChosen(current => new Set([...current].filter(item => !submitted.has(item))));
    }
    void refresh().catch(e => setError(message(e)));
  }, Boolean(access?.edit));
  const waitingForSelection = operations.rows.some(op =>
    (op.state === 'queued' || op.state === 'running') &&
    selected.some(item => submittedItems.current.get(op.id)?.has(item.id))
  );
  async function save(changes: ScheduleChange[], id: string) {
    if (changes.length > 1) {
      submittedItems.current.set(id, new Set(changes.map(change => change.itemId)));
      try {
        await operations.submit(id, { kind: 'schedule-bulk', changes });
      } catch (error) {
        submittedItems.current.delete(id);
        throw error;
      }
      return;
    }
    const { bulkChangeSchedule: saved } = await editSchedule(changes, id);
    const changed = new Map(saved.map((item) => [item.id, item]));
    setItems((previous) => [
      ...previous.filter((item) => !changed.has(item.id)),
      ...saved.filter((item) => item.day && from && to && item.day >= from && item.day <= to)
    ]);
    setBacklog((previous) => previous.map((item) => changed.get(item.id) ?? item));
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
      if (
        action.memberId &&
        !i.memberIds.includes(action.memberId) &&
        !i.crewIds.length &&
        i.memberIds.length <= 1
      ) {
        if (!i.canAssign) throw new Error('Use the schedule editor to change this work assignment.');
        c.memberIds = [action.memberId];
      }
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
      if (action.memberId && (i.crewIds.length || i.memberIds.length > 1))
        setNotice('Time updated — edit crew/multi-tech assignments in Job Team');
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
    onOpen: (item: Item) => openEditor([item])
  };
  let label = day ? dayLabel(day, { month: 'long', year: 'numeric' }, locale) : '';
  if (layout === 'week' && from && to)
    label =
      dayLabel(from, { month: 'short', day: 'numeric' }, locale) +
      ' – ' +
      dayLabel(to, { month: 'short', day: 'numeric', year: 'numeric' }, locale);
  if ((layout === 'map' || layout === 'day') && day)
    label = dayLabel(day, { weekday: 'short', month: 'long', day: 'numeric', year: 'numeric' }, locale);
  return (
    <section ref={board} className="dc-shell" data-compact-tools={showCompactTools}>
      {access?.edit && (
        <details onToggle={(e) => setRecommend(e.currentTarget.open)}>
          <summary>Dispatch Pro · Recommend &amp; assign</summary>
          {recommend && (
            <DispatchProPanel
              recommendOnly
              onAssigned={() => void refresh().catch((e) => setError(message(e)))}
            />
          )}
        </details>
      )}
      <header className="dc-title">
        <div>
          <h1 tabIndex={-1}>{t('Schedule')}</h1>
        </div>
        {access?.schedule && (
          <div className="dc-toolbar">
            <div className="dc-date-tools">
              <button
                aria-label={t('Previous period')}
                onClick={() => day && chooseDate(advance(day, layout, -1))}
              >
                ‹
              </button>
              <label className="dc-date-picker">
                {label || 'Schedule date'}
                <input
                  aria-label={t('Schedule date')}
                  type="date"
                  value={day}
                  onChange={(e) => chooseDate(e.target.value)}
                />
              </label>
              <button
                aria-label={t('Next period')}
                onClick={() => day && chooseDate(advance(day, layout, 1))}
              >
                ›
              </button>
              <button onClick={() => chooseDate(todayIn(zone))}>{t('Today')}</button>
            </div>
            <div className="dc-views" aria-label={t('Calendar views')}>
              <button
                aria-pressed={teamView && layout === 'day'}
                onClick={() => {
                  setTeamView(true);
                  setLayout('day');
                  setPanel(null);
                }}
              >
                {t('Team board')}
              </button>
              {(['day', 'week', 'month', 'map'] as const).map((v) => (
                <button
                  key={v}
                  aria-pressed={v === layout && !teamView}
                  onClick={() => {
                    setTeamView(false);
                    setLayout(v);
                    setPanel(null);
                  }}
                >
                  {t(v[0].toUpperCase() + v.slice(1))}
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="dc-actions">
          {access?.schedule && (
            <button
              className="dc-tool-toggle secondary"
              aria-expanded={showCompactTools}
              aria-controls="schedule-filters"
              onClick={() => setShowCompactTools(!showCompactTools)}
            >
              {t('Tools')}
            </button>
          )}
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
      <OfficeOperations rows={operations.rows} unavailable={operations.unavailable} />
      {access && !access.schedule ? (
        <p>Your workspace permissions restrict schedule access.</p>
      ) : (
        <>
          <div className="dc-filterbar" id="schedule-filters">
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
                  <button
                    className="secondary"
                    disabled={waitingForSelection}
                    onClick={() => openEditor(selected)}
                  >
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
              ) : layout === 'day' && teamView ? (
                <TeamBoard
                  day={day}
                  zone={zone}
                  items={visible}
                  members={resources.members.filter(
                    (m) =>
                      (!member || m.id === member) &&
                      (!crew || resources.crews.some((c) => c.id === crew && c.memberIds.includes(m.id))) &&
                      (!prefs?.visibleMembers.length || prefs.visibleMembers.includes(m.id)),
                  )}
                  colors={prefs?.colorRules ?? {}}
                  open={grid.onOpen}
                  drop={drop}
                />
              ) : layout === 'map' ? (
                <ScheduleMap items={visible} routes={routes} open={grid.onOpen} />
              ) : layout === 'month' ? (
                <MonthGrid
                  grid={grid}
                  activeMonth={day.slice(0, 7)}
                  openDay={(d) => {
                    chooseDate(d);
                    setLayout('day');
                    setTeamView(false);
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
                    close={closeEditor}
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
