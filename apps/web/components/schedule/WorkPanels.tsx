'use client';
import { useRef, useState } from 'react';
import Link from 'next/link';
import { message } from '../../lib/staff';
import { Alert } from '../ui';
import {
  clock,
  dispatchCommand,
  gaps,
  instantAt,
  kindNames,
  minutesOf,
  timeText,
  type Access,
  type Item,
  type Resources,
  type Gap,
  type ScheduleChange,
  type Resource
} from './model';

export function Checks({
  label,
  choices,
  ids,
  change
}: {
  label: string;
  choices: Resource[];
  ids: string[];
  change: (ids: string[]) => void;
}) {
  return (
    <fieldset className="dc-checks">
      <legend>{label}</legend>
      {choices.map((c) => (
        <label key={c.id}>
          <input
            type="checkbox"
            checked={ids.includes(c.id)}
            onChange={(e) => change(e.target.checked ? [...ids, c.id] : ids.filter((i) => i !== c.id))}
          />
          {c.name}
        </label>
      ))}
      {!choices.length && <small>No available assignments.</small>}
    </fieldset>
  );
}
export function Panel({
  title,
  close,
  children
}: {
  title: string;
  close: () => void;
  children: React.ReactNode;
}) {
  return (
    <section className="dc-panel" aria-label={title}>
      <header>
        <h2>{title}</h2>
        <button type="button" aria-label={'Close ' + title} onClick={close}>
          ×
        </button>
      </header>
      {children}
    </section>
  );
}
export function commandKey(ref: { current: { payload: string; id: string } }, body: unknown) {
  const payload = JSON.stringify(body);
  if (payload !== ref.current.payload) ref.current = { payload, id: crypto.randomUUID() };
  return ref.current.id;
}
export function ScheduleEditor({
  items,
  resources,
  access,
  activeDay,
  zone,
  save,
  close
}: {
  items: Item[];
  resources: Resources;
  access: Access;
  activeDay: string;
  zone: string;
  save: (changes: ScheduleChange[], id: string) => Promise<void>;
  close: () => void;
}) {
  const multi = items.length > 1,
    first = items[0];
  const [when, setWhen] = useState(
      multi ? 'keep' : first.day ? (first.startsAt ? 'timed' : 'anytime') : 'backlog'
    ),
    [day, setDay] = useState(first.day ?? activeDay);
  const [time, setTime] = useState(first.startsAt ? clock(minutesOf(first.startsAt, zone)) : '09:00'),
    [duration, setDuration] = useState(String(first.durationMinutes));
  const [workers, setWorkers] = useState(multi ? [] : first.directMemberIds),
    [crews, setCrews] = useState(multi ? [] : first.crewIds);
  const [overrideSkillCheck, setOverride] = useState(false);
  const [replace, setReplace] = useState(false),
    [changeDuration, setChangeDuration] = useState(false),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [choices, setChoices] = useState<Gap[] | null>(null);
  const key = useRef({ id: '', payload: '' }),
    canMove = items.every((i) => i.canEdit && i.state === 'open'),
    canAssign = items.every((i) => i.canAssign && i.state === 'open');
  const effective = () => [
    ...new Set([
      ...workers,
      ...crews.flatMap((c) => resources.crews.find((x) => x.id === c)?.memberIds ?? [])
    ])
  ];
  const amount = () => {
    const value = Number(duration);
    if (!Number.isInteger(value) || value < 1 || value > 1440)
      throw new Error('Enter a duration between 1 and 1,440 minutes.');
    return value;
  };
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const changes = items.map((i) => {
        const c: ScheduleChange = { itemId: i.id, expectedVersion: i.version };
        if (canMove && when !== 'keep') {
          c.day = when === 'backlog' ? null : day;
          c.startsAt = when === 'timed' ? instantAt(day, time, zone) : null;
        }
        if (canMove && (!multi || changeDuration)) c.durationMinutes = amount();
        if (canAssign && replace) {
          c.memberIds = workers;
          if (overrideSkillCheck) c.overrideSkillCheck = true;
          if (access.crew) c.crewIds = crews;
        }
        return c;
      });
      if (!changes.some((c) => Object.keys(c).length > 2))
        throw new Error('Choose a timing or assignment change.');
      await save(changes, commandKey(key, changes));
      close();
    } catch (problem) {
      setError(message(problem));
    } finally {
      setBusy(false);
    }
  }
  async function find() {
    setBusy(true);
    setError('');
    try {
      if (!first.propertyId) throw new Error('A service property is required for travel-time suggestions.');
      if (!effective().length) throw new Error('Choose at least one worker to find a common opening.');
      setChoices(
        await gaps({
          date: day,
          memberIds: effective(),
          propertyId: first.propertyId,
          durationMinutes: amount(),
          excludeItemId: first.id
        })
      );
    } catch (problem) {
      setError(message(problem));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Panel title={multi ? 'Edit selected work' : first.title} close={close}>
      {!multi && (
        <div className="dc-detail">
          <strong>
            {kindNames[first.kind]} · {first.state}
          </strong>
          {first.address && <p>{first.address}</p>}
          {['visit', 'assessment'].includes(first.kind) && first.day && (
            <Link href={'/schedule/' + first.id + '/notices'}>Appointment messages</Link>
          )}
          {first.jobId && <Link href={'/jobs/' + first.jobId}>View job</Link>}
          {first.arrivalWindowMinutes != null && <p>Arrival window · {first.arrivalWindowMinutes} minutes</p>}
        </div>
      )}
      {multi && (
        <p>{items.length} appointments selected. Each change applies to all selected appointments.</p>
      )}
      <Alert>{error}</Alert>
      <form onSubmit={submit}>
        <fieldset disabled={busy} className="dc-stack">
          <label>
            Timing
            <select
              aria-label="Timing"
              disabled={!canMove}
              value={when}
              onChange={(e) => {
                setWhen(e.target.value);
                setChoices(null);
              }}
            >
              {multi && <option value="keep">Keep current timing</option>}
              <option value="timed">Fixed appointment</option>
              <option value="anytime">Anytime on a date</option>
              <option value="backlog">Unscheduled backlog</option>
            </select>
          </label>
          {when !== 'backlog' && when !== 'keep' && (
            <label>
              Service date
              <input
                type="date"
                required
                value={day}
                disabled={!canMove}
                onChange={(e) => {
                  setDay(e.target.value);
                  setChoices(null);
                }}
              />
            </label>
          )}
          {when === 'timed' && (
            <label>
              Start time ({zone})
              <input
                type="time"
                required
                value={time}
                disabled={!canMove}
                onChange={(e) => setTime(e.target.value)}
              />
            </label>
          )}
          {multi && canMove && (
            <label className="dc-check">
              <input
                type="checkbox"
                checked={changeDuration}
                onChange={(e) => setChangeDuration(e.target.checked)}
              />
              Change duration
            </label>
          )}
          {(!multi || changeDuration) && (
            <label>
              Duration (minutes)
              <input
                type="number"
                min="1"
                max="1440"
                required
                value={duration}
                disabled={!canMove}
                onChange={(e) => {
                  setDuration(e.target.value);
                  setChoices(null);
                }}
              />
            </label>
          )}
          {canAssign && multi && (
            <label className="dc-check">
              <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
              Replace assignments
            </label>
          )}
          {(!multi || replace) && (
            <fieldset disabled={!canAssign} className="dc-stack">
              <label>
                <input
                  type="checkbox"
                  checked={overrideSkillCheck}
                  onChange={(e) => setOverride(e.target.checked)}
                />
                Override required skills
              </label>
              <Checks
                label="Direct staff assignments"
                choices={resources.members}
                ids={workers}
                change={(v) => {
                  setReplace(true);
                  setWorkers(v);
                  setChoices(null);
                }}
              />
              {(access.crew || crews.length > 0) && (
                <Checks
                  label="Named crews"
                  choices={resources.crews}
                  ids={crews}
                  change={(v) => {
                    setReplace(true);
                    setCrews(v);
                    setChoices(null);
                  }}
                />
              )}
            </fieldset>
          )}
          {access.findTime && !multi && canMove && first.propertyId && (
            <div className="dc-find">
              <button type="button" className="secondary" onClick={find}>
                Find a time
              </button>
              {choices &&
                (!choices.length ? (
                  <p>No common openings on {day}.</p>
                ) : (
                  <div>
                    <p>Available starts</p>
                    {choices.map((g) => (
                      <button
                        key={g.startsAt}
                        type="button"
                        onClick={() => {
                          setTime(clock(minutesOf(g.startsAt, zone)));
                          setWhen('timed');
                          setChoices(null);
                        }}
                      >
                        {timeText(g.startsAt, zone)} · {Math.ceil(g.travelSeconds / 60)} min driving
                      </button>
                    ))}
                  </div>
                ))}
            </div>
          )}
          {(canAssign || canMove) && (
            <button className="primary" disabled={busy} type="submit">
              {busy ? 'Saving…' : multi ? 'Apply changes' : 'Save changes'}
            </button>
          )}
        </fieldset>
      </form>
    </Panel>
  );
}
export function NewWork({
  day,
  zone,
  resources,
  refresh,
  close
}: {
  day: string;
  zone: string;
  resources: Resources;
  refresh: () => Promise<void>;
  close: () => void;
}) {
  const [kind, setKind] = useState('task'),
    [title, setTitle] = useState(''),
    [date, setDay] = useState(day),
    [time, setTime] = useState('09:00'),
    [mode, setMode] = useState('timed'),
    [duration, setDuration] = useState('30'),
    [members, setMembers] = useState<string[]>([]),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const key = useRef({ id: '', payload: '' });
  return (
    <Panel title="Add scheduled work" close={close}>
      <Alert>{error}</Alert>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy) return;
          setBusy(true);
          setError('');
          try {
            const body = {
              kind,
              title: title.trim(),
              day: mode === 'backlog' ? null : date,
              startsAt: mode === 'timed' ? instantAt(date, time, zone) : null,
              timezone: zone,
              durationMinutes: Number(duration),
              memberIds: members
            };
            await dispatchCommand(
              'createCalendarItem',
              'DispatchCreateInput',
              { ...body, commandId: commandKey(key, body) },
              'id version'
            );
            await refresh();
            close();
          } catch (problem) {
            setError(message(problem));
          } finally {
            setBusy(false);
          }
        }}
      >
        <fieldset disabled={busy} className="dc-stack">
          <label>
            Work type
            <select aria-label="Work type" value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="task">Task</option>
              <option value="event">Event</option>
              <option value="reminder">Reminder</option>
            </select>
          </label>
          <label>
            Title
            <input required maxLength={250} value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label>
            Timing
            <select aria-label="Timing" value={mode} onChange={(e) => setMode(e.target.value)}>
              <option value="timed">Fixed appointment</option>
              <option value="anytime">Anytime on a date</option>
              <option value="backlog">Unscheduled backlog</option>
            </select>
          </label>
          {mode !== 'backlog' && (
            <label>
              Service date
              <input type="date" required value={date} onChange={(e) => setDay(e.target.value)} />
            </label>
          )}
          {mode === 'timed' && (
            <label>
              Start time ({zone})
              <input type="time" required value={time} onChange={(e) => setTime(e.target.value)} />
            </label>
          )}
          <label>
            Duration (minutes)
            <input
              type="number"
              min="1"
              max="1440"
              required
              value={duration}
              onChange={(e) => setDuration(e.target.value)}
            />
          </label>
          <Checks label="Assign staff" choices={resources.members} ids={members} change={setMembers} />
          <button className="primary" type="submit">
            Create scheduled item
          </button>
        </fieldset>
      </form>
      <Link href="/jobs/new">Create a job and visits</Link>
    </Panel>
  );
}
