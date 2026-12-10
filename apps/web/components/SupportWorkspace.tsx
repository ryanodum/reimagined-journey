'use client';
import { useEffect, useState } from 'react';
import { graph, message } from '../lib/staff';
import { Alert } from './ui';
import { useWebLocale } from './WebLocale';
type Hub = {
  plan: string;
  live: boolean;
  hours: string;
  phone: string | null;
  priorityPhone: string | null;
  email: string | null;
  guides: { title: string; href: string }[];
  cases: { id: string; summary: string; queue: string; status: string }[];
  canGrant: boolean;
  canExport: boolean;
};
type Detail = {
  id: string;
  summary: string;
  queue: string;
  status: string;
  specialist: string | null;
  messages: { body: string; author: string; at: string }[];
  access: { id: string; actions: string[]; expiresAt: string; revokedAt: string | null }[];
  audit: { action: string; at: string; outcome: string }[];
  training: {
    id: string;
    service: string;
    startsAt: string;
    minutes: number;
    status: string;
    sandboxId: string | null;
  }[];
  files: {
    id: string;
    format: string;
    staged: number;
    rejected: number;
    error: string | null;
    completedAt: string | null;
  }[];
};
export function HelpSupportLabel() {
  return useWebLocale().t('Help & support');
}

export function SupportWorkspace() {
  const [hub, setHub] = useState<Hub | null>(null),
    [record, setRecord] = useState<Detail | null>(null),
    [error, fail] = useState(''),
    [busy, lock] = useState(false),
    [queue, q] = useState('standard'),
    [channel, ch] = useState('chat'),
    [summary, setSummary] = useState(''),
    [body, setBody] = useState(''),
    [scopes, select] = useState<string[]>(['preview.account']),
    [mins, setMins] = useState(30),
    [date, setDate] = useState(''),
    [length, setLength] = useState(60),
    [format, setFormat] = useState('csv'),
    [file, setFile] = useState<File | null>(null);
  const fetchAll = async () =>
    setHub((await graph<{ supportAvailability: Hub }>('{supportAvailability}')).supportAvailability);
  const load = async (id: string) =>
    setRecord(
      (await graph<{ supportCase: Detail }>('query($id:ID!){supportCase(id:$id)}', { id })).supportCase,
    );
  const act = async (fn: () => Promise<void>, refresh = true) => {
    lock(true);
    fail('');
    try {
      await fn();
      await fetchAll();
      if (refresh && record) await load(record.id);
    } catch (e) {
      fail(message(e));
    } finally {
      lock(false);
    }
  };
  useEffect(() => {
    fetchAll().catch((e) => fail(message(e)));
  }, []);
  async function transfer() {
    const result = await graph<{ ownerSupportExport: { files: { name: string; contentBase64: string }[] } }>(
      'mutation($c:ID!,$id:ID!){ownerSupportExport(caseId:$c,requestId:$id,format:"csv")}',
      { c: record!.id, id: crypto.randomUUID() },
    );
    for (const f of result.ownerSupportExport.files) {
      const b = Uint8Array.from(atob(f.contentBase64), (c) => c.charCodeAt(0)),
        url = URL.createObjectURL(new Blob([b], { type: 'text/csv' })),
        a = document.createElement('a');
      a.href = url;
      a.download = f.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }
  }
  return (
    <section className="ab">
      <h1><HelpSupportLabel /></h1>
      <Alert>{error}</Alert>
      {hub && (
        <>
          <div className="ab-card">
            <h2>Contact support</h2>
            <p>
              {hub.live ? 'Live support is open' : 'Live support is closed'} · {hub.hours}
            </p>
            {hub.email && (
              <p>
                <a href={'mailto:' + hub.email}>{hub.email}</a>
              </p>
            )}
            {hub.phone && (
              <p>
                <a href={'tel:' + hub.phone}>{hub.phone}</a>
              </p>
            )}
            {hub.priorityPhone && (
              <p>
                Priority line <a href={'tel:' + hub.priorityPhone}>{hub.priorityPhone}</a>
              </p>
            )}
            <details>
              <summary>Help resources</summary>
              {hub.guides.map((g) => (
                <p key={g.href}>
                  <a href={g.href}>{g.title}</a>
                </p>
              ))}
            </details>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void act(async () => {
                  const r = await graph<{ openSupportCase: { id: string } }>(
                    'mutation($i:SupportCaseInput!){openSupportCase(input:$i)}',
                    { i: { queue, channel, summary } },
                  );
                  await load(r.openSupportCase.id);
                  setSummary('');
                }, false);
              }}
            >
              <label>
                Case type
                <select aria-label="Case type" value={queue} onChange={(e) => q(e.target.value)}>
                  <option value="standard">General support</option>
                  {hub.plan !== 'Core' && <option value="onboarding">Training and onboarding</option>}
                  {hub.plan === 'Plus' && (
                    <>
                      <option value="priority">Priority support</option>
                      <option value="migration">Assisted data import</option>
                      <option value="api_specialist">API specialist tour</option>
                    </>
                  )}
                </select>
              </label>
              <label>
                Channel
                <select aria-label="Channel" value={channel} onChange={(e) => ch(e.target.value)}>
                  {['chat', 'email', 'phone', 'self_service'].map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </label>
              <label>
                Case summary
                <textarea required value={summary} onChange={(e) => setSummary(e.target.value)} />
              </label>
              <button className="primary" disabled={busy}>
                Open case
              </button>
            </form>
          </div>
          <div className="ab-card">
            <h2>Your cases</h2>
            {hub.cases.map((c) => (
              <button key={c.id} disabled={busy} onClick={() => void act(() => load(c.id), false)}>
                {c.summary} · {c.status}
              </button>
            ))}
          </div>
        </>
      )}
      {record && (
        <div className="ab-card">
          <h2>{record.summary}</h2>
          <p>
            {record.status} · {record.specialist ?? 'In support queue'}
          </p>
          <button disabled={busy} onClick={() => void act(async () => {})}>
            Refresh case
          </button>
          {record.messages.map((m) => (
            <p key={m.at}>
              {m.author} · {m.body}
            </p>
          ))}
          {record.status !== 'closed' && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void act(async () => {
                  await graph('mutation($id:ID!,$b:String!){messageSupportCase(id:$id,body:$b)}', {
                    id: record.id,
                    b: body,
                  });
                  setBody('');
                });
              }}
            >
              <label>
                Message
                <textarea required value={body} onChange={(e) => setBody(e.target.value)} />
              </label>
              <button disabled={busy}>Send message</button>
            </form>
          )}
          {hub?.canGrant && record.specialist && record.status !== 'closed' && (
            <fieldset>
              <legend>Temporary read-only access</legend>
              {['preview.account', 'preview.clients', 'preview.schedule'].map((s) => (
                <label key={s}>
                  <span>
                    <input
                      type="checkbox"
                      checked={scopes.includes(s)}
                      onChange={(e) =>
                        select((v) => (e.target.checked ? [...v, s] : v.filter((i) => i !== s)))
                      }
                    />
                    {s.slice(8)}
                  </span>
                </label>
              ))}
              <label>
                Minutes
                <input
                  type="number"
                  min="1"
                  max="120"
                  value={mins}
                  onChange={(e) => setMins(Number(e.target.value))}
                />
              </label>
              <button
                disabled={!scopes.length || busy}
                onClick={() =>
                  void act(async () => {
                    await graph('mutation($i:SupportAccessInput!){approveSupportAccess(input:$i)}', {
                      i: { caseId: record.id, actions: scopes, minutes: mins },
                    });
                  })
                }
              >
                Approve specialist access
              </button>{' '}
              <button
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    await graph('mutation($c:ID!){revokeSupportAccess(caseId:$c)}', { c: record.id });
                  })
                }
              >
                Revoke access
              </button>
            </fieldset>
          )}
          {record.access.map((a) => (
            <p key={a.id}>
              {a.revokedAt ? 'Revoked' : new Date(a.expiresAt) < new Date() ? 'Expired' : 'Approved'} ·{' '}
              {a.actions.join(', ')} · expires {new Date(a.expiresAt).toLocaleTimeString()}
            </p>
          ))}
          {record.audit.map((a, i) => (
            <p key={i}>
              {a.outcome} · {a.action} · {new Date(a.at).toLocaleString()}
            </p>
          ))}
          {['onboarding', 'api_specialist'].includes(record.queue) && record.specialist && (
            <fieldset>
              <legend>Schedule a session</legend>
              <label>
                Start time
                <input type="datetime-local" value={date} onChange={(e) => setDate(e.target.value)} />
              </label>
              <label>
                Duration in minutes
                <input
                  type="number"
                  min="15"
                  max="180"
                  value={length}
                  onChange={(e) => setLength(Number(e.target.value))}
                />
              </label>
              <button
                disabled={!date || busy}
                onClick={() =>
                  void act(async () => {
                    await graph(
                      'mutation($i:SupportTrainingInput!){' +
                        (record.queue === 'api_specialist'
                          ? 'bookApiSpecialistTour'
                          : 'scheduleDedicatedOnboarding') +
                        '(input:$i)}',
                      { i: { caseId: record.id, startsAt: new Date(date).toISOString(), minutes: length } },
                    );
                  })
                }
              >
                Book session
              </button>
            </fieldset>
          )}
          {record.training.map((a) => (
            <p key={a.id}>
              {new Date(a.startsAt).toLocaleString()} · {a.minutes} minutes · {a.status}{' '}
              {a.service === 'api_tour' && a.status === 'completed' && (
                <button
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      await graph('mutation($c:ID!,$s:ID!){connectTourSandbox(caseId:$c,sessionId:$s)}', {
                        c: record.id,
                        s: a.id,
                      });
                    })
                  }
                >
                  Link sandbox
                </button>
              )}
            </p>
          ))}
          {record.queue === 'migration' && (
            <fieldset>
              <legend>Assisted import</legend>
              <label>
                Source format
                <select aria-label="Source format" value={format} onChange={(e) => setFormat(e.target.value)}>
                  {['csv', 'tsv', 'psv', 'vcard'].map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
              </label>
              <label>
                Source file
                <input type="file" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
              </label>
              <button
                disabled={!file || busy}
                onClick={() =>
                  void act(async () => {
                    if (file!.size >= 2500000) throw Error('Choose a file smaller than 2.5 MB.');
                    const u = new Uint8Array(await file!.arrayBuffer());
                    let raw = '';
                    for (let n = 0; n < u.length; n += 16384)
                      raw += String.fromCharCode(...u.subarray(n, n + 16384));
                    await graph('mutation($i:AssistedFile!){stageAssistedImport(input:$i)}', {
                      i: { caseId: record.id, format, contentBase64: btoa(raw) },
                    });
                  })
                }
              >
                Stage source
              </button>
              {record.files.map((f) => (
                <p key={f.id}>
                  {f.staged} valid · {f.rejected} rejected ·{' '}
                  {f.error ?? (f.completedAt ? 'Imported' : 'Ready for approval')}{' '}
                  {!f.error && !f.completedAt && (
                    <button
                      disabled={busy}
                      onClick={() =>
                        void act(async () => {
                          await graph(
                            'mutation($c:ID!,$f:ID!){approveAssistedImport(caseId:$c,importId:$f)}',
                            { c: record.id, f: f.id },
                          );
                        })
                      }
                    >
                      Approve import
                    </button>
                  )}
                </p>
              ))}
            </fieldset>
          )}
          {hub?.canExport && (
            <button disabled={busy} onClick={() => void act(transfer)}>
              Download customer export
            </button>
          )}
        </div>
      )}
    </section>
  );
}
