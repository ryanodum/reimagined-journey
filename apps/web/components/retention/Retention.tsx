'use client';
import './retention.css';
import {CampaignTools} from './CampaignTools';
import { useState, useEffect, type FormEvent } from 'react';
import { useWebLocale } from '../WebLocale';
import { useWorkspace } from '../WorkspaceContext';
import { useOffice } from '../workspace/OfficeContext';
import { graph, message, Alert, Feedback, Picker, type Choice } from '../field-records/shared';
type Stats = {
  id: string;
  name: string;
  state: string;
  revision: number;
  recipients: number;
  delivered: number;
  opens: number;
  clicks: number;
  failures: number;
  unsubscribes: number;
};
type Credit = {
  id: string;
  currency: string;
  referrer: string;
  referrerId: string;
  rewardMinor: string | null;
  basisPoints: number | null;
  redemptionId: string | null;
  invoiceId: string | null;
  appliedMinor: string | null;
};
type Attr = {
  jobId: string;
  title: string;
  campaignId: string;
  revenueMinor: string;
  currency: string;
  bookedAt: string;
  freezeAt: string;
};
type Dash = {
  draftScope: string;
  campaigns: Stats[];
  credits: Credit[];
  listings: { id: string; name: string; state: string }[];
  attributions: Attr[];
  referredClients: number;
  referredJobs: number;
  earnedCredits: number;
  referralRevenueMinor: string;
  currency: string;
};
type Result = { id: string; revision?: number; count?: number };
const money = (n: string, ccy: string) =>
  new Intl.NumberFormat(undefined, { style: 'currency', currency: ccy }).format(Number(n) / 100);
const fields =
  'draftScope campaigns{id name state revision recipients delivered opens clicks failures unsubscribes} listings{id name state} credits{id currency referrer referrerId rewardMinor basisPoints redemptionId invoiceId appliedMinor} attributions{jobId title campaignId revenueMinor currency bookedAt freezeAt} referredClients referredJobs earnedCredits referralRevenueMinor currency';
