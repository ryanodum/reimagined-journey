'use client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { graph, message, titleCase } from '../lib/staff';
import './calendar-tools.css';

type Choice = { id: string; name: string };
type CalendarLayout = 'month' | 'week' | 'day' | 'map';
export interface CalendarPreferences {
  layout: CalendarLayout;
  workKinds: string[];
  visibleMembers: string[];
  colorRules: Record<string, string>;
  revision: number;
}
interface WirePreferences extends Omit<CalendarPreferences, 'colorRules'> {
  colors: { key: string; color: string }[];
}
type Feed = { id: string; provider: string; audience: string; kinds: string[]; revokedAt: string | null };
type Props = {
  day: string;
  members: Choice[];
  crews: Choice[];
  onPreferences: (value: CalendarPreferences) => void;
};
const kinds = ['visit', 'assessment', 'task', 'event', 'reminder'];
const defaults: CalendarPreferences = {
  layout: 'week',
  visibleMembers: [],
  workKinds: kinds,
  colorRules: {},
  revision: 0,
};
const prefFields = 'layout workKinds visibleMembers colors{key color} revision';
const feedFields = 'id provider audience kinds revokedAt';
const parse = (w: WirePreferences): CalendarPreferences => ({
  layout: w.layout,
  revision: w.revision,
  workKinds: w.workKinds,
  visibleMembers: w.visibleMembers,
  colorRules: Object.fromEntries(w.colors.map((x) => [x.key, x.color])),
});
function toggle(values: string[], v: string) {
  return values.includes(v) ? values.filter((x) => x !== v) : [...values, v];
}
function CheckGroup({
  legend,
  choices,
  values,
  onChange,
}: {
  legend: string;
  choices: { id: string; name: string }[];
  values: string[];
  onChange: (v: string[]) => void;
}) {
  return (
    <fieldset className="ct-checks">
      <legend>{legend}</legend>
      {choices.map((c) => (
        <label key={c.id}>
          <input
            type="checkbox"
            checked={values.includes(c.id)}
            onChange={() => onChange(toggle(values, c.id))}
          />
          {c.name}
        </label>
      ))}
    </fieldset>
  );
}
const types = kinds.map((k) => ({ id: k, name: titleCase(k) }));
export function CalendarTools({ day, members, crews, onPreferences }: Props) {
  const [section, setSection] = useState(''),
    [p, setP] = useState(defaults),
    [feeds, setFeeds] = useState<Feed[]>([]),
    [ready, setReady] = useState(false),
    [feedsReady, setFeedsReady] = useState(false),
    [preferenceError, setPreferenceError] = useState('');
  const [provider, setProvider] = useState('generic'),
    [audience, setAudience] = useState('mine'),
    [feedKinds, setFeedKinds] = useState(['visit', 'assessment']);
  const [output, setOutput] = useState<{ id: string; url: string } | null>(null),
    [colorKey, setColorKey] = useState('visit');
  const [sheetDay, setSheetDay] = useState(day),
    [sheetCrew, setSheetCrew] = useState(''),
    [sheetMember, setSheetMember] = useState('');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const notify = useRef(onPreferences),
    command = useRef<{ format: string; id: string } | null>(null);
  notify.current = onPreferences;
  useEffect(() => {
    setSheetDay(day);
  }, [day]);
  useEffect(() => {
    const selected = new URLSearchParams(window.location.search).get('tools');
    if (selected) setSection(selected);
    let current = true;
    graph<{ calendarPreferences: WirePreferences }>('query{calendarPreferences{' + prefFields + '}}')
      .then((r) => {
        if (!current) return;
        const pref = parse(r.calendarPreferences);
        setP(pref);
        notify.current(pref);
        setReady(true);
      })
      .catch((e) => {
        if (current) setPreferenceError(message(e));
      });
    return () => {
      current = false;
    };
  }, []);
  useEffect(() => {
    if (section !== 'calendar-feeds') return;
    let current = true;
    setFeedsReady(false);
    graph<{ calendarSubscription: Feed[] }>('query{calendarSubscription{' + feedFields + '}}')
      .then((r) => {
        if (current) {
          setFeeds(r.calendarSubscription);
          setFeedsReady(true);
        }
      })
      .catch((e) => {
        if (current) setError(message(e));
      });
    return () => {
      current = false;
    };
  }, [section]);
  function tab(key: string) {
    setSection(section === key ? '' : key);
    setError('');
    setNotice('');
  }
  async function work(f: () => Promise<void>) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await f();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  function save(e: FormEvent) {
    e.preventDefault();
    void work(async () => {
      const vars = {
        input: {
          layout: p.layout,
          workKinds: p.workKinds,
          visibleMembers: p.visibleMembers,
          colors: Object.entries(p.colorRules).map(([key, color]) => ({ key, color })),
          expectedRevision: p.revision,
        },
      };
      const r = await graph<{ saveCalendarPreferences: WirePreferences }>(
        'mutation($input:CalendarPreferencesInput!){saveCalendarPreferences(input:$input){' +
          prefFields +
          '}}',
        vars,
      );
      const saved = parse(r.saveCalendarPreferences);
      setP(saved);
      notify.current(saved);
      setNotice('Calendar preferences saved.');
    });
  }
  function issue(e: FormEvent) {
    e.preventDefault();
    void work(async () => {
      const format = JSON.stringify([provider, audience, [...feedKinds].sort()]);
      if (command.current?.format !== format) command.current = { format, id: crypto.randomUUID() };
      const r = await graph<{ issueCalendarFeed: { feed: Feed; path: string } }>(
        'mutation($input:CalendarFeedInput!){issueCalendarFeed(input:$input){path feed{' + feedFields + '}}}',
        { input: { commandId: command.current.id, provider, audience, kinds: feedKinds } },
      );
      const { feed, path } = r.issueCalendarFeed;
      setFeeds((existing) => [feed, ...existing.filter((f) => f.id !== feed.id)]);
      setOutput({ id: feed.id, url: new URL(path, window.location.origin).href });
      command.current = null;
      setNotice('Subscription created. Add the link in your calendar app.');
    });
  }
  function revoke(id: string) {
    void work(async () => {
      const r = await graph<{ revokeCalendarFeed: Feed }>(
        'mutation($id:ID!){revokeCalendarFeed(id:$id){' + feedFields + '}}',
        { id },
      );
      setFeeds((existing) => existing.map((f) => (f.id === id ? r.revokeCalendarFeed : f)));
      if (output?.id === id) setOutput(null);
      setNotice('Subscription revoked.');
    });
  }
  const colors = [...types, ...members.map((m) => ({ id: 'member:' + m.id, name: m.name }))];
  const params = new URLSearchParams({ day: sheetDay });
  if (sheetMember) params.set('memberId', sheetMember);
  if (sheetCrew) params.set('crewId', sheetCrew);
  return (
    <section className="calendar-tools" aria-label="Calendar tools">
      <nav aria-label="Calendar options">
        {[
          ['preferences', 'Calendar preferences'],
          ['calendar-feeds', 'Calendar subscriptions'],
          ['day-sheet', 'Print day sheet'],
        ].map(([key, label]) => (
          <button key={key} type="button" aria-expanded={section === key} onClick={() => tab(key)}>
            {label}
          </button>
        ))}
      </nav>
      {error && <p role="alert">{error}</p>}
      {section === 'preferences' && preferenceError && <p role="alert">{preferenceError}</p>}
      {notice && <p role="status">{notice}</p>}
      {section === 'preferences' && !ready && !preferenceError && <p role="status">Loading preferences…</p>}
      {section === 'preferences' && ready && (
        <form onSubmit={save}>
          <h2>Calendar preferences</h2>
          <label>
            Default layout
            <select
              aria-label="Default layout"
              value={p.layout}
              onChange={(e) => setP({ ...p, layout: e.target.value as CalendarLayout })}
            >
              {['month', 'week', 'day', 'map'].map((x) => (
                <option key={x} value={x}>
                  {titleCase(x)}
                </option>
              ))}
            </select>
          </label>
          <CheckGroup
            legend="Visible work types"
            choices={types}
            values={p.workKinds}
            onChange={(workKinds) => setP({ ...p, workKinds })}
          />
          <CheckGroup
            legend="Team filter · empty selection shows everyone available to you"
            choices={members}
            values={p.visibleMembers}
            onChange={(visibleMembers) => setP({ ...p, visibleMembers })}
          />
          <div className="ct-row">
            <label>
              Color rule
              <select aria-label="Color rule" value={colorKey} onChange={(e) => setColorKey(e.target.value)}>
                {colors.map((x) => (
                  <option value={x.id} key={x.id}>
                    {x.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Calendar color
              <input
                type="color"
                value={p.colorRules[colorKey] ?? '#38664d'}
                onChange={(e) => setP({ ...p, colorRules: { ...p.colorRules, [colorKey]: e.target.value } })}
              />
            </label>
            {p.colorRules[colorKey] && (
              <button
                type="button"
                onClick={() => {
                  const rules = { ...p.colorRules };
                  delete rules[colorKey];
                  setP({ ...p, colorRules: rules });
                }}
              >
                Reset color
              </button>
            )}
          </div>
          <button className="ct-primary" disabled={!ready || busy}>
            Save preferences
          </button>
        </form>
      )}
      {section === 'calendar-feeds' && (
        <div className="ct-panel">
          <h2>Calendar subscriptions</h2>
          <form onSubmit={issue}>
            <div className="ct-row">
              <label>
                Calendar app
                <select
                  aria-label="Calendar app"
                  value={provider}
                  onChange={(e) => setProvider(e.target.value)}
                >
                  {[
                    ['generic', 'Other iCal app'],
                    ['google', 'Google Calendar'],
                    ['apple', 'Apple Calendar'],
                    ['outlook', 'Outlook'],
                  ].map(([v, l]) => (
                    <option key={v} value={v}>
                      {l}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Appointments to publish
                <select
                  aria-label="Appointments to publish"
                  value={audience}
                  onChange={(e) => setAudience(e.target.value)}
                >
                  <option value="mine">Assigned to me</option>
                  <option value="permitted">All I can view</option>
                </select>
              </label>
            </div>
            <CheckGroup
              legend="Published appointment types"
              choices={types}
              values={feedKinds}
              onChange={setFeedKinds}
            />
            <p>
              The private link shares two weeks of history and twenty weeks of upcoming work. Your calendar
              app controls refresh times.
              {provider === 'google' &&
                ' Google typically refreshes about every 12 hours and can show up to 1,111 appointments.'}
            </p>
            <button className="ct-primary" disabled={busy || !feedsReady || !feedKinds.length}>
              Create subscription link
            </button>
          </form>
          {output && (
            <label>
              Subscription URL
              <input readOnly value={output.url} onFocus={(e) => e.target.select()} />
            </label>
          )}
          {output && (
            <button
              type="button"
              onClick={() =>
                void work(async () => {
                  await navigator.clipboard.writeText(output.url);
                  setNotice('Subscription link copied.');
                })
              }
            >
              Copy link
            </button>
          )}
          {feeds
            .filter((f) => !f.revokedAt)
            .map((f) => (
              <div className="ct-feed" key={f.id}>
                <span>
                  <b>{f.provider === 'generic' ? 'iCal' : titleCase(f.provider)}</b> ·{' '}
                  {f.audience === 'mine' ? 'My appointments' : 'Permitted appointments'}
                  <small>{f.kinds.map(titleCase).join(', ')}</small>
                </span>
                <button type="button" disabled={busy} onClick={() => revoke(f.id)}>
                  Revoke link
                </button>
              </div>
            ))}
        </div>
      )}
      {section === 'day-sheet' && (
        <div className="ct-panel">
          <h2>Printable day sheet</h2>
          <div className="ct-row">
            <label>
              Sheet date
              <input type="date" value={sheetDay} onChange={(e) => setSheetDay(e.target.value)} />
            </label>
            <label>
              Sheet crew
              <select
                aria-label="Sheet crew"
                value={sheetCrew}
                onChange={(e) => setSheetCrew(e.target.value)}
              >
                <option value="">All visible crews</option>
                {crews.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Sheet team member
              <select
                aria-label="Sheet team member"
                value={sheetMember}
                onChange={(e) => setSheetMember(e.target.value)}
              >
                <option value="">All visible team members</option>
                {members.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {sheetDay && (
            <a
              href={'/api/staff/schedule/day-sheet?' + params}
              className="ct-primary"
              target="_blank"
              rel="noopener"
            >
              Open day sheet PDF
            </a>
          )}
        </div>
      )}
    </section>
  );
}
