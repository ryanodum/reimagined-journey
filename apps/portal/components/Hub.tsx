'use client';
import {ChangeOrder} from './ChangeOrder';
import {RescheduleForm,type Preferences} from './RescheduleForm';
import {BrandHeading,brandStyle,usePublicBrand} from './CustomerBrand';
import { InvoiceFiles } from './InvoiceFiles';
import { HubMemberships } from './HubMemberships';
import { HubHome } from './HubHome';
import InvoiceSummary from './InvoiceSummary';
import { InvoicePayment } from './InvoicePayment';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Appointment, DocumentSummary, HubRequest, Overview } from './model';
import { calendarDay, badgeText, cash, displayState, errorText, hubApi, initials, stamp } from './model';
import RequestForm from './RequestForm';
import Wallet from './Wallet';
import BankMethods from './BankMethods';
import ConsumerFunding from './ConsumerFunding';
import HubQuote from './HubQuote';

type Tab = 'Overview' | 'Appointments' | 'Requests' | 'Documents' | 'Wallet';
const validId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function invoiceDestination(url: URL) {
  const id = url.searchParams.get('document');
  return url.searchParams.get('kind') === 'invoice' && id && validId.test(id) ? id : undefined;
}
function Header({
  business,
  logo,
  back,
  action,
}: {
  business?: string;
  logo?: boolean;
  back?: () => void;
  action?: React.ReactNode;
}) {
  return (
    <header className="header">
      <div className="wordmark">
        {back && (
          <button className="header-back" aria-label="Back to your account" onClick={back}>
            <img src="/hub/back.svg" alt="" />
          </button>
        )}
        {logo ? (
          <img className="tenant-logo" src="/api/hub/logo" alt="" />
        ) : (
          <span className="symbol" aria-hidden="true">
            {initials(business || 'Fieldwork')}
          </span>
        )}
        <strong>{business ?? 'Fieldwork'}</strong>
        {!business && <span className="product">Client Hub</span>}
      </div>
      {action}
    </header>
  );
}
function Appointments({
  items,
  confirm, reschedule,
  preview,
  busy,
}: {
  items: Appointment[];
  confirm?: (a: Appointment) => void;
  reschedule?:(a:Appointment,p:Preferences)=>Promise<void>;
  preview: boolean;
  busy: boolean;
}) {
  return (
    <div className="appointments">
      {items.map((a) => {
        const instant = a.startsAt ?? a.localDay + 'T12:00:00Z',
          zone = a.startsAt ? a.timezone : 'UTC';
        return (
          <article key={a.id} className="appointment">
            <div className="calendar">
              <span>{stamp(instant, zone, { weekday: 'short' })}</span>
              <strong>{stamp(instant, zone, { month: 'short', day: 'numeric' })}</strong>
            </div>
            <div className="visit-details">
              <strong>{a.service || displayState(a.kind)}</strong>
              {a.startsAt ? (
                <div>
                  {stamp(a.startsAt, zone, { hour: 'numeric', minute: '2-digit' })}
                  {a.endsAt ? ' – ' + stamp(a.endsAt, zone, { hour: 'numeric', minute: '2-digit' }) : ''}
                </div>
              ) : (
                <div>Anytime</div>
              )}
              {a.arrivalWindowMinutes && a.startsAt && (
                <small>
                  Arrival window {stamp(a.startsAt, zone, { hour: 'numeric', minute: '2-digit' })} –{' '}
                  {stamp(
                    new Date(Date.parse(a.startsAt) + a.arrivalWindowMinutes * 60000).toISOString(),
                    zone,
                    { hour: 'numeric', minute: '2-digit' }
                  )}
                </small>
              )}
              {!!a.portraits?.length && (
                <div>
                  {a.portraits.map((p) => (
                    <img
                      key={p.assetId}
                      src={
                        '/api/hub/portrait?appointment=' +
                        encodeURIComponent(a.id) +
                        '&asset=' +
                        encodeURIComponent(p.assetId)
                      }
                      height={34}
                      width={34}
                      style={{ borderRadius: '50%', objectFit: 'cover' }}
                      alt={p.firstName}
                    />
                  ))}
                </div>
              )}
              {!!a.staff.length && <small>Team · {a.staff.join(', ')}</small>}
              {a.property && <small>{a.property}</small>}
              {a.startsAt && <small>{a.timezone.replaceAll('_', ' ')}</small>}
            </div>
            {a.rescheduleRequested && <p role="status">Reschedule requested</p>}
            {reschedule && !a.rescheduleRequested && !preview && <RescheduleForm busy={busy} submit={p=>reschedule(a,p)}/>}
            {confirm && !a.rescheduleRequested &&
              (a.confirmed ? (
                <span className="state">Confirmed</span>
              ) : (
                <button className="primary" disabled={busy || preview} onClick={() => confirm(a)}>
                  Confirm appointment
                </button>
              ))}
          </article>
        );
      })}
    </div>
  );
}
function Requests({ rows, select }: { rows: HubRequest[]; select: (r: HubRequest) => void }) {
  return rows.length ? (
    <ul className="rows">
      {rows.map((r) => (
        <li key={r.id}>
          <button onClick={() => select(r)}>
            <strong>{r.summary}</strong>
            <span>{displayState(r.status)}</span>
            <time>{stamp(r.createdAt)}</time>
            <i aria-hidden="true">›</i>
          </button>
        </li>
      ))}
    </ul>
  ) : (
    <p className="empty">No requests yet.</p>
  );
}
function Docs({
  label,
  rows,
  kind,
  open,
}: {
  label: string;
  rows: DocumentSummary[];
  kind: string;
  open: (kind: string, id: string) => void;
}) {
  if (!rows.length) return null;
  return (
    <section>
      <h2>{label}</h2>
      <ul className="rows">
        {rows.map((d) => (
          <li key={d.id}>
            <button onClick={() => open(kind, d.id)}>
              <strong>{d.number ?? d.id}</strong>
              <span>{displayState(d.status)}</span>
              {d.totalMinor != null && <b>{cash(d.totalMinor, d.currency)}</b>}
              <i aria-hidden="true">›</i>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default function Hub({ sitesOrigin, initialTenant, sessionHint }: { sitesOrigin: string; initialTenant: string; sessionHint: boolean }) {
  const [hub, setHub] = useState<Overview | null>(null),
    [tab, setTab] = useState<Tab>('Overview'),
    [loading, setLoading] = useState(sessionHint);
  const [menuOpen, setMenuOpen] = useState(false);
  const [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [tenant, setTenant] = useState(initialTenant),
    [expired, setExpired] = useState(false);
  const [hydrated, setHydrated] = useState(false),
    [busy, setBusy] = useState(false),
    [draft, setDraft] = useState(false),
    [selected, setSelected] = useState<HubRequest | null>(null);
  const [benefit,setBenefit]=useState<{id:string;name:string}>();
  const [upcomingOffset,setUpcomingOffset] = useState(0);
  const [pastOffset, setPastOffset] = useState(0);
  const [doc, setDoc] = useState<{ kind: string; item: DocumentSummary } | null>(null);
  const [confirmation,setConfirmation] = useState<{account:string;accept:()=>void} | null>(null);
  // Keep a notice destination through the separate email-verification tab.
  useEffect(()=>{
    const url=new URL(window.location.href),tenantKey=url.searchParams.get('tenant');
    if (!tenantKey || !validId.test(tenantKey)) return;
    const key='fsm_notice_destination_'+tenantKey;
    try {
      const fragment=url.hash.slice(1);
      if (fragment==='memberships' || (fragment.startsWith('change-order-') && validId.test(fragment.slice(13))))
        localStorage.setItem(key,JSON.stringify({fragment,until:Date.now()+30*60000}));
      if (hub && !hub.preview && tab==='Overview') {
        const saved=JSON.parse(localStorage.getItem(key) ?? 'null');
        const target=saved?.until>Date.now() && document.getElementById(saved.fragment);
        if (target) {target.scrollIntoView();localStorage.removeItem(key);}
      }
    } catch { /* Browser storage may be disabled. */ }
  },[hub,tab]);
  const launched = useRef(false);
  const routeVersion = useRef(0);
  const fetchHub = useCallback(async (offset = 0, version = routeVersion.current, upcoming = 0) => {
    const data = await hubApi<Overview>('overview?pastOffset=' + offset + '&upcomingOffset=' + upcoming);
    if (version !== routeVersion.current) return data;
    setHub(data);
    setPastOffset(offset); setUpcomingOffset(upcoming);
    setExpired(false);
    return data;
  }, []);
  useEffect(() => {
    function openLink() {
      const version = ++routeVersion.current;
      setConfirmation(null);
      setMenuOpen(false); setDraft(false); setSelected(null); setDoc(null); setError(''); setNotice('');
      const url = new URL(window.location.href),
        fragment = new URLSearchParams(url.hash.slice(1));

      const wanted = invoiceDestination(url);
      const file = url.searchParams.get('attachment');
      const verify = fragment.get('verify'), preview = fragment.get('preview');
      const legacyEmail = !!verify && !url.searchParams.has('tenant');
      // A verification email can open a separate tab. Keep the originating file
      // for this invoice only; an invoice-only email must not overwrite it.
      if (wanted && file && validId.test(file) && !preview) {
        try {
          localStorage.setItem('fsm_requested_invoice', JSON.stringify({
            id: wanted, file, tenant: url.searchParams.get('tenant'), until: Date.now() + 30 * 60000
          }));
        } catch { /* The invoice remains accessible without local storage. */ }
      }
      // Earlier emails used the same public tenant UUID inside the opaque challenge envelope.
      // It is only an invitation-routing hint; the API still verifies every grant and email address.
      if (verify && !url.searchParams.has('tenant')) {
        const [prefix, hint] = verify.split('.');
        if (prefix === 'hi1' && validId.test(hint ?? '')) url.searchParams.set('tenant', hint);
      }
      setTenant(url.searchParams.get('tenant') ?? '');
      if (verify || preview) {
        url.hash = '';
        window.history.replaceState(null, '', url.pathname + url.search);
        setLoading(true);
        setError('');
        setNotice('');
        setDoc(null);
        setHub(null);
        setTab('Overview');
      }
      async function load(confirmed = false) {
        try {
          if (verify) {
            const result = await hubApi<{confirmationRequired?:boolean; account:string}>('exchange', {token:verify, confirmDifferentBrowser:confirmed});
            if (version !== routeVersion.current) return;
            if (result.confirmationRequired) {
              setConfirmation({account:result.account, accept:()=>{setConfirmation(null);setLoading(true);void load(true);}});
              return;
            }
          }
          else if (preview) await hubApi('preview', { token: preview });
          if (version !== routeVersion.current) return;
          const current = await fetchHub(0,version);
          if (version !== routeVersion.current) return;
          if (current.sharedQuoteId) {
            setTab('Documents');
            const id = current.sharedQuoteId;
            const query = new URLSearchParams({ kind: 'quote', document: id });
            const returningPayment=url.searchParams.get('payment');
            if (url.searchParams.get('kind')==='quote' && url.searchParams.get('document')===id &&
                returningPayment && validId.test(returningPayment)) query.set('payment',returningPayment);
            const tenantId = url.searchParams.get('tenant');
            if (tenantId) query.set('tenant', tenantId);
            history.replaceState(null, '', url.pathname + '?' + query);
            const item = await hubApi<DocumentSummary>('document?kind=quote&id=' + encodeURIComponent(id));
            if (version === routeVersion.current) setDoc({ kind: 'quote', item });
            return;
          }
          if (verify && !preview && !url.searchParams.has('document') && !url.searchParams.has('tab')) {
            try {
              const key='fsm_requested_mandate';
              const saved=JSON.parse(localStorage.getItem(key) ?? 'null');
              if (saved?.until <= Date.now()) localStorage.removeItem(key);
              if (saved?.until > Date.now() && validId.test(saved.request) && saved.tenant === url.searchParams.get('tenant')) {
                localStorage.removeItem(key);
                window.location.replace('/recurring?'+new URLSearchParams({request:saved.request,tenant:saved.tenant}).toString());
                return;
              }
            } catch { /* Open the Hub normally if browser storage is unavailable. */ }
          }
          const targetTab = url.searchParams.get('tab');
          if (targetTab === 'Appointments' || targetTab === 'Requests') {
            setTab(targetTab);
            if (targetTab === 'Requests') {
              setDraft(url.searchParams.get('request') === 'new' && !current.preview && current.forms.length > 0);
              setSelected(current.requests.find(row => row.id === url.searchParams.get('request')) ?? null);
            }
          } else if (targetTab === 'Documents' && (current.quotes.length || current.invoices.length || current.receipts.length || current.consumerFinancing?.length)) setTab('Documents');
          else if ((targetTab === 'Wallet' || url.searchParams.has('oauth_state_id')) && current.walletAvailable && !current.preview) setTab('Wallet');
          else setTab('Overview');
          if (url.searchParams.get('wallet') === 'cancelled') {
            setNotice('Card setup was cancelled.');
            url.searchParams.delete('wallet');
            history.replaceState(null, '', url.pathname + url.search);
          }
          let supplied = url.searchParams.get('document'),
            kind = url.searchParams.get('kind');
          let attachment = wanted && file && validId.test(file) ? file : null;
          if (verify && !preview) {
            try {
              const stored = JSON.parse(localStorage.getItem('fsm_requested_invoice') ?? 'null');
              const tenantHint = url.searchParams.get('tenant');
              if (stored?.until > Date.now() && validId.test(stored.id) &&
                  (!stored.tenant || stored.tenant === tenantHint)) {
                if (legacyEmail && !supplied) { supplied = stored.id; kind = 'invoice'; }
                if (kind === 'invoice' && supplied === stored.id && validId.test(stored.file)) attachment = stored.file;
              }
            } catch {}
          }
          if (kind === 'invoice' && supplied && attachment && !current.preview) {
            try { localStorage.removeItem('fsm_requested_invoice'); } catch {}
            // The landing page verifies file membership and contact access on the server.
            window.location.replace('/invoice/' + supplied + '/file/' + attachment);
            return;
          }
          if (supplied && kind && ['quote', 'invoice', 'receipt'].includes(kind)) {
            const item = await hubApi<DocumentSummary>(
              'document?kind=' + encodeURIComponent(kind) + '&id=' + encodeURIComponent(supplied)
            );
            if (version !== routeVersion.current) return;
            setDoc({ kind, item });
            setTab('Documents');
          }
        } catch (e) {
          if (version !== routeVersion.current) return;
          const problem = e as { status?: number; code?: string };
          if (problem.status === 401 || problem.code === 'REVERIFY') {
            setHub(null); setDoc(null); setDraft(false); setSelected(null); setTab('Overview');
            setPastOffset(0); setExpired(problem.code === 'REVERIFY');
          }
          if (problem.code !== 'REVERIFY' && (verify || preview || problem.status !== 401)) setError(errorText(e));
        } finally {
          if (version === routeVersion.current) setLoading(false);
        }
      }
      void load();
    }
    function onNewLink() {
      const hash = new URLSearchParams(window.location.hash.slice(1));
      if (hash.has('verify') || hash.has('preview')) openLink();
    }
    window.addEventListener('hashchange', onNewLink);
    window.addEventListener('popstate', openLink);
    if (!launched.current) {
      launched.current = true;
      openLink();
    }
    setHydrated(true);
    return () => {
      window.removeEventListener('hashchange', onNewLink);
      window.removeEventListener('popstate', openLink);
    };
  }, [fetchHub]);
  async function run(task: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await task();
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'UNAUTHORIZED' || code === 'REVERIFY') {
        setHub(null);
        setExpired(code === 'REVERIFY');
      }
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  function setRoute(next: Tab, details: Record<string, string> = {}, replace = false) {
    const url = new URL(window.location.href), previous = url.href;
    for (const key of ['kind','document','request','tab','attachment','payment','savedPayment','wallet','oauth_state_id']) url.searchParams.delete(key);
    if (next !== 'Overview') url.searchParams.set('tab', next);
    for (const [key,value] of Object.entries(details)) url.searchParams.set(key,value);
    if (url.href !== previous) {
      if (replace) history.replaceState(null,'',url.pathname+url.search);
      else history.pushState(null,'',url.pathname+url.search);
    }
  }
  function navigate(next: Tab, request?: HubRequest | 'new', replace = false) {
    ++routeVersion.current;
    setMenuOpen(false);
    setTab(next);
    setDoc(null);
    setRoute(next, request ? {request:request === 'new' ? 'new' : request.id} : {}, replace);
    setDraft(request === 'new');
    setSelected(request && request !== 'new' ? request : null);
    setError('');
    setNotice('');
  }
  const logout = () =>
    run(async () => {
      await hubApi('logout', {});
      setHub(null);
      setExpired(false);
      setNotice('You are signed out.');
    });
  const beginDraft = () => {setBenefit(undefined);navigate('Requests', 'new');};
  const showRequest = (r: HubRequest) => navigate('Requests', r);
  const publicBrand=usePublicBrand(!hub ? tenant : '');
  useEffect(()=>{if(hub) document.title=hub.business.name;},[hub]);
  const feedback = (
    <>
      {error && (
        <p className="feedback" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="feedback success" role="status">
          {notice}
        </p>
      )}
    </>
  );
  if (!hub || (hub.sharedQuoteId && loading))
    return (
      <>
        {publicBrand ? <BrandHeading brand={publicBrand}/> : <Header business={tenant ? 'Client Hub' : undefined}/>}
        <main className="access" style={brandStyle(publicBrand)}>
          <div className="access-inner">
            <h1>
              {loading
                ? 'Opening your hub…'
                : expired
                  ? 'Verify your access'
                  : 'Welcome to your client hub.'}
            </h1>
            {loading ? (
              <p role="status">Checking your secure session.</p>
            ) : confirmation ? (
              <><p>This link opens the Client Hub for {confirmation.account}.</p><button onClick={confirmation.accept}>Continue as {confirmation.account}</button><button onClick={()=>setConfirmation(null)}>Cancel</button></>
            ) : (
              <>
                {feedback}
                {expired ? (
                  <>
                    <p>
                      Request a fresh sign-in link at the email address or phone number used for this
                      invitation.
                    </p>
                    <button
                      className="primary"
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          const result = await hubApi<{channel?:string}>('reverify', { returnInvoiceId: invoiceDestination(new URL(window.location.href)) });
                          setNotice(result.channel === 'sms' ? 'Check your text messages for the new link.' : 'Check your email for the new link.');
                        })
                      }
                    >
                      Send a new link
                    </button>
                  </>
                ) : tenant ? (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      const email = new FormData(e.currentTarget).get('email');
                      if (!hydrated || typeof email !== 'string') return;
                      void run(async () => {
                        const url = new URL(window.location.href);
                        await hubApi('invite', { tenantId: tenant, email, returnInvoiceId: invoiceDestination(url) });
                        setNotice('If your email is on file, your sign-in link is on its way.');
                      });
                    }}
                  >
                    <p>Enter the email on file with your service team to receive a sign-in link.</p>
                    <label>
                      Email address
                      <input
                        type="email"
                        required
                        name="email"
                        autoComplete="email"
                      />
                    </label>
                    <button className="primary" type="submit" disabled={!hydrated || busy}>
                      Email my sign-in link
                    </button>
                    <noscript><p>Enable JavaScript to request a sign-in link and open your Client Hub.</p></noscript>
                  </form>
                ) : (
                  <p>
                    Open the secure link sent by your service team to see your appointments, requests and
                    documents.
                  </p>
                )}
              </>
            )}
          </div>
        </main>
      </>
    );
  const docs = hub.quotes.length + hub.invoices.length + hub.receipts.length + (hub.consumerFinancing?.length ?? 0);
  const referral = hub.referral
    ? new URL(
        '/refer/' + encodeURIComponent(hub.referral.tenantId) + '/' + encodeURIComponent(hub.referral.code),
        sitesOrigin
      )
    : null;
  const confirm = (a: Appointment) =>
    run(async () => {
      await hubApi('confirm', { id: a.id, revision: a.revision });
      await fetchHub(pastOffset);
      setNotice('Your appointment is confirmed.');
    });
  const openDoc = (kind: string, id: string) =>
    run(async () => {
      const version = ++routeVersion.current;
      const item = await hubApi<DocumentSummary>(
        'document?kind=' + encodeURIComponent(kind) + '&id=' + encodeURIComponent(id)
      );
      if (version !== routeVersion.current) return;
      setDoc({ kind, item });
      setTab('Documents');
      setMenuOpen(false);
      setRoute('Documents', {kind, document:id});
    });
  return (
    <div
      className={'hub' + (doc ? ' document-open' : '')}
      style={
        {
          '--tenant-primary': hub.business.brandPrimary || undefined,
          '--tenant-on-primary': badgeText(hub.business.brandPrimary),
          '--tenant-accent': hub.business.brandAccent || undefined,
        } as React.CSSProperties
      }
    >
      <Header
        business={hub.business.name}
        logo={!!hub.business.logoId}
        back={doc && !hub.sharedQuoteId ? () => navigate('Overview') : undefined}
        action={
          <button
            type="button"
            className="account-toggle"
            aria-expanded={menuOpen}
            aria-controls="account-navigation"
            aria-label="Account menu"
            onClick={() => setMenuOpen(!menuOpen)}
          >
            {initials(hub.contact.name || hub.client.name)}
          </button>
        }
      />
      {hub.preview && (
        <aside className="banner">
          <strong>Read-only preview</strong>
          <span>Viewing the hub for {hub.client.name}.</span>
        </aside>
      )}
      <main className="main">
        <nav
          id="account-navigation"
          className={'tabs' + (menuOpen ? ' menu-open' : '')}
          aria-label="Client Hub"
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setMenuOpen(false);
              document.querySelector<HTMLButtonElement>('.account-toggle')?.focus();
            }
          }}
        >
          {!hub.sharedQuoteId &&
            (
              [
                'Overview',
                'Appointments',
                'Requests',
                ...(docs || doc ? ['Documents'] : []),
                ...(hub.walletAvailable && !hub.preview ? ['Wallet'] : []),
              ] as Tab[]
            ).map((item) => (
              <button
                key={item}
                aria-current={item === tab ? 'page' : undefined}
                onClick={() => navigate(item)}
              >
                {item}
              </button>
            ))}
          <button className="signout" onClick={logout} disabled={busy}>
            {hub.preview ? 'Exit preview' : 'Sign out'}
          </button>
        </nav>
        {tab !== 'Overview' && !doc && (
          <div className="page-title">
            <h1>{draft ? 'Request service' : tab}</h1>
          </div>
        )}
        {feedback}
        {tab === 'Overview' && (
          <HubHome
            hub={hub}
            busy={busy}
            navigateVisits={() => navigate('Appointments')}
            selectRequest={showRequest}
            beginDraft={beginDraft}
            referral={referral}
            openDoc={openDoc}
            confirm={confirm}
            copy={() =>
              run(async () => {
                if (referral) {
                  await navigator.clipboard.writeText(referral.href);
                  setNotice('Referral link copied.');
                }
              })
            }
          />
        )}
        {tab === 'Overview' && <HubMemberships bookVisit={service=>{setBenefit(service);navigate('Requests','new');}} hub={hub} run={run} refresh={fetchHub}/>}
        {tab === 'Overview' && !!hub.consumerFinancing?.length && <button onClick={()=>navigate('Documents')}>Review financing offers ({hub.consumerFinancing.length})</button>}
        {tab === 'Overview' && !!hub.waivers?.length && (
          <section className="panel">
            <h2>Agreements and waivers</h2>
            {hub.waivers.map((w) => (
              <article key={w.id}>
                <h3>{w.title}</h3>
                <p style={{ whiteSpace: 'pre-wrap' }}>{w.body}</p>
                {w.kind === 'lien' ? (
                  <><p>{w.invoice_number && 'Invoice '+w.invoice_number+' · '}Through {w.through_date} · {cash(w.amount_minor!,w.currency!)}</p>
                    <p>Executed by {w.signer_name}, contractor officer · {stamp(w.signed_at!,undefined,{dateStyle:'medium',timeStyle:'short'})}</p>
                    <a download href={'/api/hub/lienPdf?id='+w.id}>Download lien waiver PDF</a></>
                ) : w.status === 'signed' ? (
                  <p>Signed by {w.signer_name}</p>
                ) : (
                  !hub.preview && (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        const name = new FormData(e.currentTarget).get('name');
                        void run(async () => {
                          await hubApi('signWaiver', { id: w.id, kind: w.kind, name, consent: true });
                          await fetchHub();
                        });
                      }}
                    >
                      <label>
                        Full name
                        <input name="name" maxLength={160} required />
                      </label>
                      <label>
                        <input type="checkbox" required />I have read and agree to this document.
                      </label>
                      <button>{w.require_signature ? 'Sign electronically' : 'Acknowledge agreement'}</button>
                    </form>
                  )
                )}
              </article>
            ))}
          </section>
        )}
        {tab === 'Overview' && !!hub.changeOrders?.length && <section className="panel"><h2>Change orders</h2>{hub.changeOrders.map(o=><ChangeOrder key={o.id} order={o} disabled={busy || hub.preview}
          respond={input=>run(async()=>{await hubApi('answerChangeOrder',{id:o.id,...input});await fetchHub();})}/>)}</section>}
        {tab === 'Overview' && !!hub.equipment?.length && <section className="panel">
          <h2>Property equipment</h2>
          {hub.equipment.map(asset => <article key={asset.id}>
            <h3>{[asset.manufacturer,asset.model].filter(Boolean).join(' ')}</h3>
            <p>{hub.properties.find(p => p.id === asset.propertyId)?.address}</p>
            <p>{[asset.equipmentType,asset.serialNumber?'Serial '+asset.serialNumber:null].filter(Boolean).join(' · ')}</p>
            {asset.installedOn && <p>Installed {calendarDay(asset.installedOn)}</p>}
            {asset.warrantyExpiresOn && <p>Warranty expires {calendarDay(asset.warrantyExpiresOn)}</p>}
            {!!asset.history.length && <><h4>Service history</h4><ul>{asset.history.map(h=><li key={h.id}>{calendarDay(h.day)} · {h.kind} · {h.description}</li>)}</ul></>}
          </article>)}
        </section>}
        {tab === 'Wallet' && hub.walletAvailable && !hub.preview && (
          <>
            <Wallet />
            <BankMethods />
            <p>
              <a href="/recurring">Automatic payments</a>
            </p>
          </>
        )}
        {tab === 'Appointments' && (
          <div className="timeline">
            <section>
              <h2>Upcoming</h2>
              {hub.upcoming.length ? (
                <Appointments items={hub.upcoming} reschedule={(a,preferences)=>run(async()=>{
                  await hubApi('reschedule',{id:a.id,revision:a.revision,preferences});await fetchHub();setNotice('Your preferred times were sent to the team.');
                })} confirm={confirm} busy={busy} preview={hub.preview} />
              ) : (
                <p className="empty">No upcoming appointments.</p>
              )}
            {(upcomingOffset>0 || hub.hasMoreUpcoming) && <div className="pager">
                <button disabled={busy || !upcomingOffset} onClick={()=>void run(async()=>{await fetchHub(pastOffset,routeVersion.current,Math.max(0,upcomingOffset-5));})}>Previous upcoming appointments</button>
                <button disabled={busy || !hub.hasMoreUpcoming} onClick={()=>void run(async()=>{await fetchHub(pastOffset,routeVersion.current,upcomingOffset+5);})}>Next upcoming appointments</button>
              </div>}
            </section>
            <section>
              <h2>Past appointments</h2>
              {hub.past.length ? (
                <Appointments items={hub.past} busy={busy} preview={hub.preview} />
              ) : (
                <p className="empty">No past appointments.</p>
              )}
              {(pastOffset > 0 || hub.hasMorePast) && (
                <div className="pager">
                  <button
                    disabled={busy || pastOffset === 0}
                    onClick={() =>
                      run(async () => {
                        await fetchHub(Math.max(0, pastOffset - 5));
                      })
                    }
                  >
                    Previous five
                  </button>
                  <button
                    disabled={busy || !hub.hasMorePast}
                    onClick={() =>
                      run(async () => {
                        await fetchHub(pastOffset + 5);
                      })
                    }
                  >
                    Next five
                  </button>
                </div>
              )}
            </section>
          </div>
        )}
        {tab === 'Requests' &&
          (draft && !hub.preview ? (
            <div className="form-column">
              <button className="back" onClick={() => navigate('Requests')}>
                ← All requests
              </button>
              <RequestForm benefit={benefit}
                hub={hub}
                done={async () => {
                  await fetchHub();
                  navigate('Requests', undefined, true);
                  setNotice('Your request was sent.');
                }}
              />
            </div>
          ) : selected ? (
            <section className="module detail">
              <button className="back" onClick={() => navigate('Requests')}>
                ← All requests
              </button>
              <h2>{selected.summary}</h2>
              <p>Submitted {stamp(selected.createdAt)}</p>
              <p className="state">{displayState(selected.status)}</p>
            </section>
          ) : (
            <section>
              {!!hub.forms.length && (
                <button className="secondary above" disabled={hub.preview} onClick={beginDraft}>
                  Request service
                </button>
              )}
              <Requests rows={hub.requests} select={showRequest} />
            </section>
          ))}
        {tab === 'Documents' &&
          (doc ? (
            <section className="document-detail">
              {!hub.sharedQuoteId && (
                <button className="back" onClick={() => navigate('Documents')}>
                  ← All documents
                </button>
              )}
              {doc.kind === 'quote' ? (
                <HubQuote key={doc.item.id} document={doc.item} preview={hub.preview} />
              ) : (
                <>
                  <InvoiceSummary item={doc.item} receipt={doc.kind === 'receipt'} />
                  {doc.kind === 'invoice' && <InvoiceFiles id={doc.item.id} />}
                  {doc.kind === 'invoice' &&
                    doc.item.status === 'issued' &&
                    !hub.preview &&
                    doc.item.currentRevision !== false && (
                      <InvoicePayment
                        key={doc.item.id}
                        invoice={doc.item.id} expectedRevision={doc.item.deliveredRevision}
                        business={hub.business.name}
                        contact={hub.business.contact}
                        paid={async () => {
                          await fetchHub();
                          setDoc({
                            kind: 'invoice',
                            item: await hubApi<DocumentSummary>('document?kind=invoice&id=' + doc.item.id),
                          });
                        }}
                      />
                    )}
                  <p>
                    <a
                      target="_blank"
                      rel="noopener"
                      href={
                        '/api/hub/pdf?kind=' +
                        encodeURIComponent(doc.kind) +
                        '&id=' +
                        encodeURIComponent(doc.item.id)
                      }
                    >
                      Open printable PDF
                    </a>
                  </p>
                </>
              )}
              {!!doc.item.customFields?.length && (
                <dl>
                  {doc.item.customFields.map((field, index) => (
                    <div key={index}>
                      <dt>{field.name}</dt>
                      <dd>
                        {typeof field.value === 'boolean' ? (field.value ? 'Yes' : 'No') : field.value}
                        {field.unit ? ' ' + field.unit : ''}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
            </section>
          ) : hub.sharedQuoteId ? null : (
            <div className="timeline">
              <Docs
                label={hub.business.quoteLabel === 'Estimate' ? 'Estimates' : 'Quotes'}
                kind="quote"
                open={openDoc}
                rows={hub.quotes}
              />
              <Docs label="Invoices" kind="invoice" open={openDoc} rows={hub.invoices} />
              {!!hub.consumerFinancing?.length && !hub.preview && (
                <ConsumerFunding loans={hub.consumerFinancing} />
              )}
              <Docs label="Payment receipts" kind="receipt" open={openDoc} rows={hub.receipts} />
            </div>
          ))}
      </main>
    </div>
  );
}
