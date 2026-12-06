'use client';
import { useRef, useState } from 'react';
import { StaffGraphError } from '../../lib/staff';

// A confirmed command and its follow-up query have separate outcomes.
// Recovery repeats only the query, even when the last known balances are stale.
export function useFinancialRefresh(query: () => Promise<void>) {
  const [failure, setFailure] = useState<'read' | 'workspace' | null>(null);
  const [loading, setLoading] = useState(false);
  const inflight = useRef(false);
  async function refresh() {
    if (inflight.current) return;
    inflight.current = true;
    setLoading(true);
    try {
      await query();
      setFailure(null);
    } catch (err) {
      setFailure(err instanceof StaffGraphError && err.code === 'WORKSPACE_CHANGED' ? 'workspace' : 'read');
    } finally {
      inflight.current = false;
      setLoading(false);
    }
  }
  return {
    refresh,
    stale: failure !== null,
    recovery: failure && (
      <div>
        <p role="alert">{failure === 'workspace' ? 'The signed-in workspace changed.' : 'The latest financial activity could not be loaded.'}</p>
        {failure === 'workspace'
          ? <button type="button" onClick={() => window.location.reload()}>Reload workspace</button>
          : <button type="button" disabled={loading} onClick={refresh}>Refresh financial activity</button>}
      </div>
    ),
  };
}
