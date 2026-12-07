'use client';
import { useEffect, useState } from 'react';
import { graph, message } from '../../lib/staff';
import { Alert } from '../ui';
import { iso, minor, mutate, today, uid, val, type Home, type Action, type Entry } from './model';
import { TimeWeek } from './TimeWeek';
export default function TimePanel({
  home,
  action,
  revision,
  onPayroll
}: {
  home: Home;
  action: Action;
  revision: number;
  onPayroll?: () => void;
}) {
  const [member, setMember] = useState(home.viewerId),
    [from, setFrom] = useState(today()),
    [to, setTo] = useState(today()),
    [entries, setEntries] = useState<Entry[]>([]),
    [error, setError] = useState(''),
    [editing, setEditing] = useState<Entry>(),
    [checked, setChecked] = useState<string[]>([]);
  const [visit, setVisit] = useState(''),
    [category, setCategory] = useState('general');
  const items = home.categories.length
    ? home.categories.filter((c) => c.enabled)
    : [
        { code: 'general', label: 'General' },
        { code: 'visit', label: 'Visit' },
        ...(home.canConfigureCategories
          ? ['driving', 'office', 'supplies', 'break'].map((code) => ({
              code,
              label: code === 'break' ? 'Unpaid break' : code
            }))
          : [])
      ];
  useEffect(() => {
    let live = true;
    setError('');
    setChecked([]);
    setEntries([]);
    if (member && from && to)
      graph<{ workforceTime: Entry[] }>(
        'query($m:ID!,$s:String!,$e:String!){workforceTime(memberId:$m,start:$s,end:$e)}',
        { m: member, s: from, e: to }
      )
        .then((r) => {
          if (live) setEntries(r.workforceTime);
        })
        .catch((e) => {
          if (live) setError(message(e));
        });
    return () => {
      live = false;
    };
  }, [member, from, to, revision]);
  const local = (s: string) =>
    new Date(Date.parse(s) - new Date(s).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  return (
    <>
      <TimeWeek
        timezone={home.timezone}
        revision={revision}
        onPayroll={onPayroll}
        onSelect={(id, first, last) => {
          setMember(id);
          setFrom(first);
          setTo(last);
          setEditing(undefined);
          document.getElementById('worker-timesheet')?.scrollIntoView({ block: 'start' });
        }}
      />
      <section className="wf-card" id="worker-timesheet">
        <h2>Timesheets</h2>
        <div className="wf-fields">
          <label>
            Team member
            <select
              value={member}
              onChange={(e) => {
                setMember(e.target.value);
                setEditing(undefined);
              }}
            >
              {home.members.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            From
            <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label>
            Through
            <input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} />
          </label>
        </div>
        <Alert>{error}</Alert>
        <div className="wf-scroll">
          <table>
            <thead>
              <tr>
                <th>Activity</th>
                <th>Local time</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.id}>
                  <td>
                    {home.canApprove && e.endedAt && !e.approvedAt && (
                      <input
                        aria-label={'Select ' + e.category + ' for approval'}
                        type="checkbox"
                        checked={checked.includes(e.id)}
                        onChange={(event) =>
                          setChecked((v) =>
                            event.target.checked ? [...v, e.id] : v.filter((i) => i !== e.id)
                          )
                        }
                      />
                    )}{' '}
                    {e.category}
                    <small>{e.note}</small>
                  </td>
                  <td>
                    {new Date(e.startedAt).toLocaleString()} –{' '}
                    {e.endedAt ? new Date(e.endedAt).toLocaleTimeString() : 'Running'}
                  </td>
                  <td>{e.paidAt ? 'Paid' : e.approvedAt ? 'Approved' : e.source === 'offline_timer' ? 'Review offline time' : 'Open'}</td>
                  <td>
                    {e.source === 'manual' && !e.approvedAt && (
                      <>
                        <button onClick={() => setEditing(e)}>Edit</button>
                        <button
                          onClick={() => {
                            if (window.confirm('Delete this manual time entry?'))
                              void action(
                                () =>
                                  mutate('deleteManualTime', 'WorkDeleteInput', {
                                    entryId: e.id,
                                    memberId: member,
                                    expectedVersion: e.version
                                  }),
                                'Time entry deleted.'
                              );
                          }}
                        >
                          Delete
                        </button>
                      </>
                    )}
                    {e.source !== 'manual' && !e.endedAt && member === home.viewerId && (
                      <button
                        onClick={() =>
                          void action(
                            () =>
                              mutate(
                                'workTimer',
                                'WorkTimerInput',
                                {
                                  timerId: e.id,
                                  memberId: member,
                                  visitId: e.visitId ?? undefined,
                                  action: 'stop'
                                },
                                'id'
                              ),
                            'Timer stopped.'
                          )
                        }
                      >
                        Stop timer
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!entries.length && !error && <p>No entries in this date range.</p>}
        {checked.length > 0 && (
          <button
            onClick={() =>
              void action(
                () => mutate('approveWorkTime', 'WorkApproval', { entryIds: checked }),
                'Time approved.'
              )
            }
          >
            Approve selected entries
          </button>
        )}
      </section>
      <div className="wf-grid">
        <form
          className="wf-card"
          key={editing?.id ?? 'new'}
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            void action(async () => {
              await mutate(
                'saveManualTime',
                'WorkManualInput',
                {
                  memberId: member,
                  entryId: editing?.id,
                  expectedVersion: editing?.version,
                  jobId: val(f, 'job') || undefined,
                  startedAt: iso(val(f, 'start')),
                  endedAt: iso(val(f, 'end')),
                  note: val(f, 'note'),
                  category: val(f, 'category')
                },
                'id'
              );
              setFrom(val(f, 'start').slice(0, 10));
              setTo(val(f, 'end').slice(0, 10));
              setEditing(undefined);
            }, 'Time saved.');
          }}
        >
          <h2>{editing ? 'Edit time' : 'Log time'}</h2>
          <label>
            Activity
            <select
              name="category"
              defaultValue={items.find((i) => i.label === editing?.category)?.code ?? 'general'}
            >
              {items
                .filter((i) => i.code !== 'visit')
                .map((i) => (
                  <option key={i.code} value={i.code}>
                    {i.label}
                  </option>
                ))}
            </select>
          </label>
          <label>
            Job
            <select name="job" defaultValue={editing?.jobId ?? ''}>
              <option value="">General time</option>
              {home.jobs.map((j) => (
                <option key={j.id} value={j.id}>
                  {j.title}
                </option>
              ))}
            </select>
          </label>
          <label>
            Start (device time)
            <input
              type="datetime-local"
              name="start"
              required
              defaultValue={editing ? local(editing.startedAt) : from + 'T08:00'}
            />
          </label>
          <label>
            End (device time)
            <input
              type="datetime-local"
              name="end"
              required
              defaultValue={editing?.endedAt ? local(editing.endedAt) : from + 'T16:00'}
            />
          </label>
          <label>
            Note
            <input name="note" maxLength={2000} defaultValue={editing?.note} />
          </label>
          <button>Save time</button>
          {editing && (
            <button type="button" onClick={() => setEditing(undefined)}>
              Cancel edit
            </button>
          )}
        </form>
        <form
          className="wf-card"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            void action(
              () =>
                mutate(
                  'workTimer',
                  'WorkTimerInput',
                  {
                    timerId: uid(),
                    memberId: home.viewerId,
                    action: 'start',
                    category,
                    visitId: category === 'visit' ? visit : undefined,
                    breakMinutes:
                      category === 'break' && val(f, 'minutes') ? Number(val(f, 'minutes')) : undefined
                  },
                  'id'
                ),
              'Timer started.'
            );
          }}
        >
          <h2>My timer</h2>
          <label>
            Activity
            <select value={category} onChange={(e) => setCategory(e.target.value)}>
              {items.map((i) => (
                <option key={i.code} value={i.code}>
                  {i.label}
                </option>
              ))}
            </select>
          </label>
          {category === 'visit' && (
            <label>
              Assigned visit
              <select required value={visit} onChange={(e) => setVisit(e.target.value)}>
                <option value="">Choose a visit</option>
                {home.visits.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.title}
                  </option>
                ))}
              </select>
            </label>
          )}
          {category === 'break' && (
            <label>
              Reminder after (minutes)
              <input name="minutes" min="1" max="1440" type="number" />
            </label>
          )}
          <button>Start timer</button>
        </form>
        {home.canSetRates && (
          <form
            className="wf-card"
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              void action(
                () =>
                  mutate('setWorkforceLaborRate', 'WorkRateInput', {
                    memberId: member,
                    effectiveAt: iso(val(f, 'at')),
                    hourlyMinor: minor(val(f, 'rate'), home.currency)
                  }),
                'Hourly rate saved.'
              );
            }}
          >
            <h2>Labor rate</h2>
            <p>{home.members.find((m) => m.id === member)?.name}</p>
            <label>
              Hourly cost ({home.currency})<input required name="rate" type="number" step=".01" min="0" />
            </label>
            <label>
              Effective from
              <input name="at" required type="datetime-local" />
            </label>
            <button>Set hourly rate</button>
          </form>
        )}
        {home.canConfigureCategories && (
          <form
            className="wf-card"
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              void action(
                () =>
                  mutate('configureWorkCategory', 'WorkCategoryInput', {
                    id: val(f, 'existing') || undefined,
                    label: val(f, 'label'),
                    enabled: f.has('enabled')
                  }),
                'Activity updated.'
              );
            }}
          >
            <h2>Activity categories</h2>
            <label>
              Activity
              <select name="existing">
                <option value="">New custom activity</option>
                {home.categories
                  .filter((c) => !['visit', 'general', 'break'].includes(c.code))
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              Display label
              <input name="label" required maxLength={80} />
            </label>
            <label>
              <input name="enabled" type="checkbox" defaultChecked /> Available to field staff
            </label>
            <button>Save activity</button>
          </form>
        )}
        {home.crewClockEnabled !== null && (
          <form
            className="wf-card"
            onSubmit={(e) => {
              e.preventDefault();
              const enabled = new FormData(e.currentTarget).has('enabled');
              void action(
                () => mutate('configureWorkCrewClock', 'CrewClockSetting', { enabled }),
                'Crew clock settings saved.'
              );
            }}
          >
            <h2>Crew clock controls</h2>
            <label>
              <input name="enabled" type="checkbox" defaultChecked={home.crewClockEnabled} /> Allow authorized
              mobile users to clock selected workers in or out together
            </label>
            <button>Save crew clock settings</button>
          </form>
        )}
        {home.locationConfig && (
          <form
            className="wf-card"
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              void action(
                () =>
                  mutate('configureWorkLocation', 'WorkLocationConfig', {
                    mode: val(f, 'mode'),
                    radiusM: Number(val(f, 'radius'))
                  }),
                'Location timer settings saved.'
              );
            }}
          >
            <h2>Location timers</h2>
            <label>
              When a worker crosses a visit boundary
              <select name="mode" defaultValue={home.locationConfig.mode}>
                <option value="off">Off</option>
                <option value="remind">Remind the worker</option>
                <option value="automatic">Start or stop visit time</option>
              </select>
            </label>
            <label>
              Radius (metres)
              <input
                name="radius"
                type="number"
                min="10"
                max="2000"
                required
                defaultValue={home.locationConfig.radiusM}
              />
            </label>
            <button>Save location settings</button>
          </form>
        )}
        <section className="wf-card">
          <h2>Field action waypoints</h2>
          <WaypointList memberId={member} from={from} to={to} />
        </section>
      </div>
    </>
  );
}

