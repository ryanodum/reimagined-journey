'use client';
import { useState } from 'react';
import { BookingForm } from './booking-form';
import type { PublishedForm, Receipt } from './model';
export function SiteChat({ host, forms }: { host: string; forms: { name: string; token: string }[] }) {
  const [open, setOpen] = useState(false),
    [secret, setSecret] = useState(''),
    [turns, setTurns] = useState<{ role: string; text: string }[]>([]),
    [text, setText] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [completed, setCompleted] = useState(false),
    [form, setForm] = useState<{ token: string; definition: PublishedForm } | null>(null);
  const base = '/api/site/' + encodeURIComponent(host);
  async function call<T>(op: string, body: unknown, credential = secret): Promise<T> {
    const res = await fetch(base + '/' + op, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(credential ? { authorization: 'Bearer ' + credential } : {})
        },
        body: JSON.stringify(body)
      }),
      value = await res.json();
    if (!res.ok) {
      const message=value.error?.message ?? value.error ?? 'Website service unavailable.';
      if (credential && /start a new (website )?conversation|session expired/i.test(message)) setCompleted(true);
      throw Error(message);
    }
    return value;
  }
  async function start(fresh = false) {
    setOpen(true);
    if (secret && !fresh) return;
    setBusy(true);
    try {
      setSecret((await call<{ token: string }>('chat', {})).token);
      setError('');
      if (fresh) {
        setTurns([]);
        setCompleted(false);
        setForm(null);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <aside className="site-chat">
      {!open ? (
        <button className="site-action" onClick={() => start()}>
          Ask a question
        </button>
      ) : (
        <div role="dialog" aria-label="Website chat">
          <header>
            <h2>How can we help?</h2>
            <button onClick={() => setOpen(false)} aria-label="Close chat">
              ×
            </button>
          </header>
          <p>Hi! I’m the AI assistant. I can answer questions about our services and help you book.</p>
          {error && <p role="alert">{error}</p>}
          <div aria-live="polite">
            {turns.map((turn, n) => (
              <p key={n}>
                <strong>{turn.role}</strong> {turn.text}
              </p>
            ))}
            {busy && <p role="status">{secret ? 'Assistant is typing…' : 'Connecting…'}</p>}
          </div>
          {completed ? (
            <button disabled={busy} onClick={() => start(true)}>
              Start a new conversation
            </button>
          ) : (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const question = text.trim();
                if (!question) return;
                setBusy(true);
                setError('');
                try {
                  const reply = await call<{ text: string }>('chat/messages', {
                    commandId: crypto.randomUUID(),
                    text: question
                  });
                  setTurns((v) => [
                    ...v,
                    { role: 'You', text: question },
                    { role: 'Receptionist', text: reply.text }
                  ]);
                  setText('');
                } catch (err) {
                  setError((err as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              <label>
                Message
                <input maxLength={800} value={text} onChange={(e) => setText(e.target.value)} />
              </label>
              <button disabled={busy || !secret || !text.trim()}>Send</button>
            </form>
          )}
          {!completed &&
            forms.map((f) => (
              <button
                key={f.token}
                disabled={busy || !secret}
                onClick={async () => {
                  setError('');
                  try {
                    const res = await fetch(base + '/forms/' + encodeURIComponent(f.token));
                    if (!res.ok) throw Error('Form unavailable.');
                    setForm({ token: f.token, definition: await res.json() });
                  } catch (e) {
                    setError((e as Error).message);
                  }
                }}
              >
                {f.name}
              </button>
            ))}
          {form && (
            <BookingForm
              token={form.token}
              definition={form.definition}
              utm={{ source: 'website', medium: 'chat' }}
              submitRequest={async (data) => {
                const result = await call<Receipt>(
                  'chat/forms/' + encodeURIComponent(form.token) + '/requests',
                  data
                );
                setCompleted(true);
                return result;
              }}
            />
          )}
        </div>
      )}
    </aside>
  );
}
