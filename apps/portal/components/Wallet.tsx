'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText, hubApi } from './model';

interface Method {
  id: string;
  brand: string;
  lastFour: string;
  expiryMonth: number | null;
  expiryYear: number | null;
  isDefault: boolean;
  autopayCount: number;
}
interface WalletSnapshot {
  mode: 'production' | 'simulator';
  methods: Method[];
}
interface Setup {
  setupId: string;
  mode: WalletSnapshot['mode'];
  checkoutUrl: string | null;
}
type Action = { kind: 'default' | 'remove'; method: Method };

function cardName(method: Method) {
  return method.brand.toUpperCase() + ' ending in ' + method.lastFour;
}

export default function Wallet() {
  const [wallet, setWallet] = useState<WalletSnapshot | null>(null);
  const [setup, setSetup] = useState<Setup | null>(null);
  const [adding, setAdding] = useState(false);
  const [consent, setConsent] = useState(false);
  const [choice, setChoice] = useState('visa');
  const [action, setAction] = useState<Action | null>(null);
  const [replaceAuto, setReplaceAuto] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const command = useRef('');
  const refresh = useCallback(async () => setWallet(await hubApi<WalletSnapshot>('wallet')), []);
  useEffect(() => {
    void refresh().catch((e) => setError(errorText(e)));
  }, [refresh]);

  async function run(task: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      await task();
    } catch (e) {
      setError(errorText(e));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  function reset() {
    setAction(null);
    setAdding(false);
    setSetup(null);
    setConsent(false);
    setReplaceAuto(false);
    command.current = '';
  }
  function begin(next?: Action) {
    reset();
    setError('');
    setFeedback('');
    command.current = crypto.randomUUID();
    if (next) setAction(next);
    else setAdding(true);
  }
  async function start() {
    const result = await hubApi<Setup>('walletSetup', { commandId: command.current, consent });
    if (result.mode === 'production') {
      if (!result.checkoutUrl) throw new Error('Payment setup is unavailable. Please try again.');
      const checkout = new URL(result.checkoutUrl);
      if (
        checkout.protocol !== 'https:' ||
        checkout.hostname !== 'checkout.stripe.com' ||
        checkout.username ||
        checkout.password
      )
        throw new Error('The payment provider returned an invalid checkout address.');
      window.location.assign(checkout.href);
      return;
    }
    setSetup(result);
  }
  async function simulate() {
    if (!setup) return;
    const result = await hubApi<{ state: string }>('walletSimulate', {
      setupId: setup.setupId,
      outcome: choice
    });
    if (result.state !== 'succeeded') {
      reset();
      setFeedback(
        result.state === 'cancelled' ? 'Card setup was cancelled.' : 'The simulated card was declined.'
      );
      return;
    }
    await hubApi('walletComplete', { setupId: setup.setupId });
    await refresh();
    reset();
    setFeedback('Your card was saved.');
  }
  async function update() {
    if (!action) return;
    const input = { methodId: action.method.id, commandId: command.current };
    if (action.kind === 'remove') await hubApi('walletRemove', input);
    else await hubApi('walletDefault', { ...input, replaceAutopay: replaceAuto, sourceMethodId: replaceAuto ? defaultCard?.id : undefined });
    await refresh();
    reset();
    setFeedback(action.kind === 'remove' ? 'Your card was removed.' : 'Your default card was updated.');
  }
  const defaultCard = wallet?.methods.find((m) => m.isDefault);
  return (
    <section className="wallet form-column" aria-label="Saved payment methods">
      {error && (
        <p role="alert" className="feedback">
          {error}
        </p>
      )}
      {feedback && (
        <p role="status" className="feedback success">
          {feedback}
        </p>
      )}
      {!wallet && !error && <p role="status">Loading payment methods…</p>}
      {!wallet && error && (
        <button className="secondary" disabled={busy} onClick={() => void run(refresh)}>
          Try again
        </button>
      )}
      {wallet && (
        <>
          <h2>Saved cards</h2>
          {wallet.methods.length ? (
            <ul className="card-list">
              {wallet.methods.map((method) => (
                <li key={method.id}>
                  <div>
                    <strong>{cardName(method)}</strong>
                    {method.isDefault && <span className="card-default">Default</span>}
                    {method.expiryMonth && method.expiryYear && (
                      <p>
                        Expires {String(method.expiryMonth).padStart(2, '0')}/{method.expiryYear}
                      </p>
                    )}
                    {method.autopayCount > 0 && (
                      <p>
                        Used for {method.autopayCount} automatic{' '}
                        {method.autopayCount === 1 ? 'payment' : 'payments'}. Move these payments to another
                        card before removing it.
                      </p>
                    )}
                  </div>
                  <div className="wallet-actions">
                    {!method.isDefault && (
                      <button
                        className="text-button"
                        disabled={busy || adding}
                        onClick={() => begin({ kind: 'default', method })}
                      >
                        Make default
                      </button>
                    )}
                    <button
                      className="text-button"
                      disabled={busy || adding || method.autopayCount > 0}
                      onClick={() => begin({ kind: 'remove', method })}
                    >
                      Remove
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="empty">You have no saved cards.</p>
          )}
          {action && (
            <form
              className="module wallet-panel"
              onSubmit={(e) => {
                e.preventDefault();
                void run(update);
              }}
            >
              <h3>
                {action.kind === 'remove' ? 'Remove ' : 'Set default to '}
                {cardName(action.method)}?
              </h3>
              {action.kind === 'default' && !!defaultCard?.autopayCount && (
                <label className="choice">
                  <input
                    type="checkbox"
                    checked={replaceAuto}
                    onChange={(e) => {
                      setReplaceAuto(e.target.checked);
                      command.current = crypto.randomUUID();
                    }}
                  />
                  Move automatic payments from {cardName(defaultCard)} to this card.
                </label>
              )}
              <div className="wallet-actions">
                <button className="primary" disabled={busy}>
                  {action.kind === 'remove' ? 'Confirm removal' : 'Confirm default'}
                </button>
                <button className="secondary" type="button" disabled={busy} onClick={reset}>
                  Cancel
                </button>
              </div>
            </form>
          )}
          {adding ? (
            <form
              className="module wallet-panel"
              onSubmit={(e) => {
                e.preventDefault();
                void run(setup ? simulate : start);
              }}
            >
              {setup && <p className="state">TEST MODE · Simulated card setup</p>}
              <h3>{setup ? 'Simulated card setup' : 'Add a card'}</h3>
              {setup ? (
                <label>
                  Simulation result
                  <select value={choice} onChange={(e) => setChoice(e.target.value)}>
                    <option value="visa">Visa approval</option>
                    <option value="mastercard">Mastercard approval</option>
                    <option value="decline">Declined card</option>
                    <option value="cancel">Cancelled setup</option>
                  </select>
                </label>
              ) : (
                <label className="choice">
                  <input
                    type="checkbox"
                    required
                    checked={consent}
                    onChange={(e) => setConsent(e.target.checked)}
                  />
                  I agree to save a card for future payments.
                </label>
              )}
              <div className="wallet-actions">
                <button className="primary" disabled={busy || !consent}>
                  {setup ? 'Complete simulation' : 'Continue to card setup'}
                </button>
                <button type="button" className="secondary" disabled={busy} onClick={reset}>
                  Cancel
                </button>
              </div>
            </form>
          ) : (
            !action && (
              <button className="secondary" disabled={busy} onClick={() => begin()}>
                Add a card
              </button>
            )
          )}
        </>
      )}
    </section>
  );
}
