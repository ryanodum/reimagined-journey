'use client';
import { useState } from 'react';
import { hubApi, errorText, type Overview } from './model';
interface Details {
  simulation: boolean;
  id: string;
  state: string;
  amountMinor: string;
  href: string | null;
  completeBy: string | null;
}
export default function ConsumerFunding({ loans }: { loans: NonNullable<Overview['consumerFinancing']> }) {
  const [selected, setSelected] = useState<Details>(),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  async function open(id: string) {
    setBusy(true);
    setError('');
    try {
      setSelected(await hubApi<Details>('financing?id=' + id));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function confirm() {
    if (!selected) return;
    setBusy(true);
    setError('');
    try {
      await hubApi('financingConfirm?id=' + selected.id, { consent: true });
      await open(selected.id);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section>
      <h2>Financed work</h2>
      {loans.map((l) => (
        <button type="button" key={l.id} onClick={() => open(l.id)} disabled={busy}>
          {l.title}
        </button>
      ))}
      {error && <p role="alert">{error}</p>}
      {selected && (
        <article>{selected.simulation && <p className="state">TEST MODE · Simulated financing</p>}
          <p>
            Financing amount{' '}
            {(Number(selected.amountMinor) / 100).toLocaleString('en-US', {
              style: 'currency',
              currency: 'USD',
            })}
          </p>
          <p>Status {selected.state}</p>
          {selected.href && ['offered', 'applied', 'approved'].includes(selected.state) && (
            <a href={selected.href} rel="noopener noreferrer">
              Open lender application
            </a>
          )}
          {selected.simulation && selected.state === 'offered' && (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                setBusy(true);
                try {
                  await hubApi('financingApply?id=' + selected.id, {
                    decision: f.get('decision'),
                    consent: f.has('consent'),
                    commandId: crypto.randomUUID(),
                  });
                  await open(selected.id);
                } catch (e) {
                  setError(errorText(e));
                } finally {
                  setBusy(false);
                }
              }}
            >
              <label>
                Local lender decision
                <select name="decision">
                  <option value="approve">Approve application</option>
                  <option value="decline">Decline application</option>
                </select>
              </label>
              <label>
                <input type="checkbox" name="consent" required />I agree to submit this local financing
                application.
              </label>
              <button disabled={busy}>Submit application</button>
            </form>
          )}
          {selected.simulation && ['applied', 'confirmed'].includes(selected.state) && (
            <button disabled={busy} onClick={() => open(selected.id)}>
              Refresh lender status
            </button>
          )}
          {selected.state === 'approved' && (
            <>
              <p>
                Confirm once the agreed work is complete. This allows your lender to release payment to the
                business.
              </p>
              <button disabled={busy} onClick={confirm}>
                Confirm completed work
              </button>
            </>
          )}
          {selected.state === 'confirmed' && (
            <p>Your completion confirmation was recorded. Funding is pending.</p>
          )}
        </article>
      )}
    </section>
  );
}
