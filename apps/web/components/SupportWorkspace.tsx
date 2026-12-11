'use client';
import { useState } from 'react';
import Link from 'next/link';
import type { LocalizedSupportGuide, SupportGuideEntry } from '../../../packages/domains/src/support-guides';
import { graph, message } from '../lib/staff';
import { useStaffRead } from '../lib/use-staff-read';
import { Alert } from './ui';
import { useWebLocale, type WebLocale } from './WebLocale';
type Hub = {
  plan: string;
  live: boolean;
  hours: string | null;
  asyncTickets: boolean;
  channels: string[];
  phone: string | null;
  priorityPhone: string | null;
  email: string | null;
  guides: SupportGuideEntry[];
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
type GuideEdition = {
  guide: LocalizedSupportGuide;
  related: { href: string; title: string; readMinutes: number }[];
};

export function HelpGuideArticle({ editions, showClientVideo }: {
  editions: Record<WebLocale, GuideEdition>;
  showClientVideo: boolean;
}) {
  const { locale, t } = useWebLocale();
  const { guide, related } = editions[locale];
  return (
    <main>
      <nav aria-label={t('Breadcrumbs')}>
        <Link href="/support">{t('Back to Help & support')}</Link>
        <span aria-hidden="true"> / </span>
        <span aria-current="page">{guide.title}</span>
      </nav>
      <header className="pagehead">
        <p>{guide.category} · {guide.readMinutes} {t('min read')}</p>
        <h1>{guide.heading}</h1>
        <p>{guide.summary}</p>
      </header>
      <article className="panel">
        {showClientVideo && (
          <video controls preload="metadata" style={{ width: '100%', maxWidth: 800 }}
            aria-label={t('Finding a customer on desktop and mobile')}>
            <source src="/help/client-directory.mp4" type="video/mp4" />
            <track default kind="captions" srcLang="en" label={t('English')} src="/help/client-directory.vtt" />
          </video>
        )}
        <ol>{guide.steps.map(step => <li style={{ margin: '1rem 0' }} key={step}>{step}</li>)}</ol>
        <aside><h2>{t('Pro tip')}</h2><p>{guide.tip}</p></aside>
        <Link className="office-button dark" href={guide.href}>{t('Open')} {guide.page}</Link>
      </article>
      <nav aria-labelledby="related-guides" className="panel">
        <h2 id="related-guides">{t('Related guides')}</h2>
        <ul>{related.map(g => <li key={g.href}><Link href={g.href}>{g.title}</Link> · {g.readMinutes} min</li>)}</ul>
      </nav>
    </main>
  );
}

function searchText(value: string, locale: WebLocale) {
  return value.toLocaleLowerCase(locale).normalize('NFD').replace(/\p{M}/gu, '');
}
function GuideDirectory({ guides }: { guides: Hub['guides'] }) {
  const { locale, t } = useWebLocale();
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const terms = searchText(search, locale).trim().split(/\s+/);
  const filtered = guides.filter((guide) => {
    const haystack = searchText([guide.title, guide.summary, guide.topic, guide.category, guide.page].join(' '), locale);
    return (!category || guide.category === category) && terms.every(term => haystack.includes(term));
  });
  return <section className="ab-card" aria-labelledby="guide-directory">
    <h2 id="guide-directory">{t('Help resources')}</h2>
    <label>{t('Search guides')}
      <input type="search" value={search} onChange={e => setSearch(e.target.value)}
        placeholder={t('By topic or keyword')} />
    </label>
    <div className="actions" role="group" aria-label={t('Guide categories')}>
      {['', ...new Set(guides.map(g => g.category))].map(name =>
        <button type="button" key={name} aria-pressed={name === category}
          className={name === category ? 'primary' : 'secondary'} onClick={() => setCategory(name)}>
          {name || t('All guides')}
        </button>)}
    </div>
    <p role="status">{filtered.length} {filtered.length === 1 ? t('guide') : t('guides')}</p>
    <ul>{filtered.map(g => <li key={g.topic}>
      <Link href={g.href}>{g.title}</Link> · {g.category} · {g.readMinutes} min
      <p>{g.summary}</p>
    </li>)}</ul>
    {!filtered.length && <button type="button" onClick={() => { setCategory(''); setSearch(''); }}>
      {t('Clear search and filters')}</button>}
  </section>;
}

export function SupportWorkspace() {
  const { locale, t, systemValue } = useWebLocale();
  const [revision, refreshHub] = useState(0),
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
  const availability = useStaffRead<Hub>(
    'query($locale:String!){result:supportAvailability(locale:$locale)}', { locale }, revision, true, locale,
  );
  const hub = availability?.data;
  const caseStatus = (status: string) => locale === 'en' ? status : t('Case ' + status);
  const load = async (id: string) =>
    setRecord(
      (await graph<{ supportCase: Detail }>('query($id:ID!){supportCase(id:$id)}', { id })).supportCase,
    );
  const act = async (fn: () => Promise<void>, refresh = true) => {
    lock(true);
    fail('');
    try {
      await fn();
      refreshHub(value => value + 1);
      if (refresh && record) await load(record.id);
    } catch (e) {
      fail(message(e));
    } finally {
      lock(false);
    }
  };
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
      <h1>{t('Help & support')}</h1>
      <Alert>{t(error || availability?.error || '')}</Alert>
      {!availability && <p role="status">{t('Loading help resources…')}</p>}
      {hub && (
        <>
          <GuideDirectory key={locale} guides={hub.guides} />
          <div className="ab-card">
            <h2>{t('Contact support')}</h2>
            <p>
              {hub.asyncTickets
                ? t('Use the guides any time. Open a support ticket and check Your cases for a reply.')
                : <>{hub.live ? t('Live support is open') : t('Live support is closed')} · {hub.hours && t(hub.hours)}</>}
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
                {t('Priority line')} <a href={'tel:' + hub.priorityPhone}>{hub.priorityPhone}</a>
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
                {t('Case type')}
                <select aria-label={t('Case type')} value={queue} onChange={(e) => q(e.target.value)}>
                  <option value="standard">{t('General support')}</option>
                  {!hub.asyncTickets && hub.plan !== 'Core' && <option value="onboarding">{t('Training and onboarding')}</option>}
                  {hub.plan === 'Plus' && (
                    <>
                      <option value="priority">{t('Priority support')}</option>
                      <option value="migration">{t('Assisted data import')}</option>
                      <option value="api_specialist">{t('API specialist tour')}</option>
                    </>
                  )}
                </select>
              </label>
              <label>
                {t('Channel')}
                <select aria-label={t('Channel')} value={channel || hub.channels[0]} onChange={(e) => ch(e.target.value)}>
                  {hub.channels.map((c) => (
                    <option key={c} value={c}>{c === 'self_service' ? t('Support ticket') : systemValue(c)}</option>
                  ))}
                </select>
              </label>
              <label>
                {t('Case summary')}
                <textarea required value={summary} onChange={(e) => setSummary(e.target.value)} />
              </label>
              <button className="primary" disabled={busy}>
                {t('Open case')}
              </button>
            </form>
          </div>
          <div className="ab-card">
            <h2>{t('Your cases')}</h2>
            {hub.cases.map((c) => (
              <button key={c.id} disabled={busy} onClick={() => void act(() => load(c.id), false)}>
                {c.summary} · {caseStatus(c.status)}
              </button>
            ))}
          </div>
        </>
      )}
      {record && (
        <div className="ab-card">
          <h2>{record.summary}</h2>
          <p>
            {caseStatus(record.status)} · {record.specialist ?? t('In support queue')}
          </p>
          <button disabled={busy} onClick={() => void act(async () => {})}>
            {t('Refresh case')}
          </button>
          {record.messages.map((m) => (
            <p key={m.at}>
              {systemValue(m.author)} · {m.body}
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
                {t('Message')}
                <textarea required value={body} onChange={(e) => setBody(e.target.value)} />
              </label>
              <button disabled={busy}>{t('Send message')}</button>
            </form>
          )}
          {hub?.canGrant && record.specialist && record.status !== 'closed' && (
            <fieldset>
              <legend>{t('Temporary read-only access')}</legend>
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
                    {systemValue(s.slice(8))}
                  </span>
                </label>
              ))}
              <label>
                {t('Minutes')}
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
                {t('Approve specialist access')}
              </button>{' '}
              <button
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    await graph('mutation($c:ID!){revokeSupportAccess(caseId:$c)}', { c: record.id });
                  })
                }
              >
                {t('Revoke access')}
              </button>
            </fieldset>
          )}
          {record.access.map((a) => (
            <p key={a.id}>
              {a.revokedAt ? t('Revoked') : new Date(a.expiresAt) < new Date() ? t('Expired') : t('Approved')} ·{' '}
              {a.actions.join(', ')} · {t('expires')} {new Date(a.expiresAt).toLocaleTimeString(locale)}
            </p>
          ))}
          {record.audit.map((a, i) => (
            <p key={i}>
              {systemValue(a.outcome)} · {a.action} · {new Date(a.at).toLocaleString(locale)}
            </p>
          ))}
          {hub && !hub.asyncTickets && ['onboarding', 'api_specialist'].includes(record.queue) && record.specialist && (
            <fieldset>
              <legend>{t('Schedule a session')}</legend>
              <label>
                {t('Start time')}
                <input type="datetime-local" value={date} onChange={(e) => setDate(e.target.value)} />
              </label>
              <label>
                {t('Duration in minutes')}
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
                {t('Book session')}
              </button>
            </fieldset>
          )}
          {record.training.map((a) => (
            <p key={a.id}>
              {new Date(a.startsAt).toLocaleString(locale)} · {a.minutes} {t('minutes')} · {systemValue(a.status)}{' '}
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
                  {t('Link sandbox')}
                </button>
              )}
            </p>
          ))}
          {record.queue === 'migration' && (
            <fieldset>
              <legend>{t('Assisted import')}</legend>
              <label>
                {t('Source format')}
                <select aria-label={t('Source format')} value={format} onChange={(e) => setFormat(e.target.value)}>
                  {['csv', 'tsv', 'psv', 'vcard'].map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
              </label>
              <label>
                {t('Source file')}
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
                {t('Stage source')}
              </button>
              {record.files.map((f) => (
                <p key={f.id}>
                  {f.staged} {t('valid')} · {f.rejected} {t('rejected')} ·{' '}
                  {f.error ?? (f.completedAt ? t('Imported') : t('Ready for approval'))}{' '}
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
                      {t('Approve import')}
                    </button>
                  )}
                </p>
              ))}
            </fieldset>
          )}
          {hub?.canExport && (
            <button disabled={busy} onClick={() => void act(transfer)}>
              {t('Download customer export')}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
