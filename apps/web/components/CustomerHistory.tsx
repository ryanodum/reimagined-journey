'use client';
import { ClientBalances } from './ClientBalances';
import { useEffect, useState } from 'react';
import { graph, message, titleCase } from '../lib/staff';
import { Alert } from './ui';

type Item = {
  id: string;
  kind: string;
  label: string;
  state: string;
  occurredAt: string | null;
  sourceClientId: string;
  href: string | null;
};
export function CustomerHistory({ clientId }: { clientId: string }) {
  const [mode, setMode] = useState<'clientTimeline' | 'clientCommunications'>('clientTimeline');
  const [open, setOpen] = useState(true),
    [offset, setOffset] = useState(0),
    [rows, setRows] = useState<Item[]>([]),
    [more, setMore] = useState(false);
  const [error, setError] = useState(''),
    [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!open) return;
    let current = true;
    setLoading(true);
    setError('');
    graph<Record<string, Item[]>>(
      'query History($id:ID!,$offset:Int!){' +
        mode +
        '(clientId:$id,limit:21,offset:$offset){id kind label state occurredAt sourceClientId href}}',
      { id: clientId, offset },
    )
      .then((r) => {
        if (current) {
          setRows(r[mode].slice(0, 20));
          setMore(r[mode].length > 20);
        }
      })
      .catch((e) => {
        if (current) {
          setRows([]);
          setError(message(e));
        }
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [clientId, mode, offset, open]);
  return (
    <section className="record-section">
      <div className="split">
        <h2>Customer history</h2>
        <button className="secondary" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Hide history' : 'Show history'}
        </button>
      </div>
      {open && (
        <>
          <div className="seg">
            {(['clientTimeline', 'clientCommunications'] as const).map((m) => (
              <button
                key={m}
                aria-pressed={mode === m}
                onClick={() => {
                  setOffset(0);
                  setMode(m);
                }}
              >
                {m === 'clientTimeline' ? 'Work and billing' : 'Communications'}
              </button>
            ))}
          </div>
          {mode === 'clientTimeline' && <ClientBalances key={clientId} clientId={clientId} />}
          <Alert>{error}</Alert>
          {loading ? (
            <p role="status">Loading history…</p>
          ) : rows.length ? (
            <ul className="list">
              {rows.map((r) => (
                <li className="detail-row" key={r.kind + r.id}>
                  <div className="row-content">
                    {r.href ? <a href={r.href}><strong>{titleCase(r.kind)} · {r.label}</strong></a> :
                      <details><summary>{titleCase(r.kind)} · {r.label}</summary>
                        <p>Record ID {r.id}</p><p>{titleCase(r.state)}</p></details>}
                    <p>
                      {titleCase(r.state)}
                      {r.occurredAt ? ' · ' + new Date(r.occurredAt).toLocaleString() : ''}
                      {r.sourceClientId !== clientId ? ' · Merged record' : ''}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p>No visible history for this selection.</p>
          )}
          <div className="actions">
            {offset > 0 && (
              <button className="secondary" onClick={() => setOffset(Math.max(0, offset - 20))}>
                Previous
              </button>
            )}
            {more && (
              <button className="secondary" onClick={() => setOffset(offset + 20)}>
                Next
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
