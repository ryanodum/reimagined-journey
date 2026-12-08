'use client';
import { useWebLocale } from './WebLocale';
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
  const { t } = useWebLocale();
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
    [assignmentMode, setAssignmentMode] = useState('replace'),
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
  const skillKeys = [...new Set([...(data?.listMemberSkills ?? []).map(s=>s.skillKey), ...(requirements ?? []).map(s=>s.skillKey)])].sort();
  const slug = (s:string) => s.trim().toLowerCase().replace(/[\s_]+/g, '-');
  const skill = (input:string) => skillKeys.find(key=>slug(key)===slug(input)) ?? slug(input);
  const units = data?.listBusinessUnits,
    jobs = data?.dispatchProChoices.jobs;
  return (
    <main className="panel">
      <h1>{t("Dispatch Pro")}</h1>
      <datalist id="dispatch-skills">{skillKeys.map(key=><option key={key} value={key}/>)}</datalist>
      {error && <p role="alert">{error}</p>}
      {!recommendOnly && (
        <fieldset disabled={busy}>
          <legend>{t("Technician skills and certifications")}</legend>
          <label>
            {t("Expires by")} <input type="date" value={expires} onChange={(e) => setExpires(e.target.value)} />
          </label>
          <table>
            <thead>
              <tr>
                <th>{t("Technician")}</th>
                <th>{t("Skill")}</th>
                <th>{t("Proficiency")}</th>
                <th>{t("Certificate")}</th>
                <th>{t("Expires")}</th>
                {office && <th>{t("Actions")}</th>}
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
                        {t("Remove")}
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
                  skillKey: skill(val(f, 'skillKey')),
                  expiresOn: val(f, 'expiresOn') || null,
                  proficiency: Number(f.get('proficiency')),
                });
              }}
            >
              <label>
                {t("Technician")}{' '}
                <select name="memberId" required>
                  {options(data?.dispatchProChoices.members)}
                </select>
              </label>
              <label>
                {t("Skill key")} <input list="dispatch-skills" name="skillKey" required />
              </label>
              <label>
                {t("Label")} <input name="label" required />
              </label>
              <label>
                {t("Proficiency")}{' '}
                <input name="proficiency" type="number" min="1" max="5" defaultValue="3" required />
              </label>
              <label>
                {t("Certificate number")} <input name="certificationNumber" />
              </label>
              <label>
                {t("Expires")} <input type="date" name="expiresOn" />
              </label>
              <button>{t("Save skill")}</button>
            </form>
          )}
        </fieldset>
      )}
      <fieldset disabled={busy}>
        <legend>{t("Assignment recommendations")}</legend>
        <label>
          {t("Job")}{' '}
          <select
            value={job}
            onChange={(e) => {
              setJob(e.target.value);
              selectVisit('');
              setCandidates(undefined);
            }}
          >
            <option value="">{t("Choose a job")}</option>
            {options(jobs)}
          </select>
        </label>
        {job && (
          <>
            <h3>{t("Required skills")}</h3>
            <ul>
              {requirements?.map((r) => (
                <li key={r.skillKey}>
                  {r.skillKey} {t("· level")} {r.minProficiency}
                  {r.requireValidCertification ? t(" · valid certificate required") : ''}
                  {office && (
                    <button onClick={() => setSkills(requirements.filter((s) => s.skillKey !== r.skillKey))}>
                      {t("Remove")}
                    </button>
                  )}
                </li>
              ))}
            </ul>
            {office && requirements && (
              <form
                onSubmit={(e) => {
                  const f = form(e),
                    skillKey = skill(val(f, 'key'));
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
                  {t("Required skill key")} <input list="dispatch-skills" name="key" required />
                </label>
                <label>
                  {t("Minimum proficiency")}{' '}
                  <input name="level" type="number" min="1" max="5" defaultValue="1" required />
                </label>
                <label>
                  <input type="checkbox" name="cert" /> {t("Require current certificate")}
                </label>
                <button>{t("Save requirement")}</button>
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
                {t("Day")}{' '}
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
                {t("Start")} <input type="time" name="start" />
              </label>
              <label>
                {t("End")} <input type="time" name="end" />
              </label>
              <label>
                {t("Open visit")}{' '}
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
                  <option value="">{t("Plan without a visit")}</option>
                  {data?.dispatchProChoices.visits
                    .filter((v) => v.jobId === job)
                    .map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.day ?? t('Unscheduled')} · {v.title}
                      </option>
                    ))}
                </select>
              </label>
              <button>{t("Rank technicians")}</button>
            </form>
          </>
        )}
        {rankedVisit && candidates && office && <label>{t('Assignment')}
          <select value={assignmentMode} onChange={e => setAssignmentMode(e.target.value)}>
            <option value="replace">{t('Replace assignment')}</option><option value="helper">{t('Add as helper')}</option>
          </select></label>}
        {rankedVisit && candidates && office && (
          <label>
            <input type="checkbox" checked={override} onChange={(e) => setOverride(e.target.checked)} />
            {t("Override required skills")}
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
                  <th key={h}>{t(h)}</th>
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
                    {r.reasons.map(reason => {
                      const separator = reason.indexOf(': ');
                      return separator < 0 ? t(reason) : t(reason.slice(0,separator)) + reason.slice(separator);
                    }).join(', ') || t('Eligible')} · {r.remainingMinutes} {t("min free")}
                    {office && rankedVisit && (
                      <button
                        disabled={busy || (r.score == null && !override)}
                        onClick={() =>
                          run(async () => {
                            await mutate(
                              assignmentMode === 'replace' ? 'replaceOfficeWorker' : 'assignWorkers',
                              'DispatchAssignInput',
                              {
                                itemId: rankedVisit.itemId,
                                expectedVersion: rankedVisit.version,
                                memberIds: assignmentMode === 'replace' ? [r.memberId] : Array.from(new Set([...rankedVisit.directMemberIds, r.memberId])),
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
                        {t("Assign technician")}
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
          <legend>{t("Capacity planning")}</legend>
          {units?.length === 0 && <a href="/workforce/business-units">{t("Create a business unit to plan capacity.")}</a>}
          <ul>
            {data?.listCapacityBuckets?.map((b) => (
              <li key={b.id}>
                {units?.find((u) => u.id === b.businessUnitId)?.name} · {b.zoneLabel} · {t(days[b.dayOfWeek])}{' '}
                {b.windowStart}–{b.windowEnd}
                {' · '}
                {b.maxJobs} {t("visits /")} {b.maxMinutes} {t("min")}{!b.active && ' · Inactive'}{' '}
                {admin && <button onClick={() => setBucket(b)}>{t("Edit window")}</button>}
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
                {t("Division")}{' '}
                <select name="businessUnitId" defaultValue={bucket?.businessUnitId} required>
                  {options(units)}
                </select>
              </label>
              <label>
                {t("Zone")} <input name="zoneLabel" defaultValue={bucket?.zoneLabel ?? 'default'} required />
              </label>
              <label>
                {t("Weekday")}{' '}
                <select name="dayOfWeek" defaultValue={bucket?.dayOfWeek ?? 1}>
                  {days.map((d, n) => (
                    <option value={n} key={d}>
                      {t(d)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {t("Opens")} <input type="time" name="windowStart" defaultValue={bucket?.windowStart} required />
              </label>
              <label>
                {t("Closes")} <input type="time" name="windowEnd" defaultValue={bucket?.windowEnd} required />
              </label>
              <label>
                {t("Visit limit")}{' '}
                <input type="number" min="1" name="maxJobs" defaultValue={bucket?.maxJobs} required />
              </label>
              <label>
                {t("Minute limit")}{' '}
                <input type="number" min="1" name="maxMinutes" defaultValue={bucket?.maxMinutes} required />
              </label>
              <label>
                <input type="checkbox" name="active" defaultChecked={bucket?.active ?? true} /> {t("Active")}
              </label>
              <button>{t("Save window")}</button>
              {bucket && (
                <button type="button" onClick={() => setBucket(undefined)}>
                  {t("Cancel")}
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
              {t("Division")}{' '}
              <select name="businessUnitId" required>
                {options(units)}
              </select>
            </label>
            <label>
              {t("Zone")} <input name="zoneLabel" defaultValue="default" required />
            </label>
            <label>
              {t("Day")} <input type="date" name="date" required />
            </label>
            <label>
              {t("Visit length in minutes")}{' '}
              <input type="number" name="durationMinutes" min="1" max="1440" defaultValue="60" required />
            </label>
            <label>
              {t("Job skills")}{' '}
              <select name="jobId">
                <option value="">{t("Any technician")}</option>
                {options(jobs)}
              </select>
            </label>
            <button>{t("Check availability")}</button>
          </form>
          {windows &&
            (windows.length ? (
              <ul>
                {windows.map((w) => (
                  <li key={w.bucketId}>
                    {w.windowStart}–{w.windowEnd} · {w.bookedJobs} {t("booked (")}{w.bookedMinutes} {t("min) ·")}{' '}
                    {w.availableJobs} {t("available (")}{w.availableMinutes} {t("min)")}
                    {' · '}
                    {w.utilizationPct}{t("% utilized ·")} {w.bookable ? t("Bookable") : t("Full")}
                  </li>
                ))}
              </ul>
            ) : (
              <p>{t("No capacity windows on this day.")}</p>
            ))}
        </fieldset>
      )}
    </main>
  );
}
