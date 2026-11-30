'use client';
import { useState } from 'react';
import { graph, message } from '../lib/staff';
export function BookConsent({ simulation }: { simulation: boolean }) {
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [organization, setOrganization] = useState('');
  async function confirm() {
    setBusy(true);
    setError('');
    try {
      const q = new URLSearchParams(window.location.search),
        state = q.get('state');
      if (!state) throw new Error('Authorization state is missing. Restart from Accounting connections.');
      const code = simulation
        ? (
            await graph<{ authorizeAccountingSimulator: { code: string } }>(
              'mutation($state:String!){authorizeAccountingSimulator(state:$state)}',
              { state },
            )
          ).authorizeAccountingSimulator.code
        : q.get('code');
      if (!code) throw new Error('The accounting provider did not authorize this connection.');
      await graph('mutation($input:AccountingFinishInput!){completeAccountingConnection(input:$input)}', {
        input: { state, code, accountRef: q.get('realmId') || organization || null },
      });
      window.location.replace('/settings/accounting');
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  }
  return (
    <section className="terminal-settings">
      <h1>{simulation ? 'Authorize sandbox books' : 'Finish accounting connection'}</h1>
      <p>
        Authorize this workspace to send customers, sales and payment records to your accounting organization.
      </p>
      {!simulation && (
        <label>
          Xero organization ID, if you authorized several
          <input value={organization} onChange={(e) => setOrganization(e.target.value)} />
        </label>
      )}
      {error && <p role="alert">{error}</p>}
      <button className="primary" disabled={busy} onClick={() => void confirm()}>
        Authorize connection
      </button>{' '}
      <a href="/settings/accounting">Cancel</a>
    </section>
  );
}
