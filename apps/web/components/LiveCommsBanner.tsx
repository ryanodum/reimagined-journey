'use client';
import { useWebLocale } from './WebLocale';
import { useEffect, useState } from 'react';
import { browserPhone, closePhone, prepareAnswer, cancelRequestedAnswer } from './browser-phone';
import type { Screen } from './VoipPanel';
import { graph, message } from '../lib/staff';
export function LiveCommsBanner({ onUnread }: { onUnread: (n: number) => void }) {
  const { t } = useWebLocale();
  const [screen, setScreen] = useState<Screen | null>(null),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [clients, setClients] = useState<{ id: string; displayName: string }[]>([]),
    [search, setSearch] = useState('');
  const [reconnecting, setReconnecting] = useState(false);
  useEffect(() => {
    let events: EventSource,
      retry: ReturnType<typeof setTimeout>,
      attempts = 0,
      closed = false;
    let probe: AbortController | undefined;
    function connect() {
      events = new EventSource('/api/events/stream');
      events.onopen = () => {
        if (attempts) window.dispatchEvent(new Event('workspace-schedule'));
        attempts = 0;
        setReconnecting(false);
      };
      events.addEventListener('schedule', () => window.dispatchEvent(new Event('workspace-schedule')));
      events.addEventListener('call', (e) => {
        setScreen(JSON.parse(e.data));
        window.dispatchEvent(new Event('workspace-call'));
      });
      events.addEventListener('sms', (e) => {
        onUnread(JSON.parse(e.data).unread);
        window.dispatchEvent(new Event('workspace-sms'));
      });
      events.onerror = () => {
        events.close();
        setScreen(null);
        setReconnecting(true);
        const delay = Math.min(30000, 1000 * 2 ** Math.min(attempts++, 5)) * (0.75 + Math.random() / 2);
        retry = setTimeout(async () => {
          probe = new AbortController();
          const timeout = setTimeout(() => probe?.abort(), 15000);
          const status = await fetch('/api/events/stream', {
            method: 'HEAD',
            cache: 'no-store',
            signal: probe.signal,
          })
            .then((r) => r.status)
            .catch(() => 0)
            .finally(() => clearTimeout(timeout));
          if (closed) return;
          if (status === 401 || status === 403) {
            setReconnecting(false);
            onUnread(0);
            return;
          }
          connect();
        }, delay);
      };
    }
    connect();
    return () => {
      closed = true;
      clearTimeout(retry);
      probe?.abort();
      events.close();
      closePhone();
    };
  }, [onUnread]);
  const unknown = screen && !screen.client ? screen.call.id : null;
  useEffect(() => {
    if (!unknown) return;
    let live = true;
    graph<{ clientDirectory: { id: string; displayName: string }[] }>(
      'query($s:String){clientDirectory(search:$s,limit:30){id displayName}}',
      { s: search },
    )
      .then((v) => {
        if (live) setClients(v.clientDirectory);
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [unknown, search]);
  if (!screen) return reconnecting ? <aside role="status">{t('Reconnecting…')}</aside> : null;
  const { call, client, jobs, quotes, unpaid } = screen;
  async function act(name: string, extra: Record<string, string> = {}) {
    setBusy(true);
    setError('');
    try {
      const phone = browserPhone();
      if (name === 'answerVoipCall' && (await prepareAnswer(call.id))) return;
      if (name === 'declineVoipCall') {
        cancelRequestedAnswer(call.id);
        if (phone.offered && phone.call?.customParameters.get('callId') === call.id) phone.call.reject();
      }
      const type = name === 'linkVoipCaller' ? 'LinkVoipCallerInput' : 'CallActionInput';
      await graph('mutation($i:' + type + '!){' + name + '(input:$i){id}}', {
        i: { callId: call.id, ...extra },
      });
    } catch (e) {
      if (name === 'answerVoipCall') cancelRequestedAnswer(call.id);
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <aside role="status" className="panel">
      <h2>
        {t('Incoming call ·')}{' '}
        {client ? <a href={'/clients/' + client.id}>{client.display_name}</a> : t('Unknown caller')}
      </h2>
      <p>
        {call.from_e164} {screen.contact?.display_name}
      </p>
      {jobs.map((j) => (
        <a key={j.id} href={'/jobs/' + j.id}>
          {j.title}{' '}
        </a>
      ))}{' '}
      {quotes.map((q) => (
        <a key={q.id} href={'/quotes/' + q.id}>
          {t('Quote')} {q.quote_number}{' '}
        </a>
      ))}
      {screen.canReadBalance && (
        <p>
          {t('Outstanding balance')}{' '}
          {unpaid
            .map((v) =>
              new Intl.NumberFormat(undefined, { style: 'currency', currency: v.currency }).format(
                Number(v.amount_minor) /
                  10 **
                    (new Intl.NumberFormat(undefined, {
                      style: 'currency',
                      currency: v.currency,
                    }).resolvedOptions().maximumFractionDigits ?? 2),
              ),
            )
            .join(', ') || '0'}
        </p>
      )}
      <button disabled={busy} onClick={() => void act('answerVoipCall')}>
        {t('Answer')}
      </button>{' '}
      <button disabled={busy} onClick={() => void act('declineVoipCall')}>
        {t('Decline')}
      </button>
      {!client && (
        <details>
          <summary>{t('Identify caller')}</summary>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void act('linkVoipCaller', {
                name: String(new FormData(e.currentTarget).get('name')),
                commandId: crypto.randomUUID(),
              });
            }}
          >
            <label>
              {t('Client name')} <input name="name" required maxLength={240} />
            </label>
            <button disabled={busy}>{t('Create client')}</button>
          </form>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void act('linkVoipCaller', {
                clientId: String(new FormData(e.currentTarget).get('client')),
                commandId: crypto.randomUUID(),
              });
            }}
          >
            <label>
              {t('Find existing client')} <input value={search} onChange={(e) => setSearch(e.target.value)} />
            </label>
            <select required name="client" aria-label={t('Existing client')} defaultValue="">
              <option value="">{t('Choose a client')}</option>
              {clients.map((c) => (
                <option value={c.id} key={c.id}>
                  {c.displayName}
                </option>
              ))}
            </select>
            <button disabled={busy}>{t('Link to existing client')}</button>
          </form>
        </details>
      )}
      {error && <p role="alert">{error}</p>}
    </aside>
  );
}
