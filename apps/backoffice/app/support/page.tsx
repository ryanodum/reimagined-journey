'use client';
import { useState } from 'react';
type Case = { id: string; summary: string; queue: string; status: string; business: string; sort_time: string };
type Detail = Case & {
  messages: { body: string; author: string; at: string }[];
  access: { id: string; expiresAt: string; revokedAt: string | null; actions: string[] }[];
  training: { id: string; status: string; service: string; startsAt: string }[];
  files: { id: string; format: string; staged: number; rejected: number }[];
  audit: { outcome: string; action: string; at: string }[];
};
async function api(path: string, input?: unknown) {
  const res = await fetch('/api/support/' + path, {
    method: input === undefined ? 'GET' : 'POST',
    headers: input === undefined ? {} : { 'content-type': 'application/json' },
    body: input === undefined ? undefined : JSON.stringify(input),
    cache: 'no-store',
  });
  const data = res.status === 204 ? {} : await res.json();
  if (!res.ok) throw Error(data.error?.message ?? 'Support operation failed.');
  return data;
}
export default function Desk() {
  const [signed, sign] = useState(false),
    [email, setEmail] = useState(''),
    [password, setPass] = useState(''),
    [rows, setRows] = useState<Case[]>([]),
    [hasMore, setHasMore] = useState(false),
    [record, show] = useState<Detail | null>(null),
    [error, notice] = useState(''),
    [busy, lock] = useState(false),
    [draft, setDraft] = useState({ caseId:'', body:'' }),
    [preview, setPreview] = useState<{ token: string; sections: string[]; expiresAt: string } | null>(null),
    [data, setData] = useState<Record<string, unknown>[] | null>(null),
    [header, setHeader] = useState(''),
    [field, setField] = useState('displayName');
  const body = draft.caseId === record?.id ? draft.body : '';
  function setBody(body: string) { setDraft({caseId:record?.id ?? '',body}); }
  function clearCase() {
    setPreview(null);
    setData(null);
    setDraft({caseId:'',body:''});
    setHeader('');
  }
  async function loadCases(after?: Case) {
    const params = new URLSearchParams({ limit: '51' });
    if (after) {
      params.set('before', after.sort_time);
      params.set('beforeId', after.id);
    }
    const page: Case[] = await api('cases?' + params.toString());
    setRows(previous => after ? [...previous, ...page.slice(0, 50)] : page.slice(0, 50));
    setHasMore(page.length > 50);
  }
  async function load(id: string) {
    show(await api('cases/' + id));
  }
  async function work(fn: () => Promise<void>, refresh = true) {
    lock(true);
    notice('');
    try {
      await fn();
      if (refresh) {
        await loadCases();
        if (record) await load(record.id);
      }
    } catch (e) {
      notice(e instanceof Error ? e.message : 'Request failed.');
    } finally {
      lock(false);
    }
  }
  return (
    <main className="operator support">
      <header className="op-top">
        <span>Support operations</span>
      </header>
      <h1 className="fw-title">Support desk</h1>
      {error && <p role="status">{error}</p>}
      {!signed ? (
        <form
          className="op-login fw-card"
          onSubmit={(e) => {
            e.preventDefault();
            void work(async () => {
              await api('login', { email, password });
              sign(true);
              setPass('');
              await loadCases();
            }, false);
          }}
        >
          <label>
            Operator email
            <input
              type="email"
              autoComplete="username"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>
          <label>
            Password
            <input
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPass(e.target.value)}
            />
          </label>
          <button disabled={busy}>Sign in to support</button>
        </form>
      ) : (
        <>
          <button
            disabled={busy}
            onClick={() =>
              void work(async () => {
                await api('logout', {});
                sign(false);
                show(null);
                setRows([]);
                setHasMore(false);
                clearCase();
              }, false)
            }
          >
            Sign out
          </button>
          <section className="support-panel fw-card">
            <h2>Assigned cases</h2>
            <div className="support-actions">
              <button
                disabled={busy}
                onClick={() =>
                  void work(async () => {
                    clearCase();
                    const r = await api('claim', {});
                    if (r.id) {
                      await load(r.id);
                      await loadCases();
                    } else notice('No waiting case matches your assignment.');
                  }, false)
                }
              >
                Claim next case
              </button>
              <button disabled={busy} onClick={() => void work(async () => {})}>Refresh cases</button>
            </div>
            {hasMore && <button disabled={busy} onClick={() => void work(() => loadCases(rows.at(-1)), false)}>
              Load older cases
            </button>}
            {rows.length > 0 && (
              <div className="fw-table-wrap">
                <table className="fw-table">
                  <thead>
                    <tr>
                      <th scope="col">Case</th>
                      <th scope="col">Queue</th>
                      <th scope="col">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.id}>
                        <td>
                          <button
                            disabled={busy}
                            onClick={() =>
                              void work(async () => {
                                clearCase();
                                await load(r.id);
                              }, false)
                            }
                          >
                            {r.business} · {r.summary}
                          </button>
                        </td>
                        <td>{r.queue}</td>
                        <td>{r.status}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
          {record && (
            <section className="support-panel fw-card">
              <h2>{record.summary}</h2>
              <p>
                {record.queue} · {record.status}
              </p>
              {record.messages.map((m) => (
                <p key={m.at}>
                  {m.author} · {m.body}
                </p>
              ))}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void work(async () => {
                    await api('cases/' + record.id + '/message', { body });
                    setBody('');
                  });
                }}
              >
                <label>
                  Reply
                  <textarea required value={body} onChange={(e) => setBody(e.target.value)} />
                </label>
                <button disabled={busy}>Send reply</button>
              </form>
              <h3>Customer-approved preview</h3>
              {record.access
                .filter((g) => !g.revokedAt && new Date(g.expiresAt) > new Date())
                .map((g) => (
                  <p key={g.id}>
                    <button
                      disabled={busy}
                      onClick={() =>
                        void work(async () => {
                          setData(null);
                          setPreview(await api('cases/' + record.id + '/preview/start', { grantId: g.id }));
                        })
                      }
                    >
                      Open read-only preview
                    </button>{' '}
                    {g.actions.join(', ')}
                  </p>
                ))}
              {preview && (
                <>
                  <p>Expires {new Date(preview.expiresAt).toLocaleTimeString()}</p>
                  {preview.sections.map((action) => (
                    <button
                      key={action}
                      onClick={() =>
                        void work(async () => {
                          setData(null);
                          setData(
                            (
                              await api('cases/' + record.id + '/preview/read', {
                                previewToken: preview.token,
                                section: action,
                              })
                            ).records,
                          );
                        })
                      }
                    >
                      {action}
                    </button>
                  ))}
                  {data?.map((r, i) => (
                    <p key={i}>
                      {Object.entries(r)
                        .map(([k, v]) => k + ' ' + String(v))
                        .join(' · ')}
                    </p>
                  ))}
                </>
              )}
              {record.training.map((tr) => (
                <p key={tr.id}>
                  {tr.service} · {new Date(tr.startsAt).toLocaleString()} · {tr.status}{' '}
                  {tr.status === 'scheduled' &&
                    ['completed', 'canceled'].map((s) => (
                      <button
                        key={s}
                        disabled={busy}
                        onClick={() =>
                          void work(async () => {
                            await api('cases/' + record.id + '/training', { sessionId: tr.id, status: s });
                          })
                        }
                      >
                        {s === 'completed' ? 'Complete session' : 'Cancel session'}
                      </button>
                    ))}
                </p>
              ))}
              {record.files.map((f) => (
                <fieldset key={f.id}>
                  <legend>
                    {f.format} import · {f.rejected} rejected
                  </legend>
                  <label>
                    Source column
                    <input value={header} onChange={(e) => setHeader(e.target.value)} />
                  </label>
                  <label>
                    Customer field
                    <select value={field} onChange={(e) => setField(e.target.value)}>
                      {['displayName', 'email', 'phone', 'city', 'addressLine'].map((v) => (
                        <option key={v}>{v}</option>
                      ))}
                    </select>
                  </label>
                  <button
                    disabled={!header || busy}
                    onClick={() =>
                      void work(async () => {
                        await api('cases/' + record.id + '/map-import', {
                          importId: f.id,
                          mapping: [{ header, field }],
                        });
                      })
                    }
                  >
                    Validate mapping
                  </button>
                </fieldset>
              ))}
              {record.audit.length > 0 && (
                <div className="fw-table-wrap">
                  <table className="fw-table">
                    <caption>Audit history</caption>
                    <thead>
                      <tr>
                        <th scope="col">Action</th>
                        <th scope="col">Outcome</th>
                        <th scope="col">Time</th>
                      </tr>
                    </thead>
                    <tbody>
                      {record.audit.map((a, i) => (
                        <tr key={i}>
                          <td>{a.action}</td>
                          <td>{a.outcome}</td>
                          <td>{new Date(a.at).toLocaleString()}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <button
                disabled={busy || record.status === 'closed'}
                onClick={() =>
                  void work(async () => {
                    await api('cases/' + record.id + '/close', {});
                    setPreview(null);
                    setData(null);
                  })
                }
              >
                {record.training.some(session => session.status === 'scheduled')
                  ? 'Close case and cancel scheduled sessions'
                  : 'Close case'}
              </button>
            </section>
          )}
        </>
      )}
    </main>
  );
}