async function mutate(name: string, type: string, input: object) {
  const r = await graph<Record<string, Result>>(
    'mutation($i:' + type + '!){' + name + '(input:$i){id revision count}}',
    { i: { ...input, commandId: crypto.randomUUID() } }
  );
  return r[name];
}
type Actions = { run: (work: () => Promise<unknown>, msg: string) => Promise<void>; busy: boolean };
export function Retention() {
  const { locale } = useWebLocale();
  const { legacyModules } = useWorkspace();
  const [tab, setTab] = useState(legacyModules ? 'Campaigns' : 'Reviews'),
    [data, setData] = useState<Dash | null>(null),
    [suite, setSuite] = useState<boolean | null>(null),
    [error, setError] = useState(''),
    [info, setInfo] = useState(''),
    [busy, setBusy] = useState(false),
    [v, reload] = useState(0);
  useEffect(() => {
    let live = true;
    if (!legacyModules) { setSuite(false); setTab('Reviews'); setData(null); return; }
    graph<{ retentionAvailable: boolean }>('{retentionAvailable}')
      .then(async ({ retentionAvailable }) => {
        if (!live) return;
        setSuite(retentionAvailable);
        if (!retentionAvailable) { setTab('Reviews'); setData(null); return; }
        const r = await graph<{ retentionDashboard: Dash }>('query{retentionDashboard{' + fields + '}}');
        if (live) setData(r.retentionDashboard);
      })
      .catch((e) => live && setError(message(e)));
    return () => {
      live = false;
    };
  }, [v, legacyModules]);
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('tab') === 'reviews') setTab('Reviews');
  }, []);
  async function run(fn: () => Promise<unknown>, msg: string) {
    setBusy(true);
    setError('');
    setInfo('');
    try {
      await fn();
      reload((n) => n + 1);
      setInfo(msg);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="retention">
      <header className="pagehead">
        <h1>{legacyModules ? 'Retention marketing' : locale === 'es' ? 'Reseñas de Google' : 'Google Reviews'}</h1>
        {legacyModules && <a href="/marketing">Marketing workspace</a>}
      </header>
      {legacyModules && <nav aria-label="Retention sections" className="actions">
        {(suite === false ? ['Reviews'] : ['Campaigns', 'Reviews', 'Referrals', 'Attribution']).map((k) => (
          <button
            key={k}
            aria-pressed={tab === k}
            className={tab === k ? 'primary' : 'secondary'}
            onClick={() => {
              setTab(k);
              setInfo('');
              setError('');
            }}
          >
            {k === 'Reviews' && locale === 'es' ? 'Reseñas' : k}
          </button>
        ))}
      </nav>}
      <Alert>{error}</Alert>
      <Feedback>{info}</Feedback>
      {data && (
        <div hidden={tab !== 'Campaigns'}>
          <Campaigns key={data.draftScope} {...{ run, busy }} rows={data.campaigns} scope={data.draftScope} />
        </div>
      )}
      {tab === 'Reviews' ? (
        <Reviews {...{ run, busy }} listings={data?.listings ?? []} revision={v} suite={suite === true} />
      ) : data ? (
        tab === 'Campaigns' ? null : tab === 'Referrals' ? (
          <Rewards {...{ run, busy }} data={data} />
        ) : (
          <section>
            <h2>Campaign attribution</h2>
            <table>
              <thead>
                <tr>
                  <th>Booked work</th>
                  <th>Last received campaign</th>
                  <th>Booked</th>
                  <th>Revenue</th>
                  <th>Update window closes</th>
                </tr>
              </thead>
              <tbody>
                {data.attributions.map((r) => (
                  <tr key={r.jobId}>
                    <td>{r.title}</td>
                    <td>{data.campaigns.find((c) => c.id === r.campaignId)?.name}</td>
                    <td>{new Date(r.bookedAt).toLocaleDateString()}</td>
                    <td>{money(r.revenueMinor, r.currency)}</td>
                    <td>{new Date(r.freezeAt).toLocaleDateString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!data.attributions.length && <p>No campaign-attributed bookings.</p>}
          </section>
        )
      ) : (
        !error && <p role="status">Loading marketing workspace…</p>
      )}
    </main>
  );
}
type Rule = { field: string; op: string; value: string };
type CampaignStep = {
  channel: 'email' | 'sms' | 'postcard';
  delayDays: number;
  subject?: string;
  body: string;
  postcardTemplate?: { frontHeadline: string; backMessage: string };
};
type Draft = {
  channel?: CampaignStep['channel'];
  steps?: CampaignStep[];
  id?: string;
  name: string;
  subject: string;
  body: string;
  revision: number;
  state: string;
  filters: Rule[];
  includeIds: string[];
  excludeIds: string[];
};
const initial = (): Draft => ({
  name: '',
  subject: '',
  body: '',
  revision: 0,
  state: 'draft',
  filters: [],
  includeIds: [],
  excludeIds: []
});
const names: Record<string, string> = {
  tag: 'Tag',
  city: 'City',
  client_status: 'Client or lead status',
  service: 'Service',
  work_history: 'Work completed',
  job_type: 'Job type',
  upcoming_visit: 'Upcoming visit'
};
function Campaigns({ run, busy, rows, scope }: Actions & { rows: Stats[]; scope: string }) {
  const prefix = 'fieldwork.campaign.' + scope + '/';
  function localDraft(key: string): Draft | null {
    try {
      const raw = sessionStorage.getItem(prefix + key);
      if (!raw) return null;
      const value: Draft = JSON.parse(raw);
      if (
        (value.id ?? 'new') !== key ||
        value.state !== 'draft' ||
        !Array.isArray(value.filters) ||
        !Array.isArray(value.includeIds) ||
        !Array.isArray(value.excludeIds)
      )
        return null;
      if (value.id && !rows.some((row) => row.id === value.id && row.state === 'draft')) return null;
      return value;
    } catch {
      return null;
    }
  }
  function remember(value: Draft) {
    try {
      const key = value.id ?? 'new';
      sessionStorage.setItem(prefix + key, JSON.stringify(value));
      sessionStorage.setItem(prefix + 'current', key);
    } catch {
      /* The mounted editor still preserves changes between sections. */
    }
  }
  function forget(key: string) {
    try {
      sessionStorage.removeItem(prefix + key);
      if (sessionStorage.getItem(prefix + 'current') === key) sessionStorage.removeItem(prefix + 'current');
    } catch {}
  }
  const [draft, setDraft] = useState<Draft>(() => {
      try {
        return localDraft(sessionStorage.getItem(prefix + 'current') ?? 'new') ?? initial();
      } catch {
        return initial();
      }
    }),
    [audience, setAudience] = useState<{ name: string; email: string }[] | null>(null),
    [schedule, setSchedule] = useState(''),
    [exception, setException] = useState<Choice | null>(null);
  const change = (values: Partial<Draft>) => {
    const next = { ...draft, ...values };
    remember(next);
    setDraft(next);
    setAudience(null);
  };
  const save = async () => {
    const { id, revision, state, steps, ...values } = draft;
    const fullSteps = steps?.length
      ? [
          {
            ...steps[0],
            channel: draft.channel ?? 'email',
            delayDays: steps[0].delayDays,
            subject: draft.subject,
            body: draft.body
          },
          ...steps.slice(1)
        ]
      : [];

    const r = await mutate('saveRetentionCampaign', 'RetentionCampaignInput', {
      id,
      expectedRevision: revision,
      steps: fullSteps,
      ...values
    });
    forget(id ?? 'new');
    setDraft((d) => ({ ...d, id: r.id, revision: r.revision! }));
    return r;
  };
  async function edit(id: string) {
    const r = await graph<{ retentionCampaign: Draft }>(
      'query($id:ID!){retentionCampaign(id:$id){id name subject body channel steps revision state filters{field op value} includeIds excludeIds}}',
      { id }
    );
    const cached = r.retentionCampaign.state === 'draft' ? localDraft(id) : null;
    if (cached) remember(cached);
    setDraft(cached ?? r.retentionCampaign);
    setAudience(null);
  }
  const locked = draft.state !== 'draft';
  return (
    <section>
      <h2>Campaigns</h2>
      <CampaignTools id={draft.id} revision={draft.revision} state={draft.state} {...{ run, busy, edit }} />
      {!locked && (
        <fieldset disabled={busy}>
          <legend>Drip sequence</legend>
          {(draft.steps ?? []).slice(1).map((step, idx) => {
            const changeStep = (values: Partial<CampaignStep>) =>
              change({ steps: draft.steps!.map((s, n) => (n === idx + 1 ? { ...s, ...values } : s)) });
            return (
              <fieldset key={idx}>
                <legend>Step {idx + 2}</legend>
                <label>
                  Channel
                  <select
                    value={step.channel}
                    onChange={(e) => changeStep({ channel: e.target.value as CampaignStep['channel'] })}
                  >
                    {['email', 'sms', 'postcard'].map((v) => (
                      <option key={v}>{v}</option>
                    ))}
                  </select>
                </label>
                <label>
                  Delay in days
                  <input
                    type="number"
                    min="0"
                    value={step.delayDays}
                    onChange={(e) => changeStep({ delayDays: Number(e.target.value) })}
                  />
                </label>
                <label>
                  Subject or headline
                  <input
                    value={step.subject ?? ''}
                    onChange={(e) => changeStep({ subject: e.target.value })}
                  />
                </label>
                <label>
                  Message
                  <textarea value={step.body} onChange={(e) => changeStep({ body: e.target.value })} />
                </label>
                <button
                  type="button"
                  onClick={() => change({ steps: draft.steps!.filter((_, n) => n !== idx + 1) })}
                >
                  Remove step
                </button>
              </fieldset>
            );
          })}
          <button
            type="button"
            onClick={() =>
              change({
                steps: [
                  ...(draft.steps?.length
                    ? draft.steps
                    : [{ channel: draft.channel ?? 'email', delayDays: 0, body: draft.body }]),
                  { channel: 'sms', delayDays: 1, body: '' },
                ],
              })
            }
          >
            Add follow-up step
          </button>
        </fieldset>
      )}
      {rows.length > 0 && (
        <div
          className="retention-metrics"
          role="region"
          aria-label="Campaign performance metrics"
          tabIndex={0}
        >
          <table>
            <thead>
              <tr>
                {[
                  'Campaign',
                  'Status',
                  'Audience',
                  'Delivered',
                  'Opens',
                  'Clicks',
                  'Failures',
                  'Unsubscribes',
                ].map((h) => (
                  <th key={h}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td>
                    <button onClick={() => run(() => edit(r.id), 'Campaign loaded.')}>{r.name}</button>
                  </td>
                  <td>{r.state}</td>
                  {[r.recipients, r.delivered, r.opens, r.clicks, r.failures, r.unsubscribes].map((n, i) => (
                    <td key={i}>{n}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="pagehead">
        <h2>{draft.id ? draft.name : 'New email campaign'}</h2>
        <button
          onClick={() => {
            const pending = localDraft('new');
            if (
              pending &&
              !draft.id &&
              !window.confirm('Discard this unfinished campaign and start a new draft?')
            )
              return;
            if (!draft.id) forget('new');
            const next = draft.id && pending ? pending : initial();
            remember(next);
            setDraft(next);
            setAudience(null);
          }}
        >
          New draft
        </button>
      </div>
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          void run(save, 'Campaign saved.');
        }}
      >
        <fieldset disabled={busy || locked}>
          <label>
            Campaign name
            <input required value={draft.name} onChange={(e) => change({ name: e.target.value })} />
          </label>
          <label>
            Campaign channel
            <select
              value={draft.channel ?? 'email'}
              onChange={(e) => change({ channel: e.target.value as CampaignStep['channel'] })}
            >
              {['email', 'sms', 'postcard'].map((v) => (
                <option value={v} key={v}>
                  {v === 'sms' ? 'SMS' : v}
                </option>
              ))}
            </select>
          </label>
          <label>
            Subject or postcard headline
            <input required value={draft.subject} onChange={(e) => change({ subject: e.target.value })} />
          </label>
          <label>
            Email message
            <textarea
              required
              rows={4}
              value={draft.body}
              onChange={(e) => change({ body: e.target.value })}
            />
          </label>
          {draft.channel === 'postcard' && (
            <section aria-label="Postcard preview">
              <h3>Postcard preview</h3>
              <article
                style={{
                  aspectRatio: '6 / 4',
                  maxWidth: 420,
                  background: '#e8efe7',
                  padding: '2rem',
                  display: 'grid',
                  alignItems: 'center',
                }}
              >
                <h2>{draft.subject}</h2>
              </article>
              <article
                style={{
                  aspectRatio: '6 / 4',
                  maxWidth: 420,
                  background: '#fffaf0',
                  border: '1px solid #ccc',
                  padding: '2rem',
                  whiteSpace: 'pre-wrap',
                }}
              >
                {draft.body}
              </article>
              <p>
                Estimated printing and postage at $1.00 per card
                {audience
                  ? ' · $' + audience.length.toFixed(2) + ' for ' + audience.length + ' recipients'
                  : ''}
                . Final price depends on the mailing provider.
              </p>
            </section>
          )}
          <h3>Audience filters</h3>
          <p>Recipients must match every filter and have an opted-in primary email.</p>
          {draft.filters.map((f, index) => (
            <div key={index} className="actions">
              <label>
                Field
                <select
                  aria-label={'Filter field ' + (index + 1)}
                  value={f.field}
                  onChange={(e) =>
                    change({
                      filters: draft.filters.map((v, n) =>
                        n === index
                          ? {
                              field: e.target.value,
                              op: ['upcoming_visit', 'work_history'].includes(e.target.value)
                                ? 'after'
                                : 'is',
                              value: '',
                            }
                          : v,
                      ),
                    })
                  }
                >
                  {Object.entries(names).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Condition
                <select
                  aria-label={'Filter condition ' + (index + 1)}
                  value={f.op}
                  onChange={(e) =>
                    change({
                      filters: draft.filters.map((v, n) => (n === index ? { ...v, op: e.target.value } : v)),
                    })
                  }
                >
                  {(['upcoming_visit', 'work_history'].includes(f.field)
                    ? ['before', 'after']
                    : ['is', 'is_not', 'contains']
                  ).map((k) => (
                    <option key={k} value={k}>
                      {k.replace('_', ' ')}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Value
                <input
                  aria-label={'Filter value ' + (index + 1)}
                  required
                  type={['before', 'after'].includes(f.op) ? 'date' : 'text'}
                  value={f.value}
                  onChange={(e) =>
                    change({
                      filters: draft.filters.map((v, n) =>
                        n === index ? { ...v, value: e.target.value } : v,
                      ),
                    })
                  }
                />
              </label>
              <button
                type="button"
                onClick={() => change({ filters: draft.filters.filter((_, n) => n !== index) })}
              >
                Remove filter
              </button>
            </div>
          ))}
          <button
            type="button"
            onClick={() => change({ filters: [...draft.filters, { field: 'tag', op: 'is', value: '' }] })}
          >
            Add filter
          </button>
          <details>
            <summary>Include or exclude clients</summary>
            <Picker kinds={['client']} onSelect={setException} />
            <div className="actions">
              {(['includeIds', 'excludeIds'] as const).map((key) => (
                <button
                  type="button"
                  key={key}
                  disabled={!exception}
                  onClick={() => {
                    if (exception) {
                      const other = key === 'includeIds' ? 'excludeIds' : 'includeIds';
                      change({
                        [key]: [...new Set([...draft[key], exception.id])],
                        [other]: draft[other].filter((k) => k !== exception.id),
                      });
                    }
                  }}
                >
                  {key === 'includeIds' ? 'Include client' : 'Exclude client'}
                </button>
              ))}
            </div>
            <p>
              {draft.includeIds.length} included · {draft.excludeIds.length} excluded
            </p>
            <button type="button" onClick={() => change({ includeIds: [], excludeIds: [] })}>
              Clear exceptions
            </button>
          </details>
          <button>Save draft</button>
        </fieldset>
      </form>
      {draft.id && !locked && (
        <section>
          <button
            disabled={busy}
            onClick={() =>
              run(async () => {
                const saved = await save();
                const list = await graph<{ retentionAudience: { name: string; email: string }[] }>(
                  'query($id:ID!){retentionAudience(campaignId:$id){name email}}',
                  { id: saved.id },
                );
                setAudience(list.retentionAudience);
              }, 'Audience preview loaded.')
            }
          >
            Preview recipients
          </button>
          {audience && (
            <ul>
              {audience.map((r) => (
                <li key={r.email}>
                  {r.name} · {r.email}
                </li>
              ))}
            </ul>
          )}
          <label>
            Send at
            <input type="datetime-local" value={schedule} onChange={(e) => setSchedule(e.target.value)} />
          </label>
          <div className="actions">
            <button
              disabled={busy || !schedule}
              onClick={() =>
                run(async () => {
                  const saved = await save();
                  await mutate('decideRetentionCampaign', 'RetentionDecisionInput', {
                    campaignId: saved.id,
                    expectedRevision: saved.revision,
                    approve: true,
                    scheduledAt: new Date(schedule).toISOString(),
                  });
                  await edit(saved.id);
                }, 'Campaign approved and scheduled.')
              }
            >
              Approve and schedule
            </button>
            <button
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await mutate('decideRetentionCampaign', 'RetentionDecisionInput', {
                    campaignId: draft.id,
                    expectedRevision: draft.revision,
                    approve: false,
                  });
                  await edit(draft.id!);
                }, 'Campaign declined.')
              }
            >
              Decline
            </button>
          </div>
        </section>
      )}
      <ContactSetup {...{ run, busy }} />
    </section>
  );
}
function ContactSetup({ run, busy }: Actions) {
  const [client, setClient] = useState<Choice | null>(null),
    [rows, setRows] = useState<{ id: string; displayName: string }[]>([]),
    [contact, setContact] = useState(''),
    [evidence, setEvidence] = useState(''),
    [opted, setOpted] = useState(false);
  useEffect(() => {
    let live = true;
    setContact('');
    setRows([]);
    if (client)
      graph<{ clientDetail: { contacts: typeof rows } }>(
        'query($id:ID!){clientDetail(clientId:$id){contacts{id displayName}}}',
        { id: client.id }
      ).then((r) => live && setRows(r.clientDetail.contacts));
    return () => {
      live = false;
    };
  }, [client]);
  return (
    <details>
      <summary>Primary marketing contact and consent</summary>
      <Picker kinds={['client']} onSelect={setClient} />
      <label>
        Contact
        <select aria-label="Marketing contact" value={contact} onChange={(e) => setContact(e.target.value)}>
          <option value="">Choose a contact</option>
          {rows.map((r) => (
            <option key={r.id} value={r.id}>
              {r.displayName}
            </option>
          ))}
        </select>
      </label>
      <label>
        <input type="checkbox" checked={opted} onChange={(e) => setOpted(e.target.checked)} /> Client opted in
        to marketing emails
      </label>
      <label>
        Consent source
        <input value={evidence} onChange={(e) => setEvidence(e.target.value)} />
      </label>
      <button
        disabled={!client || !contact || !evidence || busy}
        onClick={() =>
          run(
            () =>
              mutate('saveMarketingContact', 'MarketingContactInput', {
                clientId: client!.id,
                contactId: contact,
                optedIn: opted,
                consentSource: evidence
              }),
            'Contact preferences saved.'
          )
        }
      >
        Save preference
      </button>
    </details>
  );
}
type DirectListing = { id: string; name: string; reviewUrl: string; postJobEmailEnabled: boolean };
type ReviewAccess = { directReviewListing: DirectListing | null; reviewAutomationAvailable: boolean };
function DirectReviewForm({ run, busy, access, select }: Actions & { access: ReviewAccess; select: (id: string) => void }) {
  const { locale } = useWebLocale();
  const es = locale === 'es';
  const { card } = useOffice();
  const { directReviewListing: saved, reviewAutomationAvailable: canAutomate } = access;
  const [name, setName] = useState(saved?.name ?? card?.businessName ?? '');
  const [url, setUrl] = useState(saved?.reviewUrl ?? '');
  const clean = saved && url === saved.reviewUrl && name.trim() === saved.name;
  return <section className="panel">
    <h2>{es ? 'Pega tu enlace de reseñas de Google' : 'Paste your Google Review link'}</h2>
    <p>{es ? 'Abre tu Perfil de Empresa en Google o Maps. Selecciona «Solicitar reseñas» y copia el enlace.'
      : 'Open your Business Profile in Google Search or Maps. Choose “Ask for reviews” or “Get more reviews” and copy the link.'}</p>
    <form onSubmit={e => {
      e.preventDefault();
      void run(async () => {
        const result = await mutate('saveDirectReviewUrl', 'DirectReviewUrlInput', { businessName: name, reviewUrl: url });
        select(result.id);
      }, es ? 'Enlace de reseñas guardado.' : 'Google Review link saved.');
    }}>
      <label>{es ? 'Nombre del negocio' : 'Business name'}
        <input required maxLength={200} value={name} onChange={e => setName(e.target.value)} /></label>
      <label>{es ? 'Enlace de reseñas de Google' : 'Google Review link'}
        <input type="url" required maxLength={500} value={url} placeholder="https://g.page/r/…"
          onChange={e => setUrl(e.target.value)} /></label>
      <button className="primary" disabled={busy || !!clean}>
        {es ? 'Guardar enlace' : 'Save review link'}
      </button>
    </form>
    {saved && canAutomate && <>
      <p>{es ? 'Al cerrar un trabajo, enviaremos un correo al cliente. El plazo entre solicitudes es de seis meses.'
        : 'When you close a job, we’ll email the customer. Each customer can receive one initial request every six months.'}</p>
      <button className="primary" disabled={busy || !clean || saved.postJobEmailEnabled} onClick={() => void run(() =>
        mutate('saveReviewRule', 'RetentionReviewInput', {
          event: 'job.closed', profileId: saved.id, channel: 'email', enabled: true, delayMinutes: 0, followupDays: [],
          message: es ? '¿Cómo fue el servicio? Comparte tu experiencia en Google.' : 'How was your service? Please share your experience on Google.',
          followupMessage: es ? 'Agradecemos tu reseña.' : 'We welcome your review.',
        }), es ? 'Solicitud automática activada.' : 'Post-job review emails enabled.')}>
        {saved.postJobEmailEnabled ? (es ? 'Correos automáticos activados' : 'Post-job review emails enabled')
          : (es ? 'Activar correos al cerrar trabajos' : 'Enable post-job review emails')}
      </button>
    </>}
    {saved && canAutomate === false && <p>{es ? 'Tu enlace está listo para compartir. La automatización requiere acceso a solicitudes de reseñas.'
      : 'Your link is ready to share. Automated emails require access to review requests.'}</p>}
  </section>;
}
function Reviews({ run, busy, listings, revision, suite }: Actions & {
  listings: Dash['listings']; revision: number; suite: boolean;
}) {
  const { role } = useWorkspace();
  const { locale } = useWebLocale();
  const tr = (en: string, es: string) => locale === 'es' ? es : en;
  const [access, setAccess] = useState<ReviewAccess | null>(null);
  const [loadError, setLoadError] = useState('');
  useEffect(() => {
    if (!['owner', 'admin'].includes(role)) return;
    let current = true;
    graph<ReviewAccess>('{directReviewListing{id name reviewUrl postJobEmailEnabled} reviewAutomationAvailable}')
      .then(r => { if (current) { setAccess(r); setLoadError(''); } })
      .catch(e => { if (current) setLoadError(message(e)); });
    return () => { current = false; };
  }, [revision, role]);
  const direct = access?.directReviewListing;
  const choices = suite ? listings : direct ? [direct] : [];
  const [location, setLocation] = useState(''),
    [profile, setProfile] = useState(''),
    [event, setEvent] = useState('job.closed'),
    [channel, setChannel] = useState('email'),
    [delay, setDelay] = useState('0'),
    [follow, setFollow] = useState('2, 5'),
    [requestMessage, setMessage] = useState(tr('How was your service? Please leave a review.', '¿Cómo fue el servicio? Comparte tu reseña.')),
    [reminder, setReminder] = useState(tr('We welcome your review.', 'Agradecemos tu reseña.')),
    [enabled, setEnabled] = useState(true);
  return (
    <section className="form">
      <Alert>{loadError}</Alert>
      {!access && !loadError && ['owner', 'admin'].includes(role) &&
        <p role="status">{tr('Loading review settings…', 'Cargando configuración de reseñas…')}</p>}
      {!suite && !['owner', 'admin'].includes(role) &&
        <p>{tr('An owner or admin can configure Google Reviews.', 'Un propietario o administrador puede configurar las reseñas de Google.')}</p>}
      {access && <DirectReviewForm key={JSON.stringify([direct?.id, direct?.name, direct?.reviewUrl])}
        {...{run, busy, access}} select={setProfile} />}
      {suite && <>
      <h2>{locale === 'es' ? 'Solicitudes de reseñas' : 'Review requests'}</h2>
      <label>
        {tr('Google Business location ID', 'ID de la ubicación de Google')}
        <input value={location} onChange={(e) => setLocation(e.target.value)} />
      </label>
      <button
        disabled={busy || !location}
        onClick={() =>
          run(async () => {
            const r = await mutate('connectReviewListing', 'GoogleListingInput', { locationId: location });
            setProfile(r.id);
          }, tr('Verified listing connected.', 'Perfil verificado conectado.'))
        }
      >
        {tr('Connect listing', 'Conectar perfil')}
      </button>
      </>}
      {(suite || (access?.reviewAutomationAvailable && direct)) && <details open={suite || undefined}>
      <summary>{tr('Customize review requests', 'Personalizar las solicitudes de reseñas')}</summary>
      <label>
        {tr('Verified Google listing', 'Perfil de Google verificado')}
        <select
          aria-label={tr('Verified Google listing', 'Perfil de Google verificado')}
          value={profile || direct?.id || ''}
          onChange={(e) => setProfile(e.target.value)}
        >
          <option value="">{tr('Choose a listing', 'Selecciona un perfil')}</option>
          {choices.map((l) => (
            <option key={l.id} value={l.id}>
              {l.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        {tr('Request a review after', 'Solicitar una reseña después de')}
        <select aria-label={tr('Review trigger', 'Evento para solicitar la reseña')} value={event} onChange={(e) => setEvent(e.target.value)}>
          {[
            ['job.closed', tr('Job closed', 'Trabajo cerrado')],
            ['visit.completed', tr('Visit completed', 'Visita completada')],
            ['invoice.paid', tr('Invoice paid', 'Factura pagada')]
          ].map(([key, name]) => (
            <option value={key} key={key}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <label>
        {tr('Channel', 'Canal')}
        <select value={channel} onChange={(e) => setChannel(e.target.value)}>
          <option value="email">{tr('Email', 'Correo electrónico')}</option>
          <option value="sms">{tr('Text message', 'Mensaje de texto')}</option>
        </select>
      </label>
      <label>
        {tr('Initial delay in minutes', 'Espera inicial en minutos')}
        <input type="number" min={0} value={delay} onChange={(e) => setDelay(e.target.value)} />
      </label>
      <label>
        {tr('Initial message', 'Mensaje inicial')}
        <textarea value={requestMessage} onChange={(e) => setMessage(e.target.value)} />
      </label>
      <label>
        {tr('Follow-up days after the request', 'Días de seguimiento tras la solicitud')}
        <input value={follow} onChange={(e) => setFollow(e.target.value)} placeholder="2, 5" />
      </label>
      <label>
        {tr('Follow-up message', 'Mensaje de seguimiento')}
        <textarea value={reminder} onChange={(e) => setReminder(e.target.value)} />
      </label>
      <label>
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        {tr('Enable reminders for this trigger', 'Activar recordatorios para este evento')}
      </label>
      <button
        disabled={busy || !(profile || direct?.id)}
        onClick={() =>
          run(
            () =>
              mutate('saveReviewRule', 'RetentionReviewInput', {
                event,
                profileId: profile || direct?.id,
                channel,
                delayMinutes: Number(delay),
                followupDays: follow.trim() ? follow.split(',').map((n) => Number(n.trim())) : [],
                message: requestMessage,
                followupMessage: reminder,
                enabled
              }),
            tr('Review request rule saved.', 'Regla de reseñas guardada.')
          )
        }
      >
        {tr('Save review rule', 'Guardar regla de reseñas')}
      </button>
      </details>}
    </section>
  );
}
function Rewards({ run, busy, data }: Actions & { data: Dash }) {
  const [mode, setMode] = useState('fixed'),
    [amount, setAmount] = useState('20.00'),
    [auto, setAuto] = useState(true),
    [enabled, setEnabled] = useState(true),
    [lead, setLead] = useState<Choice | null>(null),
    [referrer, setReferrer] = useState<Choice | null>(null),
    [invoice, setInvoice] = useState<Choice | null>(null),
    [credit, setCredit] = useState('');
  return (
    <section className="form">
      <h2>Referral rewards</h2>
      <p>
        {data.referredClients} referred clients · {data.referredJobs} jobs · {data.earnedCredits} earned
        credits · {money(data.referralRevenueMinor, data.currency)} referred revenue
      </p>
      <label>
        Reward type
        <select value={mode} onChange={(e) => setMode(e.target.value)}>
          <option value="fixed">Fixed amount</option>
          <option value="percentage">Percentage</option>
        </select>
      </label>
      <label>
        {mode === 'fixed' ? 'Reward amount (' + data.currency + ')' : 'Percentage'}
        <input
          type="number"
          min=".01"
          step=".01"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
      </label>
      <label>
        <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> Apply the oldest
        available credit when issuing an eligible invoice
      </label>
      <label>
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Enable
        referral rewards
      </label>
      <button
        disabled={busy}
        onClick={() =>
          run(
            () =>
              mutate('configureReferralRewards', 'RetentionRewardInput', {
                rewardKind: mode,
                ...(mode === 'fixed'
                  ? { rewardMinor: String(Math.round(Number(amount) * 100)) }
                  : { basisPoints: Math.round(Number(amount) * 100) }),
                autoApply: auto,
                enabled
              }),
            'Referral program saved.'
          )
        }
      >
        Save rewards
      </button>
      <details>
        <summary>Link an existing client to a referrer</summary>
        <h3>Referred client</h3>
        <Picker kinds={['client']} onSelect={setLead} />
        <h3>Referrer</h3>
        <Picker kinds={['client']} onSelect={setReferrer} />
        <button
          disabled={!lead || !referrer || lead.id === referrer.id || busy}
          onClick={() =>
            run(
              () => mutate('linkReferrer', 'ReferrerInput', { clientId: lead!.id, referrerId: referrer!.id }),
              'Referral linked.'
            )
          }
        >
          Link clients
        </button>
      </details>
      <h3>Earned credits</h3>
      {data.credits.map((c) => (
        <div key={c.id} className="actions">
          <strong>{c.referrer}</strong>
          <span>{c.rewardMinor ? money(c.rewardMinor, c.currency) : c.basisPoints! / 100 + '%'}</span>
          {c.redemptionId ? (
            <button
              disabled={busy}
              onClick={() =>
                run(
                  () =>
                    mutate('removeReferralCredit', 'RemoveReferralInput', {
                      invoiceId: c.invoiceId,
                      redemptionId: c.redemptionId
                    }),
                  'Credit restored and ledger reversed.'
                )
              }
            >
              Remove applied credit
            </button>
          ) : (
            <button aria-pressed={credit === c.id} onClick={() => setCredit(c.id)}>
              Select credit
            </button>
          )}
        </div>
      ))}
      {credit && (
        <>
          <h3>Apply to invoice</h3>
          <Picker kinds={['invoice']} onSelect={setInvoice} />
          <button
            disabled={busy || !invoice}
            onClick={() =>
              run(async () => {
                await mutate('applyReferralCredit', 'ApplyReferralInput', {
                  creditId: credit,
                  invoiceId: invoice!.id
                });
                setCredit('');
              }, 'Full credit applied.')
            }
          >
            Apply selected credit
          </button>
        </>
      )}
    </section>
  );
}
