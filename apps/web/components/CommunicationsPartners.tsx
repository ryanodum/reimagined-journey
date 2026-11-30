'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { graph, message } from '../lib/staff';
type Audience = {
  lists: { id: string; name: string }[];
  synced: { audience: string; subscribers: number; suppressed: number; lastSync: string }[];
};
type Call = {
  callId: string;
  requestId?: string;
  clientId?: string;
  summary: string;
  transcript: string;
  direction: string;
  from?: string;
  to?: string;
};
export function CommunicationsPartner({
  provider,
  simulator,
}: {
  provider: 'mailchimp' | 'quo';
  simulator: boolean;
}) {
  const [audience, setAudience] = useState<Audience | null>(null),
    [calls, setCalls] = useState<Call[]>([]),
    [pending, setPending] = useState(false),
    [err, setErr] = useState(''),
    [msg, setMsg] = useState('');
  const load = useCallback(async () => {
    if (provider === 'mailchimp')
      setAudience((await graph<{ mailchimpAudiences: Audience }>('{mailchimpAudiences}')).mailchimpAudiences);
    else setCalls((await graph<{ quoRecentCalls: Call[] }>('{quoRecentCalls}')).quoRecentCalls);
  }, [provider]);
  useEffect(() => {
    load().catch((e) => setErr(message(e)));
  }, [load]);
  async function act(fn: () => Promise<unknown>, text: string) {
    setPending(true);
    setErr('');
    try {
      await fn();
      await load();
      setMsg(text);
    } catch (e) {
      setErr(message(e));
    } finally {
      setPending(false);
    }
  }
  const data = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    return Object.fromEntries(new FormData(e.currentTarget));
  };
  return (
    <section className="panel">
      <h2>{provider === 'quo' ? 'Call activity' : 'Contact audiences'}</h2>
      {err && <p role="alert">{err}</p>}
      {msg && <p role="status">{msg}</p>}
      {provider === 'mailchimp' && audience && (
        <>
          <form
            className="form"
            onSubmit={(e) => {
              const f = data(e);
              void act(
                () =>
                  graph('mutation($i:MailAudienceInput!){syncMailchimpAudience(input:$i)}', {
                    i: { audience: f.audience, commandId: crypto.randomUUID() },
                  }),
                'Audience sync queued. Updates continue hourly while connected.',
              );
            }}
          >
            <label>
              Mailchimp audience
              <select name="audience" required>
                {audience.lists.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
            <button className="primary" disabled={pending || !audience.lists.length}>
              Sync consenting contacts
            </button>
          </form>
          <p>
            Only marketing-opted-in contacts are added. Previously synced contacts are unsubscribed when local
            permission is withdrawn.
          </p>
          {audience.synced.map((a) => (
            <p key={a.audience}>
              {a.audience} · {a.subscribers} active · {a.suppressed} suppressed ·{' '}
              {new Date(a.lastSync).toLocaleString()}
            </p>
          ))}
        </>
      )}
      {provider === 'quo' && (
        <>
          <form
            className="form"
            onSubmit={(e) => {
              const f = data(e);
              void act(
                () => graph('mutation($id:String!){syncQuoCall(callId:$id)}', { id: f.id }),
                'Call synchronized.',
              );
            }}
          >
            <label>
              Quo call ID
              <input name="id" required />
            </label>
            <button disabled={pending}>Sync call</button>
          </form>
          {simulator && (
            <details>
              <summary>Simulate a Quo call event</summary>
              <form
                className="form"
                onSubmit={(e) => {
                  const f = data(e);
                  void act(
                    () =>
                      graph('mutation($i:PartnerSimInput!){simulatePartnerEvent(input:$i)}', {
                        i: { provider: 'quo', inputs: { ...f, eventId: crypto.randomUUID() } },
                      }),
                    'Signed Quo event received.',
                  );
                }}
              >
                <label>
                  Call reference
                  <input required name="callId" />
                </label>
                <label>
                  Event
                  <select name="kind">
                    <option value="call.completed">Incoming call</option>
                    <option value="call.summary.completed">Call summary</option>
                    <option value="call.transcript.completed">Transcript</option>
                  </select>
                </label>
                <label>
                  Caller number
                  <input name="phone" type="tel" placeholder="+12065550100" />
                </label>
                <label>
                  Summary or transcript
                  <textarea name="text" />
                </label>
                <button disabled={pending}>Deliver call event</button>
              </form>
            </details>
          )}
          {calls.map((call) => (
            <article key={call.callId}>
              <h3>{call.from || call.to || call.callId}</h3>
              <p>
                {call.direction} · {call.callId}
              </p>
              <p>{call.summary}</p>
              {call.transcript && (
                <details>
                  <summary>Transcript</summary>
                  <p>{call.transcript}</p>
                </details>
              )}
              {call.requestId && <Link href={'/requests/' + call.requestId}>Open request</Link>}
            </article>
          ))}
        </>
      )}
      <button className="button" disabled={pending} onClick={() => act(load, 'Activity refreshed.')}>
        Refresh activity
      </button>
    </section>
  );
}
export function QuoDialer({ clientId }: { clientId: string }) {
  const [methods, setMethods] = useState<{ id: string; name: string }[]>([]),
    [draft, setDraft] = useState<{ uri: string; name: string; simulator: boolean; methodId: string } | null>(
      null,
    ),
    [err, setErr] = useState(''),
    [result, setResult] = useState('');
  useEffect(() => {
    graph<{
      clientDetail: {
        contacts: { displayName: string; methods: { id: string; kind: string; value: string }[] }[];
      };
    }>('query($id:ID!){clientDetail(clientId:$id){contacts{displayName methods{id kind value}}}}', {
      id: clientId,
    })
      .then((v) =>
        setMethods(
          v.clientDetail.contacts.flatMap((c) =>
            c.methods
              .filter((m) => m.kind === 'phone')
              .map((m) => ({ id: m.id, name: c.displayName + ' · ' + m.value })),
          ),
        ),
      )
      .catch((e) => setErr(message(e)));
  }, [clientId]);
  return (
    <section className="panel">
      <Link href={'/clients/' + clientId}>← Customer</Link>
      <h1>Call from Quo</h1>
      {err && <p role="alert">{err}</p>}
      {result && <p role="status">{result}</p>}
      <form
        className="form"
        onSubmit={async (e) => {
          e.preventDefault();
          setErr('');
          setDraft(null);
          const methodId = String(new FormData(e.currentTarget).get('method'));
          try {
            const d = (
              await graph<{ startQuoCall: { uri: string; name: string; simulator: boolean } }>(
                'mutation($i:QuoDialInput!){startQuoCall(input:$i)}',
                { i: { clientId, methodId } },
              )
            ).startQuoCall;
            setDraft({ ...d, methodId });
          } catch (e) {
            setErr(message(e));
          }
        }}
      >
        <label>
          Customer phone
          <select name="method" required>
            {methods.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
        <button className="primary" disabled={!methods.length}>
          Prepare call
        </button>
      </form>
      {draft &&
        (draft.simulator ? (
          <button
            onClick={async () => {
              try {
                await graph(
                  'mutation($c:ID!,$m:ID!,$k:ID!){confirmSimulatedQuoCall(clientId:$c,methodId:$m,commandId:$k)}',
                  { c: clientId, m: draft.methodId, k: crypto.randomUUID() },
                );
                setDraft(null);
                setResult('Simulated outbound call recorded.');
              } catch (e) {
                setErr(message(e));
              }
            }}
          >
            Call {draft.name} in simulator
          </button>
        ) : (
          <>
            <p>Set Quo as your default calling application to open its dialer.</p>
            <a className="button" href={draft.uri}>
              Open dialer for {draft.name}
            </a>
          </>
        ))}
    </section>
  );
}
