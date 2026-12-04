'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { hubApi, errorText } from './model';

type Channel = 'card' | 'ach';
type Pending = {
  attemptId: string;
  commandId: string;
  channel: Channel;
  checkoutUrl: string | null;
  sessionReady: boolean;
  state: string;
};
type Options = {
  remainingMinor: string;
  depositMinor: string;
  currency: string;
  allowCard: boolean;
  allowAch: boolean;
  pending: Pending | null;
};
type Checkout = { attemptId: string; status: string; checkoutUrl: string | null; simulator: boolean };
export default function QuoteDeposit({ quote }: { quote: string }) {
  const [options, setOptions] = useState<Options | null>(null);
  const [channel, setChannel] = useState<Channel>('card'),
    [notice, setNotice] = useState(''),
    [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const lock = useRef(false),
    command = useRef<{ id: string; channel: Channel } | null>(null);
  const call = useCallback(
    <T,>(action: string, body?: unknown) => hubApi<T>(action + '?id=' + encodeURIComponent(quote), body),
    [quote],
  );
  const load = useCallback(async () => {
    const view = await call<Options>('depositOptions');
    setOptions(view);
    if (!view.allowCard && view.allowAch) setChannel('ach');
  }, [call]);
  const update = useCallback(
    async (attemptId: string, choice?: string) => {
      const result = await call<{ status: string }>(choice ? 'depositSimulate' : 'depositRefresh', {
        attemptId,
        ...(choice ? { choice } : {}),
      });
      if (result.status === 'declined' || result.status === 'expired') command.current = null;
      setNotice(
        result.status === 'succeeded'
          ? 'Deposit received.'
          : result.status === 'declined'
            ? 'Payment declined. You can try again.'
            : result.status === 'expired'
              ? 'Checkout expired. You can start a new payment.'
              : result.status === 'open'
                ? 'Checkout is ready.'
                : 'Your deposit is processing.',
      );
      await load();
    },
    [call, load],
  );
  useEffect(() => {
    let live = true;
    const open = async () => {
      const url = new URL(window.location.href);
      const attempt = url.searchParams.get('payment');
      if (attempt && url.searchParams.get('document') === quote && url.searchParams.get('kind') === 'quote') {
        await update(attempt);
        url.searchParams.delete('payment');
        history.replaceState(null, '', url);
      } else await load();
    };
    open().catch((e) => {
      if (live && e?.code !== 'NOT_FOUND') setError(errorText(e));
    });
    return () => {
      live = false;
    };
  }, [quote, load, update]);
  async function run(work: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (e) {
      setError(errorText(e));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function begin() {
    const pending = options?.pending;
    const selected = pending?.channel ?? channel;
    if (!command.current || command.current.channel !== selected)
      command.current = { id: crypto.randomUUID(), channel: selected };
    const result = await call<Checkout>('depositCheckout', {
      commandId: pending?.commandId ?? command.current.id,
      channel: selected,
    });
    if (result.checkoutUrl) {
      window.location.assign(result.checkoutUrl);
      return;
    }
    if (result.status === 'declined') {
      command.current = null;
      setNotice('Payment declined. You can try again.');
    }
    await load();
  }
  if (!options) return error ? <p role="alert">{error}</p> : null;
  const pending = options.pending;
  if (options.remainingMinor === '0')
    return (
      <section>
        <h2>Quote deposit</h2>
        <p role="status">Deposit received.</p>
      </section>
    );
  const digits =
    new Intl.NumberFormat('en', { style: 'currency', currency: options.currency }).resolvedOptions()
      .maximumFractionDigits ?? 2;
  const minor = options.remainingMinor.padStart(digits + 1, '0');
  const amount =
    options.currency + ' ' + (digits ? minor.slice(0, -digits) + '.' + minor.slice(-digits) : minor);
  return (
    <section aria-label="Quote deposit">
      <h2>Quote deposit</h2>
      <p>
        Deposit due <strong>{amount}</strong>
      </p>
      {pending ? (
        <>
          {pending.checkoutUrl && pending.state !== 'processing' && (
            <a href={pending.checkoutUrl}>Continue secure checkout</a>
          )}
          {!pending.sessionReady && (
            <button disabled={busy} onClick={() => void run(begin)}>
              Resume checkout
            </button>
          )}
          {pending.sessionReady && (
            <>
              {!pending.checkoutUrl && pending.state !== 'processing' && (
                <fieldset disabled={busy}>
                  <legend>Local payment simulator</legend>
                  <button onClick={() => void run(() => update(pending.attemptId, 'approve'))}>
                    Approve deposit
                  </button>
                  <button onClick={() => void run(() => update(pending.attemptId, 'decline'))}>
                    Decline deposit
                  </button>
                </fieldset>
              )}
              <button disabled={busy} onClick={() => void run(() => update(pending.attemptId))}>
                Check payment status
              </button>
            </>
          )}
        </>
      ) : options.allowCard || options.allowAch ? (
        <>
          {options.allowCard && options.allowAch && (
            <label>
              Payment method{' '}
              <select value={channel} disabled={busy} onChange={(e) => setChannel(e.target.value as Channel)}>
                <option value="card">Card</option>
                <option value="ach">Bank account</option>
              </select>
            </label>
          )}
          <button disabled={busy} onClick={() => void run(begin)}>
            Pay deposit by {channel === 'ach' ? 'bank account' : 'card'}
          </button>
        </>
      ) : (
        <p>Online deposit payment is unavailable. Contact the business for payment instructions.</p>
      )}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
