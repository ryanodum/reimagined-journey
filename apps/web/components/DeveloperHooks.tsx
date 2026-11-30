'use client';
import { useState, useEffect, useCallback } from 'react';
import { graph, message } from '../lib/staff';
import { Alert } from './ui';
type RecordEvent = {
  id: string;
  topic: string;
  mode: string;
  enabled: boolean;
  deliveries: { id: string; status: string; attempt: number; eventId: string }[];
};
export function DeveloperHooks({ grants }: { grants: { id: string; name: string }[] }) {
  const [rows, setRows] = useState<RecordEvent[]>([]),
    [busy, setBusy] = useState(false),
    [error, fail] = useState(''),
    [secret, show] = useState(''),
    [topic, choose] = useState('request.submitted'),
    [grant, grantTo] = useState(''),
    [mode, setMode] = useState('simulator'),
    [endpoint, setEndpoint] = useState('');
  const load = useCallback(async () => {
    const v = await graph<{ developerHooks: RecordEvent[] }>('{developerHooks}');
    setRows(v.developerHooks);
  }, []);
  useEffect(() => {
    load().catch((e) => fail(message(e)));
  }, [load]);
  const act = async (f: () => Promise<void>) => {
    setBusy(true);
    fail('');
    try {
      await f();
      await load();
    } catch (e) {
      fail(message(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="ab-card">
      <h2>Event webhooks</h2>
      <Alert>{error}</Alert>
      {!grants.length ? (
        <p>Authorize an application with webhook management and access to its event records.</p>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void act(async () => {
              const r = await graph<{ subscribeWebhook: { secret: string } }>(
                'mutation($i:DeveloperHookInput!){subscribeWebhook(input:$i)}',
                {
                  i: {
                    grantId: grant || grants[0].id,
                    topic,
                    mode,
                    endpoint: mode === 'production' ? endpoint : undefined,
                  },
                },
              );
              show(r.subscribeWebhook.secret);
            });
          }}
        >
          <label>
            Application
            <select
              aria-label="Subscribed application"
              value={grant || grants[0].id}
              onChange={(e) => grantTo(e.target.value)}
            >
              {grants.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Event
            <select aria-label="Event topic" value={topic} onChange={(e) => choose(e.target.value)}>
              {[
                'request.submitted',
                'quote.issued',
                'quote.change_requested',
                'quote.approved',
                'quote.archived',
                'job.created',
                'job.closed',
                'invoice.issued',
              ].map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </label>
          <label>
            Destination
            <select aria-label="Callback destination" value={mode} onChange={(e) => setMode(e.target.value)}>
              <option value="simulator">Local simulator</option>
              <option value="production">Registered HTTPS endpoint</option>
            </select>
          </label>
          {mode === 'production' && (
            <label>
              HTTPS endpoint
              <input type="url" required value={endpoint} onChange={(e) => setEndpoint(e.target.value)} />
            </label>
          )}
          <button disabled={busy}>Subscribe</button>
        </form>
      )}
      {secret && (
        <label>
          Signing key · shown once
          <input readOnly value={secret} />
          <button onClick={() => show('')}>Hide key</button>
        </label>
      )}
      {rows.map((r) => (
        <details key={r.id}>
          <summary>
            {r.topic} · {r.enabled ? r.mode : 'Disabled'}
          </summary>
          <button
            disabled={!r.enabled || busy}
            onClick={() =>
              void act(async () => {
                await graph('mutation($id:ID!){disableWebhook(id:$id)}', { id: r.id });
              })
            }
          >
            Disable subscription
          </button>
          {r.deliveries.map((d) => (
            <p key={d.id}>
              {d.eventId} · {d.status} · {d.attempt} attempts{' '}
              {d.status === 'dead' && (
                <button
                  onClick={() =>
                    void act(async () => {
                      await graph('mutation($id:ID!){retryWebhook(id:$id)}', { id: d.id });
                    })
                  }
                >
                  Retry delivery
                </button>
              )}
            </p>
          ))}
        </details>
      ))}
      <button disabled={busy} onClick={() => void act(load)}>
        Refresh deliveries
      </button>
    </section>
  );
}
