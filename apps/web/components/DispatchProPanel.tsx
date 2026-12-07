'use client';
import { useEffect, useState, type FormEvent } from 'react';
import { message } from '../lib/staff';
import { useWorkspaceGraph } from './WorkspaceActor';
import { useWorkspace } from './WorkspaceContext';
import { mutate, val } from './workforce/model';

type Choice = { id: string; name: string };
type Skill = {
  id: string;
  memberName: string;
  skillKey: string;
  label: string;
  proficiency: number;
  certificationNumber: string | null;
  expiresOn: string | null;
};
type Bucket = {
  id: string;
  businessUnitId: string;
  zoneLabel: string;
  dayOfWeek: number;
  windowStart: string;
  windowEnd: string;
  maxJobs: number;
  maxMinutes: number;
  active: boolean;
};
type OpenVisit = {
  id: string;
  jobId: string;
  itemId: string;
  version: number;
  day: string | null;
  title: string;
  directMemberIds: string[];
};
type Data = {
  dispatchProChoices: { members: Choice[]; jobs: Choice[]; visits: OpenVisit[] };
  listMemberSkills: Skill[];
  listBusinessUnits?: Choice[];
  listCapacityBuckets?: Bucket[];
};
type Availability = {
  bucketId: string;
  windowStart: string;
  windowEnd: string;
  bookedJobs: number;
  bookedMinutes: number;
  availableJobs: number;
  availableMinutes: number;
  utilizationPct: number;
  bookable: boolean;
};
type Candidate = {
  memberId: string;
  memberName: string;
  score: number | null;
  reasons: string[];
  driveMinutes: number | null;
  remainingMinutes: number;
  breakdown: Record<string, number>;
};
type Requirement = { skillKey: string; minProficiency: number; requireValidCertification: boolean };
const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const options = (choices: Choice[] | undefined) =>
  choices?.map((c) => (
    <option value={c.id} key={c.id}>
      {c.name}
    </option>
  ));
