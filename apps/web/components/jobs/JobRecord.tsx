'use client';
import { RecordBusinessUnit } from '../BusinessUnitsPanel';
import { EquipmentPanel } from '../EquipmentPanel';
import '../operations.css';
import { useWebLocale } from '../WebLocale';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { graph, message, titleCase } from '../../lib/staff';
import { Alert, Feedback } from '../ui';
import { RecurringCollections } from './RecurringCollections';
import { RecordCustomFields } from '../RecordCustomFields';
import { major, minor } from '../quotes/model';
import { readJob, writeJob, localDate, cadence, today, type Job } from './model';
import { ChangeOrdersPanel } from './ChangeOrdersPanel';
import { CatalogItemPicker } from '../CatalogItemPicker';
import { useStaffRead } from '../../lib/use-staff-read';
import { JobProfitability } from '../workforce/CostPanel';
import JobOverview from './JobOverview';
import './jobs.css';

type Save = (op: string, type: string, data: object) => Promise<void>;
function Dates({ job, save }: { job: Job; save: Save }) {
  const { t, locale } = useWebLocale();
  const team=useStaffRead<{id:string;name:string}[]>('{result:jobTeamChoices{id name}}',{},0,job.kind==='one_off');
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
                  durationMinutes: Number(f.get('minutes'))
                }
              });
            }}
          >
            <h2>{t('Recurring visits')}</h2>
            {p?.fillError && (
              <p role="status">
                {p.fillError === 'permission'
                  ? t(
                      'Automatic scheduling is waiting for the scheduling member’s access to be restored.'
                    )
                  : p.fillError === 'time_conflict'
                    ? t('Automatic scheduling found an overlapping worker assignment.')
                    : t('Automatic scheduling could not read the recurrence rule.')}
                {p.retryAt && t(' Next attempt ') + new Date(p.retryAt).toLocaleString(locale) + '.'}
              </p>
            )}
            <div className="job-fields">
              <label>
                {t('First service date')}
                <input name="start" type="date" required defaultValue={start} />
              </label>
              <label>
                {t('Contract end')}
                <input name="end" type="date" defaultValue={p?.endsOn ?? job.endsOn ?? ''} />
              </label>
              <label>
                {t('Schedule through')}
                <input type="date" name="through" defaultValue={p?.through ?? start} required />
              </label>
            </div>
            <div className="job-fields">
              <label>
                {t('Frequency')}
                <select name="freq" defaultValue={r.FREQ}>
                  {['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].map((v) => (
                    <option key={v} value={v}>
                      {t(titleCase(v.toLowerCase()))}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {t('Repeat interval')}
                <input type="number" name="every" min="1" max="999" required defaultValue={r.INTERVAL} />
              </label>
              <label>
                {t('Start time')}
                <input type="time" name="time" defaultValue={p?.localTime?.slice(0, 5) ?? ''} />
              </label>
              <label>
                {t('Duration (minutes)')}
                <input
                  name="minutes"
                  type="number"
                  min="1"
                  max="1440"
                  defaultValue={p?.durationMinutes ?? 60}
                />
              </label>
              <label>
                {t('Time zone')}
                <input name="tz" defaultValue={p?.tzid ?? job.tzid} required />
              </label>
            </div>
            <fieldset>
              <legend>{t('Weekdays for weekly visits')}</legend>
              {['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'].map((v, i) => (
                <label className="inline-choice" key={v}>
                  <input
                    type="checkbox"
                    value={i + 1}
                    name="weekday"
                    defaultChecked={r.BYDAY?.split(',').includes(v)}
                  />
                  {t(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][i])}
                </label>
              ))}
            </fieldset>
            <button className="primary" disabled={!job.canEdit}>
              {t('Save visit pattern')}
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
                  ...(f.get('end') ? { endsOn: f.get('end') } : {})
                });
              }}
            >
              <h2>{t('Extend existing schedule')}</h2>
              <div className="job-fields">
                <label>
                  {t('Schedule additional visits through')}
                  <input type="date" name="through" required defaultValue={p.through} />
                </label>
                <label>
                  {t('Later contract end')}
                  <input type="date" name="end" defaultValue={p.endsOn ?? ''} />
                </label>
              </div>
              <button className="secondary" disabled={!job.canEdit}>
                {t('Extend schedule')}
              </button>
            </form>
          )}
        </>
      ) : job.kind === 'as_needed' ? (
        <div className="job-card">
          <h2>{t('As-needed service')}</h2>
          <Link href={'/jobs/rounds?job=' + job.id}>{t('Dispatch a service round')}</Link>
        </div>
      ) : (
        <form
          className="job-card job-form"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            void save('addOneOffVisit', 'AddOneOffVisitInput', {
              visit: {
                ...(f.get('technician') ? {memberIds:[f.get('technician')]} : {}),
                day: f.get('day') || null,
                localTime: f.get('clock') || null,
                tzid: job.tzid,
                durationMinutes: Number(f.get('minutes'))
              }
            });
          }}
        >
          <h2 id="first-visit">{job.visits.length ? t('Add a visit') : t('Schedule first visit')}</h2>
          <label>{t('Technician')}<select name="technician"><option value="">{t('Use job team')}</option>
            {team?.data?.map(m=><option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
          <div className="job-fields">
            <label>
              {t('Service date')}
              <input type="date" name="day" />
            </label>
            <label>
              {t('Start time')} ({job.tzid})
              <input type="time" name="clock" />
            </label>
            <label>
              {t('Duration (minutes)')}
              <input type="number" min="1" max="1440" name="minutes" defaultValue="60" required />
            </label>
          </div>
          <button disabled={!job.canEdit || job.visits.length >= 20} className="primary">
            {t('Add visit')}
          </button>
        </form>
      )}
    </>
  );
}
function Billing({ job, save }: { job: Job; save: Save }) {
  const { t, locale } = useWebLocale();
  const bill = job.billing,
    r = cadence(bill?.rrule ?? 'FREQ=MONTHLY;INTERVAL=1'),
    [mode, setMode] = useState(bill?.mode ?? 'manual');
  if (!job.canPrice) return <p>{t('Billing details require pricing access.')}</p>;
  return (
    <form
      key={job.version}
      className="job-card job-form"
      onSubmit={(e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        void save(
          f.has('auto') ? 'enableRecurringCollection' : 'configureBillingSchedule',
          'ConfigureBillingScheduleInput',
          {
            billing: {
              mode,
              tzid: f.get('tz'),
              anchorDate: f.get('anchor'),
              fixedAmountMinor: f.get('amount') ? minor(String(f.get('amount')), job.currency) : null,
              ...(mode === 'periodic'
                ? { frequency: f.get('freq'), interval: Number(f.get('every')) }
                : {}),
              autocollect: f.has('auto')
            }
          }
        );
      }}
    >
      <h2>{t('Billing schedule')}</h2>
      {bill?.nextBillAt && (
        <p>
          {t('Next bill due')}{' '}
          {new Date(bill.nextBillAt).toLocaleDateString(locale, {
            timeZone: bill.tzid,
            dateStyle: 'long'
          })}
        </p>
      )}
      <div className="job-fields">
        <label>
          {t('Billing mode')}
          <select value={mode} onChange={(e) => setMode(e.target.value)}>
            {['manual', 'on_completion', 'per_visit', 'periodic'].map((s) => (
              <option key={s} value={s}>
                {t(titleCase(s))}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('Billing anchor')}
          <input type="date" name="anchor" required defaultValue={bill?.anchorDate ?? today()} />
        </label>
        <label>
          {t('Time zone')}
          <input name="tz" required defaultValue={bill?.tzid ?? job.tzid} />
        </label>
      </div>
      <div className="job-fields">
        {mode === 'periodic' && (
          <>
            <label>
              {t('Billing frequency')}
              <select name="freq" defaultValue={r.FREQ}>
                {['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].map((v) => (
                  <option key={v} value={v}>
                    {t(titleCase(v.toLowerCase()))}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('Interval')}
              <input name="every" type="number" min="1" max="999" required defaultValue={r.INTERVAL} />
            </label>
          </>
        )}
        {['periodic', 'per_visit'].includes(mode) && (
          <label>
            {t('Fixed amount (')}
            {job.currency})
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
          {t('Automatically collect authorized payments')}
        </label>
      )}
      <button className="primary" disabled={!job.canEdit}>
        {t('Save billing schedule')}
      </button>
    </form>
  );
}
function Basics({ job, save }: { job: Job; save: Save }) {
  const { t, locale } = useWebLocale();
  const [members, setMembers] = useState<{ id: string; name: string }[]>([]),
    [properties, setProperties] = useState<{ id: string; addressLine: string }[]>([]),
    [lines, setLines] = useState(
      job.lines.map((l) => ({
        id: l.id,
        catalogItemId: undefined as string | undefined,
        description: l.description,
        quantity: l.quantity,
        rate:String((l.discountBps ?? 0)/100),fixed:major(l.discountFixedMinor,job.currency),
        price: major(l.unitPriceMinor, job.currency),
        cost: major(l.unitCostMinor, job.currency)
      }))
    );
  useEffect(() => {
    let live = true;
    graph<{ jobTeamChoices: typeof members; clientDetail: { properties: typeof properties } }>(
      'query($id:ID!){jobTeamChoices{id name}clientDetail(clientId:$id){properties{id addressLine}}}',
      { id: job.clientId }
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
  function updateLine(i: number, field: 'description' | 'quantity' | 'price' | 'cost'|'fixed'|'rate', v: string) {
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
            ...(job.canPrice?{globalDiscountBps:Math.round(Number(f.get('globalPercent')||0)*100),globalDiscountFixedMinor:minor(String(f.get('globalFixed')||'0'),job.currency)}:{}),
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
                    catalogItemId: l.catalogItemId,
                    description: l.description,
                    quantity: l.quantity,
                    ...(job.canPrice ? { unitPriceMinor: minor(l.price || '0', job.currency),discountBps:Math.round(Number(l.rate||'0')*100),discountFixedMinor:minor(l.fixed||'0',job.currency) } : {}),
                    ...(job.canCost ? { unitCostMinor: minor(l.cost || '0', job.currency) } : {})
                  }))
                }
              : {})
          });
        }}
      >
        <h2>{t('Job details')}</h2>
        {job.canPrice && <div className="job-fields">
          <label>{t('Job discount (%)')}<input type="number" min="0" max="100" step=".01" name="globalPercent" defaultValue={(job.globalDiscountBps??0)/100}/></label>
          <label>{t('Job discount (')}{job.currency})<input type="number" min="0" step="any" name="globalFixed" defaultValue={major(job.globalDiscountFixedMinor,job.currency)}/></label>
        </div>}
        <div className="job-fields">
          <label>
            {t('Job title')}
            <input name="title" defaultValue={job.title} required />
          </label>
          <label>
            {t('Job number')}
            <input name="number" pattern="[1-9][0-9]*" defaultValue={job.number} required />
          </label>
          <label>
            {t('Job type')}
            <input name="type" defaultValue={job.jobType} required />
          </label>
        </div>
        {properties.length > 0 && (
          <label>
            {t('Service property')}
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
          {t('Internal instructions')}
          <textarea name="instructions" defaultValue={job.instructions} rows={3} />
        </label>
        <div className="job-fields">
          <label>
            {t('Arrival window (minutes)')}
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
                {t('Start date')}
                <input name="start" type="date" defaultValue={job.startsOn ?? ''} />
              </label>
              <label>
                {t('End date')}
                <input name="end" type="date" defaultValue={job.endsOn ?? ''} />
              </label>
            </>
          )}
        </div>
        {members.length > 0 && (
          <fieldset>
            <legend>{t('Assigned team')}</legend>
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
          <legend>{t('Line items')}</legend>
          {lines.map((l, i) => (
            <div className="job-fields" key={l.id || 'new-' + i}>
              <label>
                {t('Description')}
                <input
                  value={l.description}
                  required
                  onChange={(e) => updateLine(i, 'description', e.target.value)}
                />
              </label>
              <label>
                {t('Quantity')}
                <input
                  value={l.quantity}
                  required
                  onChange={(e) => updateLine(i, 'quantity', e.target.value)}
                />
              </label>
              {job.canPrice && (
                <label>
                  {t('Unit price (')}
                  {job.currency})
                  <input
                    value={l.price}
                    required
                    onChange={(e) => updateLine(i, 'price', e.target.value)}
                  />
                </label>
              )}
              {job.canPrice && <>
                <label>{t('Line discount (%)')}<input type="number" min="0" max="100" step=".01" value={l.rate} onChange={e=>updateLine(i,'rate',e.target.value)}/></label>
                <label>{t('Line discount (')}{job.currency})<input type="number" min="0" step="any" value={l.fixed} onChange={e=>updateLine(i,'fixed',e.target.value)}/></label>
              </>}
              {job.canCost && (
                <label>
                  {t('Internal cost (')}
                  {job.currency})
                  <input
                    value={l.cost}
                    required
                    onChange={(e) => updateLine(i, 'cost', e.target.value)}
                  />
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
                {t('Remove line')}
              </button>
            </div>
          ))}
          {job.canPrice && <CatalogItemPicker jobId={job.id} currency={job.currency} costs={job.canCost}
            onAdd={item => {
              setLines(rows => [...rows, { id: '', catalogItemId:item.id, description: item.name, quantity: '1', price: major(item.unitPriceMinor, job.currency),
                cost: major(item.unitCostMinor, job.currency), rate: '', fixed: '' }]);
              setChanged(true);
            }}/>}
          <button
            className="secondary"
            type="button"
            onClick={() => {
              setLines([...lines, { id: '', catalogItemId:undefined, description: '', quantity: '1', price: '0', cost: '0',fixed:'',rate:'' }]);
              setChanged(true);
            }}
          >
            {t('Add line item')}
          </button>
        </fieldset>
        <button
          className="primary"
          disabled={!job.canEdit || ['closed', 'archived'].includes(job.status)}
        >
          {t('Save job')}
        </button>
      </form>
      {job.lines.some((l) => l.imageId) && (
        <section className="job-card">
          <h2>{t('Service images')}</h2>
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
  const { t, locale } = useWebLocale();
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
      setNotice(t('Changes saved.'));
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
        i: { visitId, expectedVersion: version, requestId: crypto.randomUUID(), acceptWarnings }
      });
      setJob(await readJob(id));
      setNotice(t('Visit completed.'));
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
    archived: ['active']
  };
  return (
    <section className="jobs ops-job-record">
      <Link href="/jobs">{t('← Jobs')}</Link>
      <Alert>{error}</Alert>
      <Feedback>{notice}</Feedback>
      {!job ? (
        <p role="status">{t('Loading job…')}</p>
      ) : (
        <>
          <header className="pagehead">
            <div>
              <small>
                {t('Job #')}
                {job.number} · {t(titleCase(job.kind))}
              </small>
              <h1>{job.title}</h1>
              <p>
                {job.clientName} · {job.address}
              </p>
            </div>
            <div className="job-head-actions">
              <span className="job-status">{t(titleCase(job.status))}</span>
              {job.canEdit && (
                <Link className="fw-button fw-button--secondary" href={'/jobs/' + job.id + '/schedule'}>
                  {t('Schedule work')}
                </Link>
              )}
              {job.canCreateInvoice && <Link className="fw-button" href={'/billing?new=job&job=' + job.id}>{t('Create invoice')}</Link>}
              <Link className="fw-button" href={'/jobs/' + job.id + '/billing'}>
                {t('Review billing')}
              </Link>
            </div>
          </header>
          {section==='details' && job.canReadMargin && <section className="job-card"><h2>{t('Job profitability')}</h2>
            <JobProfitability key={job.id} jobId={job.id} recurring={job.kind==='recurring'} currency={job.currency}
              date={today()} revision={job.version} invoiced/>
          </section>}
          <nav aria-label={t('Job sections')} className="job-nav">
            {['details', 'visits', 'schedule', 'billing'].map((s) => (
              <Link
                aria-current={section === s ? 'page' : undefined}
                href={'/jobs/' + job.id + (s === 'details' ? '' : '/' + s)}
                key={s}
              >
                {t(titleCase(s))}
              </Link>
            ))}
            {job.status === 'closed' && (
              <Link href={'/jobs/' + job.id + '/follow-up'}>{t('Send job follow-up')}</Link>
            )}
            {job.quoteId && <Link href={'/quotes/' + job.quoteId}>{t('Source quote')}</Link>}
          </nav>
          <fieldset disabled={busy} style={{ border: 0, padding: 0, margin: 0 }}>
            {section === 'change-orders' ? <ChangeOrdersPanel job={job} reloadJob={async()=>setJob(await readJob(id))}/> : section === 'details' ? (
              <>
      <RecordBusinessUnit kind="job" id={job.id}/>
                <JobOverview job={job} />
                <EquipmentPanel jobId={job.id} propertyId={job.propertyId} clientId={job.clientId}/>
                <ChangeOrdersPanel job={job} reloadJob={async () => setJob(await readJob(id))} />
                <details className="job-edit-disclosure">
                  <summary>{t(job.canEdit ? 'Edit job details' : 'Additional job details')}</summary>
                  <Basics key={job.version} job={job} save={save} />
                  {job.canEdit && (
                    <form
                      className="job-card job-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const f = new FormData(e.currentTarget);
                        void save('setJobStatus', 'JobStatusInput', {
                          status: f.get('status'),
                          cancelOpenVisits: f.has('cancel')
                        });
                      }}
                    >
                      <h2>{t('Job status')}</h2>
                      <label>
                        {t('Change status')}
                        <select name="status" required defaultValue="">
                          <option disabled value="">{t('Change status…')}</option>
                          {status[job.status]?.map((s) => (
                            <option value={s} key={s}>
                              {t(titleCase(s))}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="inline-choice">
                        <input type="checkbox" name="cancel" />
                        {t('Cancel remaining open visits when closing')}
                      </label>
                      <button className="secondary">{t('Update status')}</button>
                    </form>
                  )}
                </details>
              </>
            ) : section === 'billing' ? (
              <>
                <Billing job={job} save={save} />
                {job.kind === 'recurring' && job.canPrice && (
                  <RecurringCollections jobId={job.id} version={job.version} />
                )}
              </>
            ) : (
              <>
                {(section === 'schedule' || job.kind === 'one_off') && <Dates job={job} save={save} />}
                <section className="job-card">
                  <h2>{t('Visits')}</h2>
                  {!job.visits.length && <p>{t('No visits scheduled.')}</p>}
                  {job.visits.map((v) => (
                    <div className="visit-row" key={v.id} id={v.id}>
                      <strong>
                        {localDate(v.day)}
                        {v.startsAt
                          ? ' · ' +
                            new Intl.DateTimeFormat(locale, {
                              timeStyle: 'short',
                              timeZone: v.tzid
                            }).format(new Date(v.startsAt))
                          : v.day
                            ? t(' · Anytime')
                            : ''}
                      </strong>
                      <small>
                        {v.durationMinutes}
                        {t(' minutes · ')}
                        {t(titleCase(v.state))}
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
                                  instructions: new FormData(e.currentTarget).get('text') || null
                                });
                              }}
                            >
                              <label>
                                {t('Visit instructions')}
                                <input
                                  name="text"
                                  defaultValue={v.instructionOverride ?? ''}
                                  placeholder={t('Inherit job instructions')}
                                />
                              </label>
                              <button className="secondary">{t('Save instructions')}</button>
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
                              {t('Acknowledge missing checklist answers')}
                            </label>
                            <button className="secondary">{t('Complete visit')}</button>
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