function WaypointList({ memberId, from, to }: { memberId: string; from: string; to: string }) {
  const [points, setPoints] =
      useState<
        { id: string; kind: string; title: string; observedAt: string; latitude: number; longitude: number }[]
      >(),
    [error, setError] = useState('');
  useEffect(() => {
    setPoints(undefined);
    setError('');
  }, [from, to, memberId]);
  async function load() {
    try {
      setError('');
      const r = await graph<{ workActionWaypoints: NonNullable<typeof points> }>(
        'query($m:ID!,$s:String!,$e:String!){workActionWaypoints(memberId:$m,start:$s,end:$e)}',
        { m: memberId, s: from, e: to }
      );
      setPoints(r.workActionWaypoints);
    } catch (e) {
      setError(message(e));
    }
  }
  return (
    <>
      <button onClick={() => void load()}>View waypoint history</button>
      <Alert>{error}</Alert>
      {points?.length === 0 && <p>No field action waypoints in this range.</p>}
      {points && points.length > 0 && (
        <ol>
          {points.map((p) => (
            <li key={p.id}>
              <strong>{p.title}</strong> · {p.kind.replace('_', ' ')} ·{' '}
              {new Date(p.observedAt).toLocaleString()} ·{' '}
              <a
                href={
                  'https://www.openstreetmap.org/?mlat=' +
                  p.latitude +
                  '&mlon=' +
                  p.longitude +
                  '#map=17/' +
                  p.latitude +
                  '/' +
                  p.longitude
                }
                target="_blank"
                rel="noreferrer"
              >
                View on map
              </a>
            </li>
          ))}
        </ol>
      )}
    </>
  );
}
