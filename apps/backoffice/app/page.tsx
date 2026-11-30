'use client';
import { useEffect, useState } from 'react';
import Books from '../../../packages/ui/src/books/Books';
async function call(path: string, body?: unknown) {
  const r = await fetch('/api/books/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
  });
  const j = await r.json();
  if (!r.ok) throw Error(j.error?.message ?? 'The request did not complete.');
  return j;
}
type Case = { id: string; business: string; name: string };
export default function Backoffice() {
  const [cases, setCases] = useState<Case[] | null>(null),
    [chosen, setChosen] = useState(''),
    [err, setErr] = useState(''),
    [ready, setReady] = useState(false),
    [busy, setBusy] = useState(false);
  async function list() {
    const rows: Case[] = await call('cases');
    setCases(rows);
    if (rows.length === 1) setChosen(rows[0].id);
  }
  useEffect(() => {
    list()
      .catch(() => setCases(null))
      .finally(() => setReady(true));
  }, []);
  if (!ready)
    return (
      <main className="operator">
        <p role="status">Loading assigned cases…</p>
      </main>
    );
  return (
    <main className="operator">
      <header className="op-top">
        <strong>Fieldwork</strong>
        <span>Managed bookkeeping</span>
        {cases && (
          <button
            onClick={async () => {
              await call('logout', {});
              setCases(null);
              setChosen('');
            }}
          >
            Sign out
          </button>
        )}
      </header>
      {!cases ? (
        <form
          className="op-login"
          onSubmit={async (e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            setErr('');
            setBusy(true);
            try {
              await call('login', { email: f.get('email'), password: f.get('password') });
              await list();
            } catch (x) {
              setErr((x as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          <h1>Bookkeeper sign in</h1>
          <label>
            Work email
            <input name="email" type="email" required autoComplete="username" />
          </label>
          <label>
            Password
            <input name="password" type="password" required autoComplete="current-password" />
          </label>
          <button disabled={busy}>Sign in</button>
          {err && <p role="alert">{err}</p>}
        </form>
      ) : (
        <>
          {cases.length > 1 && (
            <label className="case-select">
              Assigned business
              <select value={chosen} onChange={(e) => setChosen(e.target.value)}>
                <option value="">Select a case</option>
                {cases.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.business}
                  </option>
                ))}
              </select>
            </label>
          )}
          {chosen ? (
            <Books
              key={chosen}
              operator
              read={() => call('cases/' + chosen)}
              send={(operation, body) => call('cases/' + chosen + '/' + operation, body)}
            />
          ) : !cases.length ? (
            <p>No active assigned engagements.</p>
          ) : null}
        </>
      )}
    </main>
  );
}
