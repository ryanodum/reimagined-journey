'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { graph, message } from '../lib/staff';
import { Alert, Feedback } from './ui';

type Connection = {
  id: string;
  account: string;
  provider: string;
  profile: string;
  country: string;
  legacyMigratedAt: string | null;
};
export default function QuickBooksMigration() {
  const [connections, setConnections] = useState<Connection[]>([]);
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(true);
  async function load() {
    const { accountingWorkspace } = await graph<{ accountingWorkspace: { connections: Connection[] } }>(
      '{accountingWorkspace}',
    );
    setConnections(
      accountingWorkspace.connections.filter(
        (c) => c.provider === 'qbo' && (c.profile === 'legacy' || c.legacyMigratedAt),
      ),
    );
  }
  useEffect(() => {
    load()
      .catch((e) => setError(message(e)))
      .finally(() => setBusy(false));
  }, []);
  async function migrate(id: string) {
    setBusy(true);
    setError('');
    try {
      await graph('mutation($id:ID!){migrateLegacyQuickBooks(connectionId:$id)}', { id });
      await load();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="wf-page">
      <Link href="/settings/accounting">Accounting connections</Link>
      <h1>QuickBooks migration</h1>
      <Alert>{error}</Alert>
      {!busy && !error && !connections.length && <p>No legacy QuickBooks connection is available.</p>}
      {connections.map((c) => (
        <section key={c.id} className="wf-card">
          <h2>{c.account}</h2>
          {c.legacyMigratedAt ? (
            <Feedback>Current sync is active. Existing records and mappings were retained.</Feedback>
          ) : (
            <>
              <p>
                Switch this connection to current one-way sync. Queued changes keep their order and previously
                matched records keep their QuickBooks IDs.
              </p>
              {['US', 'CA'].includes(c.country) ? (
                <button disabled={busy} onClick={() => migrate(c.id)}>
                  Switch to current sync
                </button>
              ) : (
                <p>
                  This connection uses legacy sync in {c.country}. Migration is available for US and Canadian
                  connections.
                </p>
              )}
            </>
          )}
        </section>
      ))}
    </section>
  );
}
