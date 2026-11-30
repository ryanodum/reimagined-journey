'use client';
import {OriginalSeatPermissions} from '../../../components/OriginalSeatPermissions';
import { useEffect, useState } from 'react';
import { graph, message, staffPost } from '../../../lib/staff';
export default function Accounts() {
  const [challenge, setChallenge] = useState<{ handle: string; maskedPhone: string } | null>(null),
    [code, setCode] = useState('');
  const [rows, setRows] = useState<{ id: string; name: string; role: string }[]>([]),
    [err, setError] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    void graph<{ linkedBusinessAccounts: typeof rows }>('{linkedBusinessAccounts{id name role}}')
      .then((x) => setRows(x.linkedBusinessAccounts))
      .catch((e) => setError(message(e)));
  }, []);
  async function change(tenantId: string) {
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/staff/switchLocation', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tenantId }),
      });
      if (!res.ok) throw new Error('The requested location is no longer available.');
      if (res.status === 202) {
        setChallenge(await res.json());
        setBusy(false);
        return;
      }
      window.location.assign('/clients');
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  }
  return (
    <main>
      <header className="pagehead">
        <h1>Business accounts</h1>
      </header>
      <section className="panel">
        {challenge && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              try {
                await staffPost('confirmLogin', { handle: challenge.handle, code });
                location.assign('/clients');
              } catch (e) {
                setError(message(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            <label>
              Verification code sent to {challenge.maskedPhone}
              <input required pattern="[0-9]{6}" value={code} onChange={(e) => setCode(e.target.value)} />
            </label>
            <button disabled={busy}>Verify location switch</button>
          </form>
        )}
        {err && <p role="alert">{err}</p>}
        {rows.length === 0 && !err && <p>No linked accounts are available.</p>}
        {rows.map((r) => (
          <div key={r.id} className="detail-row">
            <div>
              <strong>{r.name}</strong>
              <p>{r.role.replaceAll('_', ' ')}</p>
            </div>
            <button className="secondary" disabled={busy} onClick={() => void change(r.id)}>
              Open {r.name}
            </button>
          </div>
        ))}
      </section>
    <OriginalSeatPermissions/>
    </main>
  );
}
