'use client';
import { InvoiceFiles } from './InvoiceFiles';
import { HubHome } from './HubHome';
import InvoiceSummary from './InvoiceSummary';
import { InvoicePayment } from './InvoicePayment';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Appointment, DocumentSummary, HubRequest, Overview } from './model';
import { badgeText, cash, displayState, errorText, hubApi, initials, stamp } from './model';
import RequestForm from './RequestForm';
import Wallet from './Wallet';
import BankMethods from './BankMethods';
import ConsumerFunding from './ConsumerFunding';
import HubQuote from './HubQuote';

type Tab = 'Overview' | 'Appointments' | 'Requests' | 'Documents' | 'Wallet';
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
  confirm,
  preview,
  busy,
}: {
  items: Appointment[];
  confirm?: (a: Appointment) => void;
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
            {confirm &&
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
  const [email, setEmail] = useState(''),
    [busy, setBusy] = useState(false),
    [draft, setDraft] = useState(false),
    [selected, setSelected] = useState<HubRequest | null>(null);
  const [pastOffset, setPastOffset] = useState(0);
  const [doc, setDoc] = useState<{ kind: string; item: DocumentSummary } | null>(null);
  const launched = useRef(false);
  const fetchHub = useCallback(async (offset = 0) => {
    const data = await hubApi<Overview>('overview?pastOffset=' + offset);
    setHub(data);
    setPastOffset(offset);
    setExpired(false);
    return data;
  }, []);
  useEffect(() => {
    function openLink() {
      const url = new URL(window.location.href),
        fragment = new URLSearchParams(url.hash.slice(1));
      setTenant(url.searchParams.get('tenant') ?? '');
      const wanted = url.searchParams.get('document'),
        validInvoice = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
      // The email verification may open a new tab. Keep only an expiring invoice ID.
      if (wanted && url.searchParams.get('kind') === 'invoice' && validInvoice.test(wanted)) {
        const file = url.searchParams.get('attachment');
        localStorage.setItem(
          'fsm_requested_invoice',
          JSON.stringify({
            id: wanted,
            file: file && validInvoice.test(file) ? file : undefined,
            until: Date.now() + 30 * 60000,
          })
        );
      }
      const verify = fragment.get('verify'),
        preview = fragment.get('preview');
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
      void (async () => {
        try {
          if (verify) await hubApi('exchange', { token: verify });
          else if (preview) await hubApi('preview', { token: preview });
          const current = await fetchHub();
          if (current.sharedQuoteId) {
            setTab('Documents');
            const id = current.sharedQuoteId;
            const query = new URLSearchParams({ kind: 'quote', document: id });
            const returningPayment=url.searchParams.get('payment');
            if (url.searchParams.get('kind')==='quote' && url.searchParams.get('document')===id &&
                returningPayment && validInvoice.test(returningPayment)) query.set('payment',returningPayment);
            const tenantId = url.searchParams.get('tenant');
            if (tenantId) query.set('tenant', tenantId);
            history.replaceState(null, '', url.pathname + '?' + query);
            const item = await hubApi<DocumentSummary>('document?kind=quote&id=' + encodeURIComponent(id));
            setDoc({ kind: 'quote', item });
            return;
          }
          const returnTo = sessionStorage.getItem('fsm_requested_mandate');
          if (returnTo && !preview && /^\/recurring\?[A-Za-z0-9=&_-]+$/.test(returnTo)) {
            sessionStorage.removeItem('fsm_requested_mandate');
            window.location.replace(returnTo);
            return;
          }
          if (
            (url.searchParams.get('tab') === 'Wallet' || url.searchParams.has('oauth_state_id')) &&
            !preview
          )
            setTab('Wallet');
          if (url.searchParams.get('wallet') === 'cancelled') {
            setNotice('Card setup was cancelled.');
            url.searchParams.delete('wallet');
            history.replaceState(null, '', url.pathname + url.search);
          }
          let supplied = url.searchParams.get('document'),
            kind = url.searchParams.get('kind');
          if (verify && !supplied && !preview) {
            try {
              const stored = JSON.parse(localStorage.getItem('fsm_requested_invoice') ?? 'null');
              if (stored?.until > Date.now() && validInvoice.test(stored.id)) {
                supplied = stored.id;
                kind = 'invoice';
              }
            } catch {}
          }
          if (supplied && kind === 'invoice' && !preview) {
            try {
              const requested = JSON.parse(localStorage.getItem('fsm_requested_invoice') ?? 'null');
              if (
                requested?.id === supplied &&
                requested.until > Date.now() &&
                validInvoice.test(requested.file)
              ) {
                localStorage.removeItem('fsm_requested_invoice');
                window.location.replace('/invoice/' + supplied + '/file/' + requested.file);
                return;
              }
            } catch {}
          }
          if (supplied && !preview) localStorage.removeItem('fsm_requested_invoice');
          if (supplied && kind && ['quote', 'invoice', 'receipt'].includes(kind)) {
            const item = await hubApi<DocumentSummary>(
              'document?kind=' + encodeURIComponent(kind) + '&id=' + encodeURIComponent(supplied)
            );
            setDoc({ kind, item });
            setTab('Documents');
          }
        } catch (e) {
          const problem = e as { status?: number; code?: string };
          if (problem.code === 'REVERIFY') setExpired(true);
          else if (verify || preview || problem.status !== 401) setError(errorText(e));
        } finally {
          setLoading(false);
        }
      })();
    }
    function onNewLink() {
      const hash = new URLSearchParams(window.location.hash.slice(1));
      if (hash.has('verify') || hash.has('preview')) openLink();
    }
    window.addEventListener('hashchange', onNewLink);
    if (!launched.current) {
      launched.current = true;
      openLink();
    }
    return () => window.removeEventListener('hashchange', onNewLink);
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
  function navigate(next: Tab) {
    setMenuOpen(false);
    setTab(next);
    setDoc(null);
    const url = new URL(window.location.href);
    url.searchParams.delete('kind');
    url.searchParams.delete('document');
    history.replaceState(null, '', url.pathname + url.search);
    setDraft(false);
    setSelected(null);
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
  const beginDraft = () => {
    setMenuOpen(false);
    setTab('Requests');
    setDraft(true);
    setSelected(null);
    setNotice('');
    setError('');
  };
  const showRequest = (r: HubRequest) => {
    navigate('Requests');
    setSelected(r);
  };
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
        <Header />
        <main className="access">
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
                          await hubApi('reverify', {});
                          setNotice('Check your email for the new link.');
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
                      void run(async () => {
                        await hubApi('invite', { tenantId: tenant, email });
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
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        autoComplete="email"
                      />
                    </label>
                    <button className="primary" disabled={busy}>
                      Email my sign-in link
                    </button>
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
  const docs = hub.quotes.length + hub.invoices.length + hub.receipts.length;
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
      const item = await hubApi<DocumentSummary>(
        'document?kind=' + encodeURIComponent(kind) + '&id=' + encodeURIComponent(id)
      );
      setDoc({ kind, item });
      setTab('Documents');
      setMenuOpen(false);
      const url = new URL(window.location.href);
      url.searchParams.set('kind', kind);
      url.searchParams.set('document', id);
      history.replaceState(null, '', url.pathname + url.search);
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
          {!hub.sharedQuoteId && (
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
                <Appointments items={hub.upcoming} confirm={confirm} busy={busy} preview={hub.preview} />
              ) : (
                <p className="empty">No upcoming appointments.</p>
              )}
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
                    onClick={() => run(async () => { await fetchHub(Math.max(0, pastOffset - 5)); })}
                  >
                    Previous five
                  </button>
                  <button
                    disabled={busy || !hub.hasMorePast}
                    onClick={() => run(async () => { await fetchHub(pastOffset + 5); })}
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
              <button className="back" onClick={() => setDraft(false)}>
                ← All requests
              </button>
              <RequestForm
                hub={hub}
                done={async () => {
                  await fetchHub();
                  setDraft(false);
                  setNotice('Your request was sent.');
                }}
              />
            </div>
          ) : selected ? (
            <section className="module detail">
              <button className="back" onClick={() => setSelected(null)}>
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
              {!hub.sharedQuoteId && <button className="back" onClick={() => navigate('Documents')}>
                ← All documents
              </button>}
              {doc.kind === 'quote' ? (
                <HubQuote key={doc.item.id} document={doc.item} preview={hub.preview} />
              ) : (
                <>
                  <InvoiceSummary item={doc.item} receipt={doc.kind === 'receipt'} />
                  {doc.kind === 'invoice' && <InvoiceFiles id={doc.item.id} />}
                  {doc.kind === 'invoice' && doc.item.status === 'issued' && !hub.preview && doc.item.currentRevision !== false && (
                    <InvoicePayment
                      key={doc.item.id}
                      invoice={doc.item.id}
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
