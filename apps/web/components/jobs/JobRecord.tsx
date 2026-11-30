'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { graph, message, titleCase } from '../../lib/staff';
import { Alert, Feedback } from '../ui';
import { RecurringCollections } from './RecurringCollections';
import { RecordCustomFields } from '../RecordCustomFields';
import { major, minor } from '../quotes/model';
import { readJob, writeJob, localDate, cadence, today, type Job } from './model';
import './jobs.css';

type Save = (op: string, type: string, data: object) => Promise<void>;
function Dates({ job, save }: { job: Job; save: Save }) {
  const p = job.pattern,
    r = cadence(p?.rrule),
    start = p?.startsOn ?? job.startsOn ?? today();
  return (
    <>
      {job.kind === 'recurring' ? (
        <>
          <form
            key={job.version}
            className="job-card job-form"
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              const frequency = String(f.get('freq'));
              void save('setVisitPattern', 'ConfigureJobPatternInput', {
                pattern: {
                  startsOn: f.get('start'),
                  endsOn: f.get('end') || null,
                  through: f.get('through'),
                  frequency,
                  interval: Number(f.get('every')),
                  weekdays: frequency === 'WEEKLY' ? f.getAll('weekday').map(Number) : [],
                  localTime: f.get('time') || null,
                  tzid: f.get('tz'),
                  durationMinutes: Number(f.get('minutes')),
                },
              });
            }}
          >
            <h2>Recurring visits</h2>
            {p?.fillError && (
              <p role="status">
                {p.fillError === 'permission'
                  ? 'Automatic scheduling is waiting for the scheduling member’s access to be restored.'
                  : p.fillError === 'time_conflict'
                    ? 'Automatic scheduling found an overlapping worker assignment.'
                    : 'Automatic scheduling could not read the recurrence rule.'}
                {p.retryAt && ' Next attempt ' + new Date(p.retryAt).toLocaleString() + '.'}
              </p>
            )}
            <div className="job-fields">
              <label>
                First service date
                <input name="start" type="date" required defaultValue={start} />
              </label>
              <label>
                Contract end
                <input name="end" type="date" defaultValue={p?.endsOn ?? job.endsOn ?? ''} />
              </label>
              <label>
                Schedule through
                <input type="date" name="through" defaultValue={p?.through ?? start} required />
              </label>
            </div>
            <div className="job-fields">
              <label>
                Frequency
                <select name="freq" defaultValue={r.FREQ}>
                  {['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].map((v) => (
                    <option key={v} value={v}>
                      {titleCase(v.toLowerCase())}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Repeat interval
                <input type="number" name="every" min="1" max="999" required defaultValue={r.INTERVAL} />
              </label>
              <label>
                Start time
                <input type="time" name="time" defaultValue={p?.localTime?.slice(0, 5) ?? ''} />
              </label>
              <label>
                Duration (minutes)
                <input
                  name="minutes"
                  type="number"
                  min="1"
                  max="1440"
                  defaultValue={p?.durationMinutes ?? 60}
                />
              </label>
              <label>
                Time zone
                <input name="tz" defaultValue={p?.tzid ?? job.tzid} required />
              </label>
            </div>
            <fieldset>
              <legend>Weekdays for weekly visits</legend>
              {['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'].map((v, i) => (
                <label className="inline-choice" key={v}>
                  <input
                    type="checkbox"
                    value={i + 1}
                    name="weekday"
                    defaultChecked={r.BYDAY?.split(',').includes(v)}
                  />
                  {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][i]}
                </label>
              ))}
            </fieldset>
            <button className="primary" disabled={!job.canEdit}>
              Save visit pattern
            </button>
          </form>
          {p && (
            <form
              className="job-card job-form"
              onSubmit={(e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                void save('extendRecurringJob', 'ExtendRecurringJobInput', {
                  through: f.get('through'),
                  ...(f.get('end') ? { endsOn: f.get('end') } : {}),
                });
              }}
            >
              <h2>Extend existing schedule</h2>
              <div className="job-fields">
                <label>
                  Schedule additional visits through
                  <input type="date" name="through" required defaultValue={p.through} />
                </label>
                <label>
                  Later contract end
                  <input type="date" name="end" defaultValue={p.endsOn ?? ''} />
                </label>
              </div>
              <button className="secondary" disabled={!job.canEdit}>
                Extend schedule
              </button>
            </form>
          )}
        </>
      ) : job.kind === 'as_needed' ? (
        <div className="job-card">
          <h2>As-needed service</h2>
          <Link href={'/jobs/rounds?job=' + job.id}>Dispatch a service round</Link>
        </div>
      ) : (
        <form
          className="job-card job-form"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            void save('addOneOffVisit', 'AddOneOffVisitInput', {
              visit: {
                day: f.get('day') || null,
                localTime: f.get('clock') || null,
                tzid: job.tzid,
                durationMinutes: Number(f.get('minutes')),
              },
            });
          }}
        >
          <h2>Add a visit</h2>
          <div className="job-fields">
            <label>
              Service date
              <input type="date" name="day" />
            </label>
            <label>
              Start time
              <input type="time" name="clock" />
            </label>
            <label>
              Duration (minutes)
              <input type="number" min="1" max="1440" name="minutes" defaultValue="60" required />
            </label>
          </div>
          <button disabled={!job.canEdit || job.visits.length >= 20} className="primary">
            Add visit
          </button>
        </form>
      )}
    </>
  );
}
function Billing({ job, save }: { job: Job; save: Save }) {
  const bill = job.billing,
    r = cadence(bill?.rrule ?? 'FREQ=MONTHLY;INTERVAL=1'),
    [mode, setMode] = useState(bill?.mode ?? 'manual');
  if (!job.canPrice) return <p>Billing details require pricing access.</p>;
  return (
    <form
      key={job.version}
      className="job-card job-form"
      onSubmit={(e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        void save(f.has('auto')?'enableRecurringCollection':'configureBillingSchedule', 'ConfigureBillingScheduleInput', {
          billing: {
            mode,
            tzid: f.get('tz'),
            anchorDate: f.get('anchor'),
            fixedAmountMinor: f.get('amount') ? minor(String(f.get('amount')), job.currency) : null,
            ...(mode === 'periodic' ? { frequency: f.get('freq'), interval: Number(f.get('every')) } : {}),
            autocollect: f.has('auto'),
          },
        });
      }}
    >
      <h2>Billing schedule</h2>
      {bill?.nextBillAt && (
        <p>
          Next bill due{' '}
          {new Date(bill.nextBillAt).toLocaleDateString(undefined, {
            timeZone: bill.tzid,
            dateStyle: 'long',
          })}
        </p>
      )}
      <div className="job-fields">
        <label>
          Billing mode
          <select value={mode} onChange={(e) => setMode(e.target.value)}>
            {['manual', 'on_completion', 'per_visit', 'periodic'].map((s) => (
              <option key={s} value={s}>
                {titleCase(s)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Billing anchor
          <input type="date" name="anchor" required defaultValue={bill?.anchorDate ?? today()} />
        </label>
        <label>
          Time zone
          <input name="tz" required defaultValue={bill?.tzid ?? job.tzid} />
        </label>
      </div>
      <div className="job-fields">
        {mode === 'periodic' && (
          <>
            <label>
              Billing frequency
              <select name="freq" defaultValue={r.FREQ}>
                {['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].map((v) => (
                  <option key={v} value={v}>
                    {titleCase(v.toLowerCase())}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Interval
              <input name="every" type="number" min="1" max="999" required defaultValue={r.INTERVAL} />
            </label>
          </>
        )}
        {['periodic', 'per_visit'].includes(mode) && (
          <label>
            Fixed amount ({job.currency})
            <input
              name="amount"
              inputMode="decimal"
              required={mode === 'periodic'}
              defaultValue={bill?.fixedAmountMinor ? major(bill.fixedAmountMinor, job.currency) : ''}
            />
          </label>
        )}
      </div>
      {['periodic', 'per_visit'].includes(mode) && (
        <label className="inline-choice">
          <input type="checkbox" name="auto" defaultChecked={bill?.autocollect} />
          Automatically collect authorized payments
        </label>
      )}
      <button className="primary" disabled={!job.canEdit}>
        Save billing schedule
      </button>
    </form>
  );
}
function Basics({ job, save }: { job: Job; save: Save }) {
  const [members, setMembers] = useState<{ id: string; name: string }[]>([]),
    [properties, setProperties] = useState<{ id: string; addressLine: string }[]>([]),
    [lines, setLines] = useState(
      job.lines.map((l) => ({
        id: l.id,
        description: l.description,
        quantity: l.quantity,
        price: major(l.unitPriceMinor, job.currency),
        cost: major(l.unitCostMinor, job.currency),
      })),
    );
  useEffect(() => {
    let live = true;
    graph<{ jobTeamChoices: typeof members; clientDetail: { properties: typeof properties } }>(
      'query($id:ID!){jobTeamChoices{id name}clientDetail(clientId:$id){properties{id addressLine}}}',
      { id: job.clientId },
    )
      .then((r) => {
        if (live) {
          setMembers(r.jobTeamChoices);
          setProperties(r.clientDetail.properties);
        }
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [job.clientId]);
  const [changed, setChanged] = useState(false);
  function updateLine(i: number, field: 'description' | 'quantity' | 'price' | 'cost', v: string) {
    setChanged(true);
    setLines((rows) => rows.map((l, n) => (n === i ? { ...l, [field]: v } : l)));
  }
  return (
    <>
      <form
        className="job-card job-form"
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          void save('reviseJob', 'ReviseJobInput', {
            title: f.get('title'),
            instructions: f.get('instructions'),
            jobType: f.get('type'),
            jobNumber: f.get('number'),
            arrivalWindowMinutes: f.get('window') ? Number(f.get('window')) : null,
            ...(properties.length ? { propertyId: f.get('property') } : {}),
            ...(members.length ? { memberIds: f.getAll('member') } : {}),
            ...(job.kind !== 'recurring'
              ? { startsOn: f.get('start') || null, endsOn: f.get('end') || null }
              : {}),
            ...(changed
              ? {
                  lines: lines.map((l) => ({
                    id: l.id || undefined,
                    description: l.description,
                    quantity: l.quantity,
                    ...(job.canPrice ? { unitPriceMinor: minor(l.price || '0', job.currency) } : {}),
                    ...(job.canCost ? { unitCostMinor: minor(l.cost || '0', job.currency) } : {}),
                  })),
                }
              : {}),
          });
        }}
      >
        <h2>Job details</h2>
        <div className="job-fields">
          <label>
            Job title
            <input name="title" defaultValue={job.title} required />
          </label>
          <label>
            Job number
            <input name="number" pattern="[1-9][0-9]*" defaultValue={job.number} required />
          </label>
          <label>
            Job type
            <input name="type" defaultValue={job.jobType} required />
          </label>
        </div>
        {properties.length > 0 && (
          <label>
            Service property
            <select name="property" defaultValue={job.propertyId}>
              {properties.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.addressLine}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          Internal instructions
          <textarea name="instructions" defaultValue={job.instructions} rows={3} />
        </label>
        <div className="job-fields">
          <label>
            Arrival window (minutes)
            <input
              type="number"
              min="15"
              max="240"
              name="window"
              defaultValue={job.arrivalWindowMinutes ?? ''}
            />
          </label>
          {job.kind !== 'recurring' && (
            <>
              <label>
                Start date
                <input name="start" type="date" defaultValue={job.startsOn ?? ''} />
              </label>
              <label>
                End date
                <input name="end" type="date" defaultValue={job.endsOn ?? ''} />
              </label>
            </>
          )}
        </div>
        {members.length > 0 && (
          <fieldset>
            <legend>Assigned team</legend>
            {members.map((m) => (
              <label className="inline-choice" key={m.id}>
                <input
                  type="checkbox"
                  name="member"
                  value={m.id}
                  defaultChecked={job.memberIds.includes(m.id)}
                />
                {m.name}
              </label>
            ))}
          </fieldset>
        )}
        <fieldset>
          <legend>Line items</legend>
          {lines.map((l, i) => (
            <div className="job-fields" key={l.id || 'new-' + i}>
              <label>
                Description
                <input
                  value={l.description}
                  required
                  onChange={(e) => updateLine(i, 'description', e.target.value)}
                />
              </label>
              <label>
                Quantity
                <input
                  value={l.quantity}
                  required
                  onChange={(e) => updateLine(i, 'quantity', e.target.value)}
                />
              </label>
              {job.canPrice && (
                <label>
                  Unit price ({job.currency})
                  <input value={l.price} required onChange={(e) => updateLine(i, 'price', e.target.value)} />
                </label>
              )}
              {job.canCost && (
                <label>
                  Internal cost ({job.currency})
                  <input value={l.cost} required onChange={(e) => updateLine(i, 'cost', e.target.value)} />
                </label>
              )}
              <button
                className="secondary"
                type="button"
                onClick={() => {
                  setLines(lines.filter((_, n) => n !== i));
                  setChanged(true);
                }}
              >
                Remove line
              </button>
            </div>
          ))}
          <button
            className="secondary"
            type="button"
            onClick={() => {
              setLines([...lines, { id: '', description: '', quantity: '1', price: '0', cost: '0' }]);
              setChanged(true);
            }}
          >
            Add line item
          </button>
        </fieldset>
        <button className="primary" disabled={!job.canEdit || ['closed', 'archived'].includes(job.status)}>
          Save job
        </button>
      </form>
      {job.lines.some((l) => l.imageId) && (
        <section className="job-card">
          <h2>Service images</h2>
          {job.lines
            .filter((l) => l.imageId)
            .map((l) => (
              <figure key={l.id}>
                <a href={'/jobs/' + job.id + '/lines/' + l.id + '/image'}>
                  <img src={'/jobs/' + job.id + '/lines/' + l.id + '/image'} alt={l.description} />
                </a>
                <figcaption>{l.description}</figcaption>
              </figure>
            ))}
        </section>
      )}
      <RecordCustomFields entityKind="job" entityId={job.id} />
    </>
  );
}
export function JobRecord({ id, section = 'details' }: { id: string; section?: string }) {
  const [job, setJob] = useState<Job | null>(null),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    readJob(id)
      .then((j) => {
        if (live) setJob(j);
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [id]);
  async function save(op: string, type: string, data: object) {
    if (!job || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      setJob(await writeJob(op, type, { jobId: job.id, expectedVersion: job.version, ...data }));
      setNotice('Changes saved.');
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function finish(visitId: string, version: number, acceptWarnings: boolean) {
    setBusy(true);
    setError('');
    try {
      await graph('mutation($i:CompleteJobVisitInput!){completeJobVisit(input:$i){visitId}}', {
        i: { visitId, expectedVersion: version, requestId: crypto.randomUUID(), acceptWarnings },
      });
      setJob(await readJob(id));
      setNotice('Visit completed.');
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  const status: Record<string, string[]> = {
    active: ['action_required', 'requires_invoicing', 'closed'],
    action_required: ['active', 'requires_invoicing', 'closed'],
    requires_invoicing: ['active', 'action_required', 'closed'],
    closed: ['active', 'archived'],
    archived: ['active'],
  };
  return (
    <section className="jobs">
      <Link href="/jobs">← Jobs</Link>
      <Alert>{error}</Alert>
      <Feedback>{notice}</Feedback>
      {!job ? (
        <p role="status">Loading job…</p>
      ) : (
        <>
          <header className="pagehead">
            <div>
              <small>
                Job #{job.number} · {titleCase(job.kind)}
              </small>
              <h1>{job.title}</h1><Link href={'/jobs/'+job.id+'/materials'}>Job materials</Link>
              <p>
                {job.clientName} · {job.address}
              </p>
            </div>
            <span className="job-status">{titleCase(job.status)}</span>
          </header>
          <nav aria-label="Job sections" className="job-nav">
            {['details', 'visits', 'schedule', 'billing'].map((s) => (
              <Link
                aria-current={section === s ? 'page' : undefined}
                href={'/jobs/' + job.id + (s === 'details' ? '' : '/' + s)}
                key={s}
              >
                {titleCase(s)}
              </Link>
            ))}
            {job.status === "closed" && <Link href={"/jobs/"+job.id+"/follow-up"}>Send job follow-up</Link>}
            {job.quoteId && <Link href={'/quotes/' + job.quoteId}>Source quote</Link>}
          </nav>
          <fieldset disabled={busy} style={{ border: 0, padding: 0, margin: 0 }}>
            {section === 'details' ? (
              <>
                <Basics key={job.version} job={job} save={save} />
                {job.canEdit && (
                  <form
                    className="job-card job-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const f = new FormData(e.currentTarget);
                      void save('setJobStatus', 'JobStatusInput', {
                        status: f.get('status'),
                        cancelOpenVisits: f.has('cancel'),
                      });
                    }}
                  >
                    <h2>Job status</h2>
                    <label>
                      Change status
                      <select name="status">
                        {status[job.status]?.map((s) => (
                          <option value={s} key={s}>
                            {titleCase(s)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="inline-choice">
                      <input type="checkbox" name="cancel" />
                      Cancel remaining open visits when closing
                    </label>
                    <button className="secondary">Update status</button>
                  </form>
                )}
              </>
            ) : section === 'billing' ? (
              <><Billing job={job} save={save} />{job.kind === 'recurring' && job.canPrice && <RecurringCollections jobId={job.id} version={job.version} />}</>
            ) : (
              <>
                {(section === 'schedule' || job.kind === 'one_off') && <Dates job={job} save={save} />}
                <section className="job-card">
                  <h2>Visits</h2>
                  {!job.visits.length && <p>No visits scheduled.</p>}
                  {job.visits.map((v) => (
                    <div className="visit-row" key={v.id}>
                      <strong>
                        {localDate(v.day)}
                        {v.startsAt
                          ? ' · ' +
                            new Intl.DateTimeFormat(undefined, {
                              timeStyle: 'short',
                              timeZone: v.tzid,
                            }).format(new Date(v.startsAt))
                          : v.day
                            ? ' · Anytime'
                            : ''}
                      </strong>
                      <small>
                        {v.durationMinutes} minutes · {titleCase(v.state)}
                      </small>
                      {v.instructions && <p>{v.instructions}</p>}
                      {v.state === 'open' && (
                        <div className="job-fields">
                          {job.canEdit && (
                            <form
                              onSubmit={(e) => {
                                e.preventDefault();
                                void save('setVisitInstructions', 'VisitInstructionsInput', {
                                  visitId: v.id,
                                  instructions: new FormData(e.currentTarget).get('text') || null,
                                });
                              }}
                            >
                              <label>
                                Visit instructions
                                <input
                                  name="text"
                                  defaultValue={v.instructionOverride ?? ''}
                                  placeholder="Inherit job instructions"
                                />
                              </label>
                              <button className="secondary">Save instructions</button>
                            </form>
                          )}
                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              void finish(v.id, v.version, new FormData(e.currentTarget).has('ack'));
                            }}
                          >
                            <label className="inline-choice">
                              <input name="ack" type="checkbox" />
                              Acknowledge missing checklist answers
                            </label>
                            <button className="secondary">Complete visit</button>
                          </form>
                        </div>
                      )}
                    </div>
                  ))}
                </section>
              </>
            )}
          </fieldset>
        </>
      )}
    </section>
  );
}
