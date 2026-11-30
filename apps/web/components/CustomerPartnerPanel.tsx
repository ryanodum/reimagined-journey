'use client';
import { useEffect, useState } from 'react';
import { graph, message } from '../lib/staff';
import { Alert } from './ui';
type Row = {
  id: string;
  reference: string;
  kind: string;
  status: string;
  clientId: string | null;
  referrerId: string | null;
  requestId: string | null;
  noteId: string | null;
  mailBody: string | null;
  matches?: { id: string; name: string }[];
  referrers?: { id: string; name: string }[];
};
type View = {
  enabled: boolean;
  callback: string;
  postmark: string | null;
  mailbox: string | null;
  jobs: { id: string; topic: string; state: string; detail: string | null; receipt: string | null }[];
  inbound: Row[];
};
const blank = {
  referralId: '',
  referrerEmail: '',
  name: '',
  email: '',
  phone: '',
  description: '',
  credit: '',
};
const labels = {
  referralId: 'LoyalAs referral ID',
  referrerEmail: 'Referring customer email',
  name: 'Referred customer name',
  email: 'Referred customer email',
  phone: 'Referred customer phone',
  description: 'Requested work',
  credit: 'Partner-reported credit',
};
function MatchIncoming({
  row,
  provider,
  onMatch,
}: {
  row: Row;
  provider: string;
  onMatch: (client: string | null, referrer: string | null) => void;
}) {
  const [client, setClient] = useState(''),
    [owner, setOwner] = useState('');
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        onMatch(client || null, owner || null);
      }}
    >
      {row.matches?.length ? (
        <label>
          Matching customer
          <select required value={client} onChange={(e) => setClient(e.target.value)}>
            <option value="">Choose matching customer</option>
            {row.matches.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {provider === 'loyalas' && row.referrers?.length ? (
        <label>
          Matching referrer
          <select required value={owner} onChange={(e) => setOwner(e.target.value)}>
            <option value="">Choose referrer</option>
            {row.referrers.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <button>Recheck partner match</button>
    </form>
  );
}
export function CustomerPartnerPanel({ provider, local }: { provider: string; local: boolean }) {
  const [view, data] = useState<View | null>(null),
    [key, show] = useState(''),
    [err, fail] = useState(''),
    [status, notice] = useState(''),
    [busy, lock] = useState(false);
  const [ref, edit] = useState(blank),
    [mail, pick] = useState(''),
    [hatch, setHatch] = useState({
      eventId: '',
      email: '',
      body: '',
      direction: 'inbound',
      channel: 'sms',
      occurredAt: '',
    });
  const loyal = provider === 'loyalas',
    h = provider === 'hatch';
  async function load() {
    const out = await graph<{ customerPartnerWorkspace: View }>(
      'query($p:String!){customerPartnerWorkspace(provider:$p)}',
      { p: provider },
    );
    data(out.customerPartnerWorkspace);
  }
  useEffect(() => {
    load().catch((e) => fail(message(e)));
  }, [provider]);
  async function act(fn: () => Promise<unknown>, msg: string) {
    fail('');
    notice('');
    lock(true);
    try {
      await fn();
      await load();
      notice(msg);
    } catch (e) {
      fail(message(e));
    } finally {
      lock(false);
    }
  }
  async function toggle(enable: boolean, rotate = false) {
    return act(
      async () => {
        const r = await graph<{ setCustomerPartner: { callbackKey: string | null } }>(
          'mutation($p:String!,$on:Boolean!,$r:Boolean!){setCustomerPartner(provider:$p,enabled:$on,rotate:$r)}',
          { p: provider, on: enable, r: rotate },
        );
        show(r.setCustomerPartner.callbackKey ?? '');
      },
      enable ? 'Integration enabled.' : 'Integration paused.',
    );
  }
  return (
    <section className="panel">
      <h2>
        {h ? 'Contact and message synchronization' : loyal ? 'Referral intake' : 'Completed visit reviews'}
      </h2>
      <Alert>{err}</Alert>
      {status && <p role="status">{status}</p>}
      <p>
        {h
          ? 'Sync client contacts to Hatch. Configure separate New Communication Inbound and Outbound Zaps to post SMS and email history.'
          : loyal
            ? 'Review forwarded LoyalAs notifications or accept referrals from an authorized partner bridge. Partner credit is recorded as a note.'
            : 'Completed visits qualify on the next hourly check. Each client can receive a review request once every two calendar months.'}
      </p>
      <button disabled={!view || busy} onClick={() => void toggle(!view?.enabled)}>
        {view?.enabled ? 'Pause integration' : 'Enable integration'}
      </button>
      {view?.enabled && (
        <>
          {(h || loyal) && (
            <>
              <label>
                Event callback URL
                <input readOnly value={view.callback} />
              </label>
              <button disabled={busy} onClick={() => void toggle(true, true)}>
                Rotate callback credential
              </button>
              {key && (
                <label>
                  New callback credential
                  <input readOnly value={key} />
                </label>
              )}
            </>
          )}
          {h && (
            <>
              <button
                disabled={busy}
                onClick={() =>
                  void act(
                    () =>
                      graph('mutation($id:ID!){syncHatchContacts(commandId:$id)}', { id: crypto.randomUUID() }),
                    'Current contacts queued.',
                  )
                }
              >
                Sync current contacts
              </button>
              {local && (
                <form
                  className="form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void act(
                      () =>
                        graph(
                          'mutation($i:Answers!){simulateCustomerPartnerEvent(provider:"hatch",input:$i)}',
                          { i: { ...hatch, occurredAt: new Date(hatch.occurredAt).toISOString() } },
                        ),
                      'Simulator communication received.',
                    );
                  }}
                >
                  <h3>Simulate a communication</h3>
                  <label>
                    Partner message ID
                    <input
                      required
                      value={hatch.eventId}
                      onChange={(e) => setHatch({ ...hatch, eventId: e.target.value })}
                    />
                  </label>
                  <label>
                    Contact email
                    <input
                      required
                      type="email"
                      value={hatch.email}
                      onChange={(e) => setHatch({ ...hatch, email: e.target.value })}
                    />
                  </label>
                  <label>
                    Direction
                    <select
                      value={hatch.direction}
                      onChange={(e) => setHatch({ ...hatch, direction: e.target.value })}
                    >
                      <option value="inbound">Inbound</option>
                      <option value="outbound">Outbound</option>
                    </select>
                  </label>
                  <label>
                    Message time
                    <input
                      type="datetime-local"
                      required
                      value={hatch.occurredAt}
                      onChange={(e) => setHatch({ ...hatch, occurredAt: e.target.value })}
                    />
                  </label>
                  <label>
                    Channel
                    <select
                      value={hatch.channel}
                      onChange={(e) => setHatch({ ...hatch, channel: e.target.value })}
                    >
                      <option value="sms">SMS</option>
                      <option value="email">Email</option>
                    </select>
                  </label>
                  <label>
                    Message text
                    <textarea
                      required
                      value={hatch.body}
                      onChange={(e) => setHatch({ ...hatch, body: e.target.value })}
                    />
                  </label>
                  <button disabled={busy}>Deliver simulated message</button>
                </form>
              )}
            </>
          )}
          {loyal && (
            <>
              <label>
                Postmark inbound HTTPS endpoint
                <input readOnly value={view.postmark ?? ''} />
              </label>
              {view.mailbox && (
                <p>
                  Forward notifications to <code>{view.mailbox}</code>.
                </p>
              )}
              <form
                className="form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void act(async () => {
                    await graph('mutation($i:Answers!,$m:ID){importLoyalAsReferral(input:$i,mailId:$m)}', {
                      i: ref,
                      m: mail || null,
                    });
                    edit(blank);
                    pick('');
                  }, 'Referral recorded for review.');
                }}
              >
                <h3>Review a referral</h3>
                {view.inbound.some((r) => r.kind === 'email' && r.status === 'review') && (
                  <label>
                    Original notification
                    <select value={mail} onChange={(e) => pick(e.target.value)}>
                      <option value="">Enter partner details</option>
                      {view.inbound
                        .filter((r) => r.kind === 'email' && r.status === 'review')
                        .map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.reference}
                          </option>
                        ))}
                    </select>
                  </label>
                )}
                {mail && (
                  <pre style={{ whiteSpace: 'pre-wrap' }}>
                    {view.inbound.find((r) => r.id === mail)?.mailBody}
                  </pre>
                )}
                {(Object.keys(labels) as (keyof typeof blank)[]).map((k) => (
                  <label key={k}>
                    {labels[k]}
                    <input
                      required={!['phone', 'credit'].includes(k)}
                      type={k.toLowerCase().includes('email') ? 'email' : 'text'}
                      value={ref[k]}
                      onChange={(e) => edit({ ...ref, [k]: e.target.value })}
                    />
                  </label>
                ))}
                <button disabled={busy}>Record referral</button>
              </form>
            </>
          )}
          <h3>Activity</h3>
          <button disabled={busy} onClick={() => void load().catch((e) => fail(message(e)))}>
            Refresh activity
          </button>
          {view.jobs.map((j) => (
            <p key={j.id}>
              {j.topic} · {j.state}
              {j.detail ? ' · ' + j.detail : ''}
            </p>
          ))}
          {view.inbound.map((r) => (
            <div key={r.id}>
              <p>
                {r.reference} · {r.status}
                {r.clientId && (
                  <>
                    {' '}
                    · <a href={'/clients/' + r.clientId}>Client record</a>
                  </>
                )}
                {r.referrerId && (
                  <>
                    {' '}
                    · <a href={'/clients/' + r.referrerId}>Referring client</a>
                  </>
                )}
                {r.requestId && (
                  <>
                    {' '}
                    · <a href={'/requests/' + r.requestId}>Service request</a>
                  </>
                )}
              </p>
              {r.status === 'review' && r.kind !== 'email' && (
                <MatchIncoming
                  provider={provider}
                  row={r}
                  onMatch={(client, referrer) =>
                    void act(
                      () =>
                        graph(
                          'mutation($p:String!,$e:ID!,$c:ID,$r:ID){matchCustomerPartnerEvent(provider:$p,eventId:$e,clientId:$c,referrerId:$r)}',
                          { p: provider, e: r.id, c: client, r: referrer },
                        ),
                      'Partner match checked.',
                    )
                  }
                />
              )}
            </div>
          ))}
        </>
      )}
    </section>
  );
}
