'use client';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { graph, message } from '../lib/staff';
import { Alert } from './ui';
type Person = { id: string; name: string; email?: string | null };
type Selection = {
  dataset: string;
  columns: string[];
  dateBasis?: string;
  from?: string | null;
  to?: string | null;
  clientId?: string | null;
  status?: string | null;
};
type Saved = {
  id: string;
  name: string;
  enabled: boolean;
  timezone: string;
  cadence: string;
  time: string;
  nextRun: string;
  recipients: string[];
  selection: Selection;
  runs: { scheduled: string; recipient: string; status: string; detail: string | null }[];
};
type Desk = {
  enabled: boolean;
  owner: boolean;
  supported: string[];
  members: Person[];
  external: Person[];
  schedules: Saved[];
};
const query =
  '{scheduledReportWorkspace{enabled owner supported members{id name} external{id name email} schedules{id name enabled timezone cadence time nextRun recipients selection runs{scheduled recipient status detail}}}}';
export default function ReportSchedules({ selection }: { selection?: Selection }) {
  const [desk, setDesk] = useState<Desk | null>(null),
    [problem, setProblem] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false);
  const [name, setName] = useState(''),
    [zone, setZone] = useState('UTC'),
    [time, setTime] = useState('08:00'),
    [cadence, setCadence] = useState('weekly'),
    [day, setDay] = useState(1),
    [to, setTo] = useState<string[]>([]);
  const [person, setPerson] = useState(''),
    [email, setEmail] = useState(''),
    command = useRef<{ key: string; id: string } | null>(null);
  async function reload() {
    setDesk((await graph<{ scheduledReportWorkspace: Desk }>(query)).scheduledReportWorkspace);
  }
  useEffect(() => {
    let live = true;
    graph<{ scheduledReportWorkspace: Desk }>(query)
      .then((r) => {
        if (live) setDesk(r.scheduledReportWorkspace);
      })
      .catch((e) => {
        if (live && !selection) setProblem(message(e));
      });
    setZone(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
    return () => {
      live = false;
    };
  }, [!!selection]);
  async function run(op: string, vars: Record<string, unknown>, ok: string) {
    setBusy(true);
    setProblem('');
    setNotice('');
    try {
      await graph(op, vars);
      await reload();
      setNotice(ok);
    } catch (e) {
      setProblem(message(e));
    } finally {
      setBusy(false);
    }
  }
  if (selection && (!desk?.enabled || !desk.supported.includes(selection.dataset))) return null;
  const recipients = desk ? [...desk.members, ...desk.external] : [];
  if (selection)
    return (
      <details className="wf-card">
        <summary>Schedule this report by email</summary>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const data = {
              name,
              selection,
              timezone: zone,
              time,
              cadence,
              day: ['weekly', 'monthly'].includes(cadence) ? day : 0,
              recipients: to
            };
            const key = JSON.stringify(data);
            if (command.current?.key !== key) command.current = { key, id: crypto.randomUUID() };
            void run(
              'mutation($i:ReportDeliverySchedule!){scheduleReportDelivery(input:$i){id}}',
              { i: { ...data, commandId: command.current.id } },
              'Report delivery scheduled.'
            );
          }}
        >
          <label>
            Schedule name
            <input required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label>
            Frequency
            <select
              value={cadence}
              onChange={(e) => {
                setCadence(e.target.value);
                setDay(1);
              }}
            >
              <option value="daily">Daily</option>
              <option value="weekdays">Weekdays</option>
              <option value="weekly">Weekly</option>
              <option value="monthly">Monthly</option>
            </select>
          </label>
          {cadence === 'weekly' && (
            <label>
              Day of the week
              <select value={day} onChange={(e) => setDay(Number(e.target.value))}>
                {['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map(
                  (v, i) => (
                    <option key={v} value={i + 1}>
                      {v}
                    </option>
                  )
                )}
              </select>
            </label>
          )}
          {cadence === 'monthly' && (
            <label>
              Day of the month
              <input
                type="number"
                required
                min="1"
                max="31"
                value={day}
                onChange={(e) => setDay(Number(e.target.value))}
              />
            </label>
          )}
          <label>
            Delivery time
            <input required type="time" value={time} onChange={(e) => setTime(e.target.value)} />
          </label>
          <label>
            Time zone
            <input required value={zone} onChange={(e) => setZone(e.target.value)} />
          </label>
          <fieldset>
            <legend>Email recipients</legend>
            {recipients.map((r) => (
              <label key={r.id}>
                <input
                  type="checkbox"
                  checked={to.includes(r.id)}
                  onChange={(e) => setTo(e.target.checked ? [...to, r.id] : to.filter((x) => x !== r.id))}
                />
                {r.name}
                {r.email ? ' · ' + r.email : ''}
              </label>
            ))}
          </fieldset>
          <button disabled={busy || !to.length || !selection.columns.length}>Save email schedule</button>
        </form>
        <Alert>{problem}</Alert>
        <p role="status">{notice}</p>
      </details>
    );
  return (
    <section className="wf-page">
      <header>
        <h1>Scheduled report emails</h1>
        <Link href="/reports">Back to reports</Link>
      </header>
      <Alert>{problem}</Alert>
      <p role="status">{notice}</p>
      {desk && (
        <>
          <section className="wf-card">
            <h2>Report Scheduler</h2>
            <button
              disabled={busy}
              onClick={() =>
                void run(
                  'mutation($on:Boolean!){setReportScheduler(enabled:$on){enabled}}',
                  { on: !desk.enabled },
                  desk.enabled
                    ? 'Scheduler disconnected. Existing schedules are paused.'
                    : 'Scheduler connected.'
                )
              }
            >
              {desk.enabled ? 'Disconnect scheduler' : 'Connect scheduler'}
            </button>
          </section>
          {desk.enabled && (
            <section className="wf-card">
              <h2>Schedule a report</h2>
              <p>Choose a report, set its filters and columns, then select delivery recipients.</p>
              <nav>
                {desk.supported.map((k) => (
                  <p key={k}>
                    <Link href={'/reports/' + k}>{k[0].toUpperCase() + k.slice(1)}</Link>
                  </p>
                ))}
              </nav>
            </section>
          )}
          {desk.enabled && desk.owner && (
            <section className="wf-card">
              <h2>External recipients</h2>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void run(
                    'mutation($name:String!,$email:String!){permitExternalReportRecipient(name:$name,email:$email){id}}',
                    { name: person, email },
                    'External recipient authorized.'
                  );
                }}
              >
                <label>
                  Recipient name
                  <input value={person} onChange={(e) => setPerson(e.target.value)} required />
                </label>
                <label>
                  Recipient email
                  <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
                </label>
                <button disabled={busy}>Authorize email recipient</button>
              </form>
              {desk.external.map((r) => (
                <p key={r.id}>
                  {r.name} · {r.email}{' '}
                  <button
                    disabled={busy}
                    onClick={() =>
                      void run(
                        'mutation($id:ID!){revokeExternalReportRecipient(id:$id){id}}',
                        { id: r.id },
                        'External delivery access revoked.'
                      )
                    }
                  >
                    Revoke {r.name}
                  </button>
                </p>
              ))}
            </section>
          )}
          <section className="wf-card">
            <h2>Your schedules</h2>
            {desk.schedules.length === 0 && <p>No scheduled reports.</p>}
            {desk.schedules.map((s) => (
              <article key={s.id}>
                <h3>{s.name}</h3>
                <p>
                  {s.enabled ? 'Next delivery ' + s.nextRun + ' ' + s.timezone : 'Paused'} · {s.cadence}
                </p>
                <p>{s.selection.columns.join(', ')}</p>
                <p>
                  {s.recipients
                    .map((id) => recipients.find((r) => r.id === id)?.name ?? 'Unavailable recipient')
                    .join(', ')}
                </p>
                {s.runs.length > 0 && (
                  <details>
                    <summary>Recent deliveries</summary>
                    <ul>
                      {s.runs.map((r) => (
                        <li key={r.scheduled + r.recipient}>
                          {new Date(r.scheduled).toLocaleString()} ·{' '}
                          {recipients.find((x) => x.id === r.recipient)?.name ?? 'Unavailable recipient'} ·{' '}
                          {r.status}
                          {r.detail ? ' · ' + r.detail : ''}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                {s.enabled && (
                  <button
                    disabled={busy}
                    onClick={() =>
                      void run(
                        'mutation($id:ID!){pauseReportDelivery(id:$id){id}}',
                        { id: s.id },
                        'Report schedule paused.'
                      )
                    }
                  >
                    Pause {s.name}
                  </button>
                )}
              </article>
            ))}
          </section>
        </>
      )}
    </section>
  );
}
