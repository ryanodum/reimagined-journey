'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { RequestRow } from '../lib/models';
import { graph, message, titleCase } from '../lib/staff';
import { useWorkspace } from './WorkspaceContext';
import { Alert, Icon } from './ui';
export const requestFields = 'id summary status clientId propertyId createdAt duplicateCandidateCount';
export function Requests() {
  const { role } = useWorkspace();
  const [rows, setRows] = useState<RequestRow[]>([]),
    [cursor, setCursor] = useState<string | null>(null),
    [more, setMore] = useState(false),
    [busy, setBusy] = useState(true),
    [error, setError] = useState(''),
    [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    setBusy(true);
    setError('');
    graph<{ intakeRequests: RequestRow[] }>(
      `query Queue($afterId:ID){intakeRequests(limit:26,afterId:$afterId){${requestFields}}}`,
      { afterId: cursor }
    )
      .then((r) => {
        if (active) {
          setRows((old) =>
            cursor ? [...old, ...r.intakeRequests.slice(0, 25)] : r.intakeRequests.slice(0, 25)
          );
          setMore(r.intakeRequests.length > 25);
        }
      })
      .catch((e) => {
        if (active) setError(message(e));
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [cursor, attempt]);
  return (
    <>
      <header className="pagehead">
        <h1>Request inbox</h1>
        <Link className="secondary" href="/requests/ai">Request automation and alerts</Link>
        <p className="subtitle">Review incoming work and turn approved requests into quotes or jobs.</p>
        {['owner', 'admin'].includes(role) && (
          <Link className="secondary" href="/forms">
            Manage booking forms
          </Link>
        )}
      </header>
      <Alert>{error}</Alert>
      {error && (
        <button className="secondary" onClick={() => retry(attempt + 1)}>
          Retry
        </button>
      )}
      <div className="list">
        <div className="table-head request-grid">
          <span>Request</span>
          <span>Received</span>
          <span>Status</span>
          <span />
        </div>
        {rows.map((r) => (
          <Link className="list-row request-grid" key={r.id} href={'/requests/' + r.id}>
            <div className="person">
              <span className="square">
                <Icon name="clipboard" />
              </span>
              <strong>{r.summary}</strong>
            </div>
            <time dateTime={r.createdAt}>
              {new Date(r.createdAt).toLocaleDateString(undefined, {
                month: 'short',
                day: 'numeric',
                year: 'numeric',
              })}
            </time>
            <span>
              <span className={'status ' + r.status}>{titleCase(r.status)}</span>
            </span>
            <span className="open">
              Review <Icon name="arrow" />
            </span>
          </Link>
        ))}
        {busy && (
          <div className="empty" role="status">
            Loading requests…
          </div>
        )}
        {!busy && !error && !rows.length && (
          <div className="empty">
            <h3>No requests yet</h3>
            <p>New submissions and requests recorded by staff appear here.</p>
          </div>
        )}
      </div>
      {!busy && more && (
        <button className="secondary more" onClick={() => setCursor(rows[rows.length - 1].id)}>
          Load more requests
        </button>
      )}
    </>
  );
}
