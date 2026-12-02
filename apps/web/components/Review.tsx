'use client';
import Link from 'next/link';
import {RequestDraftAction} from './RequestAi';
import { useEffect, useRef, useState } from 'react';
import type { RequestRow } from '../lib/models';
import { graph, message, titleCase } from '../lib/staff';
import { requestFields } from '../lib/models';
import { Alert, Feedback, Icon } from './ui';
type Detail = RequestRow & {
  answers: Record<string, unknown>;
  duplicateCandidateIds: string[];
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
  const key = useRef<{ signature: string; id: string } | null>(null);
  useEffect(() => {
    let active = true;
    setError('');
    graph<{ intakeRequest: Detail }>(
      `query Request($id:ID!){intakeRequest(requestId:$id){${requestFields} answers duplicateCandidateIds uploads {assetId name mimeType byteCount}}}`,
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
      if (action === 'job' || action === 'quote') {
        if (action === 'job' && !start) throw new Error('Choose a start date and time.');
        const signature = JSON.stringify([id, action, start]);
        if (key.current?.signature !== signature) key.current = { signature, id: crypto.randomUUID() };
        const value = await graph<{ convertRequest: { targetId: string; target: string } }>(
          'mutation Convert($input:ConvertRequestInput!){convertRequest(input:$input){requestId target targetId}}',
          {
            input: {
              requestId: id,
              target: action,
              commandId: key.current.id,
              ...(action === 'job' ? { startsAt: new Date(start).toISOString() } : {}),
            },
          }
        );
        setNotice(titleCase(action) + ' created · ' + value.convertRequest.targetId);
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
            <span>Received {new Date(row.createdAt).toLocaleString()}</span>
          </div>
        )}
      </header>
      <Alert>{error}</Alert>
      <Feedback>{notice}</Feedback>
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
                    <dt>{k}</dt>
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
              {row.duplicateCandidateIds.length > 0 && (
                <div className="panel form">
                  <h3>Possible client matches</h3>
                  <p>Review a match before linking this request to an existing client.</p>
                  {row.duplicateCandidateIds.map((c, i) => (
                    <div key={c} className="split">
                      <label className="check">
                        <input
                          type="radio"
                          name="match"
                          value={c}
                          checked={candidate === c}
                          onChange={() => setCandidate(c)}
                        />
                        Candidate {i + 1}
                      </label>
                      <Link href={'/clients/' + c}>Open record</Link>
                    </div>
                  ))}
                  <button className="secondary" disabled={!candidate || busy} onClick={() => act('match')}>
                    Link selected client
                  </button>
                </div>
              )}
              {mode === 'job' ? (
                <form
                  className="form panel"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void act('job');
                  }}
                >
                  <label>
                    Job start in your local time
                    <input
                      required
                      type="datetime-local"
                      value={start}
                      onChange={(e) => setStart(e.target.value)}
                    />
                  </label>
                  <div className="actions">
                    <button className="primary" disabled={busy}>
                      Create scheduled job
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
                      Approve request
                    </button>
                  )}
                  {['new', 'assessed'].includes(row.status) && (
                    <>
                      <button className="secondary" disabled={busy} onClick={() => act('quote')}>
                        Convert to quote
                      </button>
                      <button className="secondary" disabled={busy} onClick={() => setMode('job')}>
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
