'use client';
import { instantAt } from './schedule/model';
import { useOffice } from './workspace/OfficeContext';
import { useStaffRead } from '../lib/use-staff-read';
import Link from 'next/link';
import {RequestDraftAction} from './RequestAi';
import { useEffect, useRef, useState } from 'react';
import type { RequestRow } from '../lib/models';
import { graph, message, titleCase } from '../lib/staff';
import { requestFields } from '../lib/models';
import { Alert, Feedback, Icon } from './ui';
type Detail = RequestRow & {
  answers: Record<string, unknown>;
  questionLabels: Record<string,string>;
  formId: string | null;
  conversion: {target:string; targetId:string} | null;
  duplicateCandidates: {id:string; name:string; contact:string|null; address:string|null}[];
  schedulingForms: {id:string; name:string; bookingType:string}[];
  hasServices:boolean;
  uploads: { assetId: string; name: string; mimeType: string; byteCount: number }[];
};
export function Review({ id, embedded=false, onChange }: { id: string; embedded?: boolean; onChange?: () => void }) {
  const [row, setRow] = useState<Detail | null>(null),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false),
    [revision, refresh] = useState(0);
  const [mode, setMode] = useState(''),
    [start, setStart] = useState(''),
    [candidate, setCandidate] = useState('');
  const timezone = useOffice().card?.timezone;
  const [suggest,setSuggest]=useState(false),[local,setLocal]=useState(''),[technician,setTechnician]=useState('');
  const [destination,setDestination]=useState('');
  const [formChoice, chooseForm] = useState('');
  const [day, setDay] = useState('');
  const scheduling = mode === 'job' || mode === 'assessment';
  const team=useStaffRead<{id:string;name:string}[]>('{result:jobTeamChoices{id name}}',{},revision,scheduling && !suggest);
  const forms = row?.schedulingForms.filter(f => mode === 'assessment' || row.hasServices || f.bookingType !== 'service') ?? [];
  const formId = forms.find(f=>f.id===(formChoice || row?.formId))?.id ?? '';
  const fromDay = day || new Intl.DateTimeFormat('en-CA', { timeZone:timezone, year:'numeric',month:'2-digit',day:'2-digit' }).format(new Date());
  const slots = useStaffRead<string[]>('query($requestId:ID!,$formId:ID!,$fromDay:String!,$assessment:Boolean!){result:requestSchedulingSlots(requestId:$requestId,formId:$formId,fromDay:$fromDay,assessment:$assessment)}',
    {requestId:id,formId,fromDay,assessment:mode==='assessment'}, revision, scheduling && suggest && !!formId);
  const key = useRef<{ signature: string; id: string } | null>(null);
  useEffect(() => {
    let active = true;
    setError('');
    graph<{ intakeRequest: Detail }>(
      `query Request($id:ID!){intakeRequest(requestId:$id){${requestFields} answers questionLabels formId hasServices conversion{target targetId} schedulingForms{id name bookingType} duplicateCandidates{id name contact address} uploads {assetId name mimeType byteCount}}}`,
      { id }
    )
      .then((r) => {
        if (active) setRow(r.intakeRequest);
      })
      .catch((e) => {
        if (active) setError(message(e));
      });
    return () => {
      active = false;
    };
  }, [id, revision]);
  async function act(action: string) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if ((action==='assessment' || action==='job') && !suggest) {
        const [date,time]=local.split('T');
        const input={target:action,requestId:id,memberId:technician,startsAt:instantAt(date,time,timezone || 'UTC')};
        const signature=JSON.stringify(input);
        if(key.current?.signature!==signature)key.current={signature,id:crypto.randomUUID()};
        const r=await graph<{bookOfficeRequest:{jobId:string|null;scheduleItemId:string}}>(
          'mutation($i:OfficeBookingInput!){bookOfficeRequest(input:$i){jobId scheduleItemId}}',{i:{...input,commandId:key.current.id}});
        setDestination(r.bookOfficeRequest.jobId ? '/jobs/'+r.bookOfficeRequest.jobId : '/schedule?date='+date+'&item='+r.bookOfficeRequest.scheduleItemId);
        setNotice(action==='assessment'?'Assessment scheduled.':'Job and first visit created.');
      } else if (action === 'assessment' || action === 'job' || action === 'quote') {
        if (action !== 'quote' && !slots?.data?.includes(start)) throw new Error('Choose a start date and time.');
        const signature = JSON.stringify([id, action, start, formId]);
        if (key.current?.signature !== signature) key.current = { signature, id: crypto.randomUUID() };
        if (action === 'assessment') {
          const appointment=await graph<{scheduleAssessment:{scheduleItemId:string;startsAt:string;timezone:string}}>('mutation($input:ScheduleAssessmentInput!){scheduleAssessment(input:$input){scheduleItemId startsAt timezone}}',
            {input:{requestId:id,commandId:key.current.id,formId,startsAt:start}});
          const booking=appointment.scheduleAssessment;
          const day=new Intl.DateTimeFormat('en-CA',{timeZone:booking.timezone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(booking.startsAt));
          setDestination('/schedule?date='+day+'&item='+booking.scheduleItemId);
          setNotice('Assessment scheduled.');
        } else {
        const value = await graph<{ convertRequest: { targetId: string; target: string } }>(
          'mutation Convert($input:ConvertRequestInput!){convertRequest(input:$input){requestId target targetId}}',
          {
            input: {
              requestId: id,
              target: action,
              commandId: key.current.id,
              ...(action === 'job' ? { startsAt: start, formId } : {}),
            },
          }
        );
        setRow(current => current && {...current,status:'converted',conversion:value.convertRequest});
        setNotice(titleCase(action) + ' created · ' + value.convertRequest.targetId);
        }
      } else if (action === 'complete' || (row?.status === 'pending_assessment' && action !== 'match')) {
        const signature = JSON.stringify([id, action]);
        if (key.current?.signature !== signature) key.current = { signature, id: crypto.randomUUID() };
        const input = {
          requestId: id,
          commandId: key.current.id,
          ...(action === 'complete' ? {} : { approve: action === 'approve' }),
        };
        const op = action === 'complete' ? 'completeAssessment' : 'reviewAssessmentBooking';
        const kind = action === 'complete' ? 'CompleteAssessmentInput' : 'ReviewAssessmentBookingInput';
        const r = await graph<Record<string, { status: string }>>(
          `mutation Booking($input:${kind}!){${op}(input:$input){status}}`,
          { input }
        );
        setNotice('Review saved · ' + titleCase(r[op].status));
      } else {
        const r = await graph<{ reviewIntakeRequest: { status: string } }>(
          'mutation Review($input:ReviewIntakeRequestInput!){reviewIntakeRequest(input:$input){id status}}',
          {
            input: { requestId: id, action, ...(action === 'match' ? { candidateClientId: candidate } : {}) },
          }
        );
        setNotice('Review saved · ' + titleCase(r.reviewIntakeRequest.status));
      }
      setMode('');
      refresh((n) => n + 1);
      onChange?.();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  const fields = Object.entries(row?.answers ?? {});
  return (
    <>
      {!embedded && <Link className="back" href="/requests">
        <Icon name="back" />
        Request inbox
      </Link>}
      <header className="pagehead">
        {embedded ? <h2>{row?.summary || 'Review request'}</h2> : <h1>{row?.summary || 'Review request'}</h1>}
        {row && (
          <div className="meta">
            <span className={'status ' + row.status}>{titleCase(row.status)}</span>
            <span>Received {new Date(row.createdAt).toLocaleString(undefined,{timeZone:timezone,timeZoneName:'short'})}</span>
          </div>
        )}
      </header>
      <Alert>{error}</Alert>
      <Feedback>{notice}</Feedback>
      {destination && <Link href={destination}>Open scheduled work</Link>}
      {row?.conversion && <Link href={(row.conversion.target === 'job' ? '/jobs/' : '/quotes/') + row.conversion.targetId}>
        Open {row.conversion.target}</Link>}
      {row?.propertyId&&<RequestDraftAction id={id}/>}
      {!row &&
        (!error ? (
          <p role="status">Loading request…</p>
        ) : (
          <button className="secondary" onClick={() => refresh((n) => n + 1)}>
            Retry
          </button>
        ))}
      {row && (
        <>
          <section className="record-section">
            <div className="split">
              <h2>Request details</h2>
              <Link className="secondary" href={'/clients/' + row.clientId}>
                Open client <Icon name="arrow" />
              </Link>
            </div>
            {fields.length > 0 && (
              <dl className="definitions">
                {fields.map(([k, v]) => (
                  <div key={k}>
                    <dt>{row.questionLabels[k] ?? (/^[0-9a-f-]{36}$/i.test(k) ? 'Additional answer' : titleCase(k))}</dt>
                    <dd>{typeof v === 'object' ? JSON.stringify(v) : String(v)}</dd>
                  </div>
                ))}
              </dl>
            )}
            {row.uploads.map((u) => (
              <a className="file" key={u.assetId} href={'/api/staff/uploads/' + id + '/' + u.assetId}>
                {u.name || 'Attached image'} <small>{Math.ceil(u.byteCount / 1024)} KB</small>
              </a>
            ))}
          </section>
          {!['converted', 'declined', 'archived'].includes(row.status) && (
            <section className="record-section">
              <h2>Review and next steps</h2>
              {row.duplicateCandidates.length > 0 && (
                <div className="panel form">
                  <h3>Possible client matches</h3>
                  <p>Review a match before linking this request to an existing client.</p>
                  {row.duplicateCandidates.map((c) => (
                    <div key={c.id} className="split">
                      <label className="check">
                        <input
                          type="radio"
                          name="match"
                          value={c.id}
                          checked={candidate === c.id}
                          onChange={() => setCandidate(c.id)}
                        />
                        {[c.name,c.contact,c.address].filter(Boolean).join(' · ')}
                      </label>
                      <Link href={'/clients/' + c.id}>Open record</Link>
                    </div>
                  ))}
                  <button className="secondary" disabled={!candidate || busy} onClick={() => act('match')}>
                    Link selected client
                  </button>
                </div>
              )}
              {scheduling ? (
                <form
                  className="form panel"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void act(mode);
                  }}
                >
                  <label><input type="checkbox" checked={suggest} onChange={e=>setSuggest(e.target.checked)}/>Suggest available times</label>
                  {!suggest ? <>
                    <label>Start date and time ({timezone})<input type="datetime-local" required value={local} onChange={e=>setLocal(e.target.value)}/></label>
                    <label>Technician<select required value={technician} onChange={e=>setTechnician(e.target.value)}>
                      <option value="">Choose a technician</option>{team?.data?.map(m=><option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
                    {team?.error && <Alert>{team.error}</Alert>}
                  </> : <><label>Booking form
                    <select required value={formId} onChange={e=>{chooseForm(e.target.value);setStart('');}}>
                      <option value="">Choose a published form</option>
                      {forms.map(f=><option key={f.id} value={f.id}>{f.name}</option>)}
                    </select>
                  </label>
                  {!forms.length && <p>No eligible booking forms with work windows cover this property.</p>}
                  <label>Week starting <input required type="date" value={fromDay} onChange={e=>{setDay(e.target.value);setStart('');}} /></label>
                  <label>Available time ({timezone})
                    <select required value={slots?.data?.includes(start) ? start : ''} onChange={e=>setStart(e.target.value)}>
                      <option value="">Choose an available appointment</option>
                      {slots?.data?.map(s=><option key={s} value={s}>{new Date(s).toLocaleString(undefined,{timeZone:timezone,timeZoneName:'short'})}</option>)}
                    </select>
                  </label>
                  {slots?.error && <Alert>{slots.error}</Alert>}
                  {slots?.data?.length === 0 && <p>No appointments available this week.</p>}</>}
                  <div className="actions">
                    <button className="primary" disabled={busy}>
                      {mode === 'job' ? 'Create scheduled job' : 'Schedule assessment'}
                    </button>
                    <button type="button" className="secondary" onClick={() => setMode('')}>
                      Cancel
                    </button>
                  </div>
                </form>
              ) : mode === 'decline' ? (
                <div className="panel">
                  <h3>Decline this request?</h3>
                  <div className="actions">
                    <button className="primary" disabled={busy} onClick={() => act('decline')}>
                      Confirm decline
                    </button>
                    <button className="secondary" onClick={() => setMode('')}>
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <div className="actions">
                  {['new', 'pending_assessment'].includes(row.status) && (
                    <button className="primary" disabled={busy} onClick={() => act('approve')}>
                      {row.status==='pending_assessment'?'Confirm assessment':'Mark reviewed'}
                    </button>
                  )}
                  {['new', 'assessed'].includes(row.status) && (
                    <>
                      <button className="secondary" disabled={busy} onClick={() => act('quote')}>
                        Convert to quote
                      </button>
                      <button className="secondary" disabled={busy} onClick={() => {setStart('');setMode('assessment');}}>Schedule assessment</button>
                      <button className="secondary" disabled={busy} onClick={() => {setStart('');setMode('job');}}>
                        Convert to job
                      </button>
                    </>
                  )}
                  {row.status === 'scheduled' && (
                    <button className="secondary" disabled={busy} onClick={() => act('complete')}>
                      Complete assessment
                    </button>
                  )}
                  {['new', 'pending_assessment'].includes(row.status) && (
                    <button className="text-button" disabled={busy} onClick={() => setMode('decline')}>
                      Decline request
                    </button>
                  )}
                </div>
              )}
            </section>
          )}
        </>
      )}
    </>
  );
}