const form = (e: FormEvent<HTMLFormElement>) => {
  e.preventDefault();
  return new FormData(e.currentTarget);
};
export function DispatchProPanel({
  onAssigned,
  recommendOnly = false,
}: { onAssigned?: () => void; recommendOnly?: boolean } = {}) {
  const graph = useWorkspaceGraph();
  const { role } = useWorkspace(),
    admin = ['owner', 'admin'].includes(role),
    office = admin || role === 'manager';
  const [data, setData] = useState<Data>(),
    [expires, setExpires] = useState(''),
    [revision, setRevision] = useState(0);
  const [targetDay, setDay] = useState(''),
    [visitId, selectVisit] = useState(''),
    [rankedVisit, setRankedVisit] = useState<OpenVisit>(),
    [override, setOverride] = useState(false);
  const [job, setJob] = useState(''),
    [requirements, setRequirements] = useState<Requirement[]>(),
    [bucket, setBucket] = useState<Bucket>();
  const [candidates, setCandidates] = useState<Candidate[]>(),
    [windows, setWindows] = useState<Availability[]>();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    graph<Data>(
      `query${recommendOnly ? '' : '($i:MemberSkillFilter)'}{dispatchProChoices{visits{id jobId itemId version day title directMemberIds} members{id name} jobs{id name}} ${recommendOnly ? '' : 'listMemberSkills(input:$i){id memberName skillKey label proficiency certificationNumber expiresOn}'}
      ${office && !recommendOnly ? 'listBusinessUnits{id name} listCapacityBuckets{id businessUnitId dayOfWeek zoneLabel windowStart windowEnd maxJobs maxMinutes active}' : ''}}`,
      { i: { expiresBy: expires || null } },
      controller.signal,
    )
      .then((d) => {
        if (!controller.signal.aborted) setData(d);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(message(e));
      });
    return () => controller.abort();
  }, [graph, office, revision, expires, recommendOnly]);
  useEffect(() => {
    setRequirements(undefined);
    setCandidates(undefined);
    if (!job) return;
    const controller = new AbortController();
    graph<{ listJobRequiredSkills: Requirement[] }>(
      'query($i:JobSkillsFilter!){listJobRequiredSkills(input:$i){skillKey minProficiency requireValidCertification}}',
      { i: { jobId: job } },
      controller.signal,
    )
      .then((r) => {
        if (!controller.signal.aborted) setRequirements(r.listJobRequiredSkills);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(message(e));
      });
    return () => controller.abort();
  }, [graph, job, revision]);
  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  function save(op: string, type: string, input: Record<string, unknown>) {
    return run(async () => {
      await mutate(op, type, input, 'id', graph);
      setRevision((n) => n + 1);
      setWindows(undefined);
      setBucket(undefined);
    });
  }
  function setSkills(skills: Requirement[]) {
    return save('setJobRequiredSkills', 'JobSkillsInput', { jobId: job, skills });
  }
  const units = data?.listBusinessUnits,
    jobs = data?.dispatchProChoices.jobs;
  return (
    <main className="panel">
      <h1>Dispatch Pro</h1>
      {error && <p role="alert">{error}</p>}
      {!recommendOnly && (
        <fieldset disabled={busy}>
          <legend>Technician skills and certifications</legend>
          <label>
            Expires by <input type="date" value={expires} onChange={(e) => setExpires(e.target.value)} />
          </label>
          <table>
            <thead>
              <tr>
                <th>Technician</th>
                <th>Skill</th>
                <th>Proficiency</th>
                <th>Certificate</th>
                <th>Expires</th>
                {office && <th>Actions</th>}
              </tr>
            </thead>
            <tbody>
              {data?.listMemberSkills.map((s) => (
                <tr key={s.id}>
                  <td>{s.memberName}</td>
                  <td>
                    {s.label} ({s.skillKey})
                  </td>
                  <td>{s.proficiency}/5</td>
                  <td>{s.certificationNumber ?? '—'}</td>
                  <td>{s.expiresOn ?? '—'}</td>
                  {office && (
                    <td>
                      <button onClick={() => save('removeMemberSkill', 'DivisionRecordAction', { id: s.id })}>
                        Remove
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          {office && (
            <form
              onSubmit={(e) => {
                const f = form(e);
                void save('upsertMemberSkill', 'MemberSkillInput', {
                  ...Object.fromEntries(f),
                  expiresOn: val(f, 'expiresOn') || null,
                  proficiency: Number(f.get('proficiency')),
                });
              }}
            >
              <label>
                Technician{' '}
                <select name="memberId" required>
                  {options(data?.dispatchProChoices.members)}
                </select>
              </label>
              <label>
                Skill key <input name="skillKey" required />
              </label>
              <label>
                Label <input name="label" required />
              </label>
              <label>
                Proficiency{' '}
                <input name="proficiency" type="number" min="1" max="5" defaultValue="3" required />
              </label>
              <label>
                Certificate number <input name="certificationNumber" />
              </label>
              <label>
                Expires <input type="date" name="expiresOn" />
              </label>
              <button>Save skill</button>
            </form>
          )}
        </fieldset>
      )}
      <fieldset disabled={busy}>
        <legend>Assignment recommendations</legend>
        <label>
          Job{' '}
          <select
            value={job}
            onChange={(e) => {
              setJob(e.target.value);
              selectVisit('');
              setCandidates(undefined);
            }}
          >
            <option value="">Choose a job</option>
            {options(jobs)}
          </select>
        </label>
        {job && (
          <>
            <h3>Required skills</h3>
            <ul>
              {requirements?.map((r) => (
                <li key={r.skillKey}>
                  {r.skillKey} · level {r.minProficiency}
                  {r.requireValidCertification ? ' · valid certificate required' : ''}
                  {office && (
                    <button onClick={() => setSkills(requirements.filter((s) => s.skillKey !== r.skillKey))}>
                      Remove
                    </button>
                  )}
                </li>
              ))}
            </ul>
            {office && requirements && (
              <form
                onSubmit={(e) => {
                  const f = form(e),
                    skillKey = val(f, 'key');
                  void setSkills([
                    ...requirements.filter((r) => r.skillKey !== skillKey),
                    {
                      skillKey,
                      minProficiency: Number(f.get('level')),
                      requireValidCertification: f.has('cert'),
                    },
                  ]);
                }}
              >
                <label>
                  Required skill key <input name="key" required />
                </label>
                <label>
                  Minimum proficiency{' '}
                  <input name="level" type="number" min="1" max="5" defaultValue="1" required />
                </label>
                <label>
                  <input type="checkbox" name="cert" /> Require current certificate
                </label>
                <button>Save requirement</button>
              </form>
            )}
            <form
              onSubmit={(e) => {
                const f = form(e);
                void run(async () => {
                  const result = await graph<{ recommendDispatchAssignments: Candidate[] }>(
                    `query($i:DispatchAssignmentInput!){
        recommendDispatchAssignments(input:$i){memberId memberName score reasons driveMinutes remainingMinutes breakdown{businessUnit closingRate averageTicket proximity workload}}}`,
                    {
                      i: {
                        jobId: job,
                        targetDay: val(f, 'day'),
                        windowStart: val(f, 'start') || null,
                        windowEnd: val(f, 'end') || null,
                        visitId: val(f, 'visit') || null,
                      },
                    },
                  );
                  setRankedVisit(
                    data?.dispatchProChoices.visits.find((v) => v.id === val(f, 'visit') && v.jobId === job),
                  );
                  setCandidates(result.recommendDispatchAssignments);
                });
              }}
            >
              <label>
                Day{' '}
                <input
                  type="date"
                  name="day"
                  required
                  value={targetDay}
                  onChange={(e) => {
                    setDay(e.target.value);
                    setCandidates(undefined);
                  }}
                />
              </label>
              <label>
                Start <input type="time" name="start" />
              </label>
              <label>
                End <input type="time" name="end" />
              </label>
              <label>
                Open visit{' '}
                <select
                  name="visit"
                  value={visitId}
                  onChange={(e) => {
                    selectVisit(e.target.value);
                    setDay(
                      data?.dispatchProChoices.visits.find((v) => v.id === e.target.value)?.day ?? targetDay,
                    );
                    setCandidates(undefined);
                  }}
                >
                  <option value="">Plan without a visit</option>
                  {data?.dispatchProChoices.visits
                    .filter((v) => v.jobId === job)
                    .map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.day ?? 'Unscheduled'} · {v.title}
                      </option>
                    ))}
                </select>
              </label>
              <button>Rank technicians</button>
            </form>
          </>
        )}
        {rankedVisit && candidates && office && (
          <label>
            <input type="checkbox" checked={override} onChange={(e) => setOverride(e.target.checked)} />
            Override required skills
          </label>
        )}
        {candidates && (
          <table>
            <thead>
              <tr>
                {[
                  'Technician',
                  'Score / 100',
                  'Division / 25',
                  'Close rate / 25',
                  'Ticket / 15',
                  'Drive / 20',
                  'Workload / 15',
                  'Eligibility',
                ].map((h) => (
                  <th key={h}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {candidates.map((r) => (
                <tr key={r.memberId}>
                  <th>{r.memberName}</th>
                  <td>{r.score ?? '—'}</td>
                  {['businessUnit', 'closingRate', 'averageTicket', 'proximity', 'workload'].map((k) => (
                    <td key={k}>{r.breakdown[k]}</td>
                  ))}
                  <td>
                    {r.reasons.join(', ') || 'Eligible'} · {r.remainingMinutes} min free
                    {office && rankedVisit && (
                      <button
                        disabled={busy || (r.score == null && !override)}
                        onClick={() =>
                          run(async () => {
                            await mutate(
                              'assignWorkers',
                              'DispatchAssignInput',
                              {
                                itemId: rankedVisit.itemId,
                                expectedVersion: rankedVisit.version,
                                memberIds: Array.from(new Set([...rankedVisit.directMemberIds, r.memberId])),
                                overrideSkillCheck: override,
                              },
                              'id',
                              graph,
                            );
                            setCandidates(undefined);
                            setRevision((n) => n + 1);
                            onAssigned?.();
                          })
                        }
                      >
                        Assign technician
                      </button>
                    )}
                    {r.driveMinutes !== null && ' · ' + r.driveMinutes + ' min drive'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </fieldset>
      {office && !recommendOnly && (
        <fieldset disabled={busy}>
          <legend>Capacity planning</legend>
          <ul>
            {data?.listCapacityBuckets?.map((b) => (
              <li key={b.id}>
                {units?.find((u) => u.id === b.businessUnitId)?.name} · {b.zoneLabel} · {days[b.dayOfWeek]}{' '}
                {b.windowStart}–{b.windowEnd}
                {' · '}
                {b.maxJobs} visits / {b.maxMinutes} min{!b.active && ' · Inactive'}{' '}
                {admin && <button onClick={() => setBucket(b)}>Edit window</button>}
              </li>
            ))}
          </ul>
          {admin && (
            <form
              key={bucket?.id ?? revision}
              onSubmit={(e) => {
                const f = form(e);
                void save('saveCapacityBucket', 'CapacityBucketInput', {
                  ...Object.fromEntries(f),
                  id: bucket?.id,
                  dayOfWeek: Number(f.get('dayOfWeek')),
                  maxJobs: Number(f.get('maxJobs')),
                  maxMinutes: Number(f.get('maxMinutes')),
                  active: f.has('active'),
                });
              }}
            >
              <label>
                Division{' '}
                <select name="businessUnitId" defaultValue={bucket?.businessUnitId} required>
                  {options(units)}
                </select>
              </label>
              <label>
                Zone <input name="zoneLabel" defaultValue={bucket?.zoneLabel ?? 'default'} required />
              </label>
              <label>
                Weekday{' '}
                <select name="dayOfWeek" defaultValue={bucket?.dayOfWeek ?? 1}>
                  {days.map((d, n) => (
                    <option value={n} key={d}>
                      {d}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Opens <input type="time" name="windowStart" defaultValue={bucket?.windowStart} required />
              </label>
              <label>
                Closes <input type="time" name="windowEnd" defaultValue={bucket?.windowEnd} required />
              </label>
              <label>
                Visit limit{' '}
                <input type="number" min="1" name="maxJobs" defaultValue={bucket?.maxJobs} required />
              </label>
              <label>
                Minute limit{' '}
                <input type="number" min="1" name="maxMinutes" defaultValue={bucket?.maxMinutes} required />
              </label>
              <label>
                <input type="checkbox" name="active" defaultChecked={bucket?.active ?? true} /> Active
              </label>
              <button>Save window</button>
              {bucket && (
                <button type="button" onClick={() => setBucket(undefined)}>
                  Cancel
                </button>
              )}
            </form>
          )}
          <form
            onSubmit={(e) => {
              const f = form(e);
              void run(async () => {
                const result = await graph<{ evaluateCapacityAvailability: Availability[] }>(
                  `query($i:CapacityAvailabilityInput!){
        evaluateCapacityAvailability(input:$i){bucketId windowStart windowEnd bookedJobs bookedMinutes availableJobs availableMinutes utilizationPct bookable}}`,
                  {
                    i: {
                      ...Object.fromEntries(f),
                      durationMinutes: Number(f.get('durationMinutes')),
                      jobId: val(f, 'jobId') || null,
                    },
                  },
                );
                setWindows(result.evaluateCapacityAvailability);
              });
            }}
          >
            <label>
              Division{' '}
              <select name="businessUnitId" required>
                {options(units)}
              </select>
            </label>
            <label>
              Zone <input name="zoneLabel" defaultValue="default" required />
            </label>
            <label>
              Day <input type="date" name="date" required />
            </label>
            <label>
              Visit length in minutes{' '}
              <input type="number" name="durationMinutes" min="1" max="1440" defaultValue="60" required />
            </label>
            <label>
              Job skills{' '}
              <select name="jobId">
                <option value="">Any technician</option>
                {options(jobs)}
              </select>
            </label>
            <button>Check availability</button>
          </form>
          {windows &&
            (windows.length ? (
              <ul>
                {windows.map((w) => (
                  <li key={w.bucketId}>
                    {w.windowStart}–{w.windowEnd} · {w.bookedJobs} booked ({w.bookedMinutes} min) ·{' '}
                    {w.availableJobs} available ({w.availableMinutes} min)
                    {' · '}
                    {w.utilizationPct}% utilized · {w.bookable ? 'Bookable' : 'Full'}
                  </li>
                ))}
              </ul>
            ) : (
              <p>No capacity windows on this day.</p>
            ))}
        </fieldset>
      )}
    </main>
  );
}
