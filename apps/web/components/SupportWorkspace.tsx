'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { graph, message } from '../lib/staff';
import { Alert } from './ui';
import { useWebLocale } from './WebLocale';
type Hub = {
  plan: string;
  live: boolean;
  hours: string | null;
  asyncTickets: boolean;
  channels: string[];
  phone: string | null;
  priorityPhone: string | null;
  email: string | null;
  guides: { topic: string; category: string; readMinutes: number; title: string; summary: string; href: string }[];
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

const categoryNames: Record<string, string> = {
  'Getting Started': 'Primeros pasos',
  'Customers & Sales': 'Clientes y ventas',
  'Jobs & Field Mobile': 'Trabajos y aplicación móvil',
  'Billing, Comms & Growth': 'Facturación, comunicación y crecimiento',
};
export function HelpLabel({ en, es }: { en: string; es: string }) {
  return useWebLocale().locale === 'es' ? es : en;
}
export function GuideCategory({ category }: { category: string }) {
  return <HelpLabel en={category} es={categoryNames[category] ?? category} />;
}
function GuideDirectory({ guides }: { guides: Hub['guides'] }) {
  const { locale } = useWebLocale();
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const terms = search.toLocaleLowerCase(locale).trim().split(/\s+/);
  const filtered = guides.filter((guide) => {
    const haystack = [guide.title, guide.summary, guide.topic, guide.category, categoryNames[guide.category]]
      .join(' ').toLocaleLowerCase(locale);
    return (!category || guide.category === category) && terms.every(term => haystack.includes(term));
  });
  return <section className="ab-card" aria-labelledby="guide-directory">
    <h2 id="guide-directory"><HelpLabel en="Help resources" es="Guías de ayuda" /></h2>
    <label><HelpLabel en="Search guides" es="Buscar guías" />
      <input type="search" value={search} onChange={e => setSearch(e.target.value)}
        placeholder={locale === 'es' ? 'Por tema o palabra clave' : 'By topic or keyword'} />
    </label>
    <div className="actions" role="group" aria-label={locale === 'es' ? 'Categorías de guías' : 'Guide categories'}>
      {['', ...new Set(guides.map(g => g.category))].map(name =>
        <button type="button" key={name} aria-pressed={name === category}
          className={name === category ? 'primary' : 'secondary'} onClick={() => setCategory(name)}>
          {name ? <GuideCategory category={name} /> : <HelpLabel en="All guides" es="Todas las guías" />}
        </button>)}
    </div>
    <p role="status">{filtered.length} {locale === 'es' ? 'guías' : 'guides'}</p>
    <ul>{filtered.map(g => <li key={g.topic}>
      <Link href={g.href}>{g.title}</Link> · <GuideCategory category={g.category} /> · {g.readMinutes} min
      <p>{g.summary}</p>
    </li>)}</ul>
    {!filtered.length && <button type="button" onClick={() => { setCategory(''); setSearch(''); }}>
      <HelpLabel en="Clear search and filters" es="Borrar búsqueda y filtros" /></button>}
  </section>;
}

export function SupportWorkspace() {
  const [hub, setHub] = useState<Hub | null>(null),
    [record, setRecord] = useState<Detail | null>(null),
    [error, fail] = useState(''),
    [busy, lock] = useState(false),
    [queue, q] = useState('standard'),
    [channel, ch] = useState(''),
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
          <GuideDirectory guides={hub.guides} />
          <div className="ab-card">
            <h2>Contact support</h2>
            <p>
              {hub.asyncTickets
                ? <HelpLabel en="Use the guides any time. Open a support ticket and check Your cases for a reply."
                    es="Consulta las guías cuando quieras. Abre un ticket y revisa Tus casos para ver la respuesta." />
                : <>{hub.live ? 'Live support is open' : 'Live support is closed'} · {hub.hours}</>}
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
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void act(async () => {
                  const r = await graph<{ openSupportCase: { id: string } }>(
                    'mutation($i:SupportCaseInput!){openSupportCase(input:$i)}',
                    { i: { queue, channel: channel || hub.channels[0], summary } },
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
                  {!hub.asyncTickets && hub.plan !== 'Core' && <option value="onboarding">Training and onboarding</option>}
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
                <select aria-label="Channel" value={channel || hub.channels[0]} onChange={(e) => ch(e.target.value)}>
                  {hub.channels.map((c) => (
                    <option key={c} value={c}>{c === 'self_service' ? <HelpLabel en="Support ticket" es="Ticket de soporte" /> : c}</option>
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
          {!hub?.asyncTickets && ['onboarding', 'api_specialist'].includes(record.queue) && record.specialist && (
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
