'use client';

import { useEffect, useState } from 'react';
import {
  calendarDay,
  cash,
  contactLink,
  displayState,
  hubApi,
  initials,
  stamp,
  type Appointment,
  type DocumentSummary,
  type HubRequest,
  type Overview,
} from './model';

function visitDate(visit: Appointment) {
  const timeZone = visit.timezone;
  if (!visit.startsAt) return calendarDay(visit.localDay);
  const sameDay = new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short' });
  const today = sameDay.format(new Date()) === sameDay.format(new Date(visit.startsAt));
  const date = today
    ? 'Today'
    : stamp(visit.startsAt, timeZone, { weekday: 'short', month: 'short', day: 'numeric' });
  const time = { hour: 'numeric', minute: '2-digit' } as const;
  return (
    date +
    ', ' +
    stamp(visit.startsAt, timeZone, time) +
    (visit.endsAt ? ' – ' + stamp(visit.endsAt, timeZone, time) : '')
  );
}

export function HubHome({
  hub,
  busy,
  navigateVisits,
  openDoc,
  selectRequest,
  beginDraft,
  confirm,
  referral,
  copy,
}: {
  hub: Overview;
  busy: boolean;
  navigateVisits: () => void;
  openDoc: (kind: string, id: string) => void;
  selectRequest: (r: HubRequest) => void;
  beginDraft: () => void;
  confirm: (a: Appointment) => void;
  referral: URL | null;
  copy: () => void;
}) {
  const next = hub.upcoming[0],
    tel = contactLink(hub.business.contact);
  const unpaid = hub.invoices.filter(
    (i) => i.status === 'issued' && i.outstandingMinor != null && BigInt(i.outstandingMinor) > 0n,
  );
  const invoice = unpaid.find((i) => i.pastDue) ?? unpaid[0];
  const invoiceId = invoice?.id;
  const [payable, setPayable] = useState<{ id: string; minor: string } | null>(null);
  useEffect(() => {
    let live = true;
    setPayable(null);
    if (invoiceId && !hub.preview) {
      hubApi<{ availableMinor: string; allowCard: boolean; allowAch: boolean }>(
        'invoiceOptions?id=' + encodeURIComponent(invoiceId),
      )
        .then((o) => {
          if (live && (o.allowCard || o.allowAch) && BigInt(o.availableMinor) > 0n)
            setPayable({ id: invoiceId, minor: o.availableMinor });
        })
        .catch(() => {
          /* An invoice can be reviewed without online payment. */
        });
    }
    return () => {
      live = false;
    };
  }, [hub.preview, invoiceId, invoice?.outstandingMinor]);
  const quote = hub.quotes.find((q) => q.status === 'awaiting_response');
  const attention=[
    [hub.quotes.filter(q=>q.status==='awaiting_response').length,'Quotes awaiting approval'],
    [unpaid.length,'Unpaid invoices'],
    [hub.changeOrders?.filter(o=>o.status==='sent').length ?? 0,'Change orders to review'],
    [hub.consumerFinancing?.filter(o=>o.state==='offered').length ?? 0,'Financing offers'],
    [hub.memberships?.flatMap(m=>m.reminders ?? []).filter(r=>['pending','sent','failed'].includes(r.status) && r.dueOn<=new Date().toISOString().slice(0,10)).length ?? 0,'Membership visits due']
  ] as const;
  const firstName = (hub.contact.name || hub.client.name).trim().split(/\s+/)[0];
  const describe = (item: DocumentSummary) =>
    item.dueOn ? 'Due ' + calendarDay(item.dueOn) : 'Invoice ' + item.number;
  return (
    <>
      <div className="page-title">
        <h1>Hi {firstName}</h1>
        {hub.properties.length === 1 && <p>{hub.properties[0].address || hub.properties[0].label}</p>}
      </div>
      <div className="dashboard">
        {attention.some(([count])=>count>0) && <section className="module"><h2>Needs your attention</h2>
          <ul>{attention.filter(([count])=>count>0).map(([count,label])=><li key={label}>{label} · {count}</li>)}</ul></section>}
        <section className="module next">
          <span className="section-label">Coming up</span>
          {next ? (
            <>
              <h2>{visitDate(next)}</h2>
              <p>
                {next.service || displayState(next.kind)}
                {hub.properties.length > 1 && next.property ? ' · ' + next.property : ''}
              </p>
              {!!next.staff.length && (
                <div className="tech-card">
                  {next.portraits.length ? (
                    <img
                      width="36"
                      height="36"
                      alt=""
                      src={
                        '/api/hub/portrait?appointment=' +
                        encodeURIComponent(next.id) +
                        '&asset=' +
                        encodeURIComponent(next.portraits[0].assetId)
                      }
                    />
                  ) : (
                    <span className="avatar">{initials(next.staff[0])}</span>
                  )}
                  <strong>
                    {next.staff.length === 1
                      ? next.staff[0] + ' is your tech'
                      : 'Your team · ' + next.staff.join(', ')}
                  </strong>
                </div>
              )}
              <div className="home-actions">
                {!next.confirmed && !next.rescheduleRequested && (
                  <button
                    className="secondary"
                    disabled={hub.preview || busy}
                    onClick={() => confirm(next)}
                  >
                    Confirm appointment
                  </button>
                )}
                {next.rescheduleRequested && <span className="state">Reschedule requested</span>}
                {next.confirmed && !next.rescheduleRequested && <span className="state">Confirmed</span>}
                <button className="secondary" onClick={navigateVisits}>
                  View appointments
                </button>
              </div>
            </>
          ) : (
            <>
              <h2>No upcoming visits</h2>
              <p>Your next scheduled appointment will appear here.</p>
            </>
          )}
          {tel && (
            <a className="contact-link" href={tel}>
              {tel.startsWith('tel:') ? 'Call' : 'Email'} {hub.business.name}
            </a>
          )}
        </section>
        {invoice && (
          <section className="module due">
            <span className={'section-label' + (invoice.pastDue ? ' overdue' : '')}>
              {invoice.pastDue ? 'Past due' : 'Amount due'}
            </span>
            <h2 className="large-money">{cash(invoice.outstandingMinor!, invoice.currency)}</h2>
            <p>
              Invoice {invoice.number}
              {invoice.dueOn ? ' · ' + describe(invoice) : ''}
            </p>
            <button className="primary wide" onClick={() => openDoc('invoice', invoice.id)}>
              {payable?.id === invoice.id ? 'Pay ' + cash(payable.minor, invoice.currency) : 'View invoice'}
            </button>
          </section>
        )}
        {quote && (
          <section className="module home-quote">
            <span className="section-label">Ready for review</span>
            <h2>
              {hub.business.quoteLabel || 'Quote'} {quote.number}
            </h2>
            {quote.totalMinor !== null && <p>{cash(quote.totalMinor, quote.currency)}</p>}
            <button className="secondary wide" onClick={() => openDoc('quote', quote.id)}>
              Review {(hub.business.quoteLabel || 'quote').toLowerCase()}
            </button>
          </section>
        )}
        <section className="recent">
          <h2>Your requests</h2>
          {hub.requests.length > 0 && (
            <ul className="rows request-rows">
              {hub.requests.slice(0, 4).map((r) => (
                <li key={r.id}>
                  <button onClick={() => selectRequest(r)}>
                    <span className="bullet" aria-hidden="true" />
                    <span>
                      <strong>{r.summary}</strong>
                      <small>{displayState(r.status)}</small>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {hub.forms.length > 0 ? (
            <button className="secondary request-work" disabled={hub.preview} onClick={beginDraft}>
              <img src="/hub/add.svg" alt="" />
              Request service
            </button>
          ) : (
            !hub.requests.length && <p className="empty">No requests yet.</p>
          )}
        </section>
        {!!hub.past.length && (
          <section className="recent">
            <h2>Past work</h2>
            <ul className="rows">
              {hub.past.slice(0, 2).map((v) => (
                <li key={v.id}>
                  <button onClick={navigateVisits}>
                    <span>
                      <strong>{v.service || displayState(v.kind)}</strong>
                      <small>
                        {calendarDay(v.localDay)}
                        {v.staff.length ? ' · ' + v.staff.join(', ') : ''}
                      </small>
                    </span>
                    <img src="/hub/next.svg" alt="" />
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
        {referral && (
          <aside className="module share">
            <h2>Refer a friend</h2>
            <p>{hub.referral?.message || 'Share your referral link with a friend or neighbor.'}</p>
            <div className="copy">
              <input aria-label="Referral link" value={referral.href} readOnly />
              <button onClick={copy}>Copy</button>
            </div>
          </aside>
        )}
      </div>
    </>
  );
}
