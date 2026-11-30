'use client';
import { useEffect, useRef, useState } from 'react';
import { hubApi, errorText } from './model';

type Pending = { attemptId: string; checkoutUrl: string | null };
type Options = {
  currency: string;
  outstandingMinor: string;
  availableMinor: string;
  allowPartial: boolean;
  allowCard: boolean;
  allowAch: boolean;
  state: string;
  pending: Pending | null;
};
function places(currency: string) {
  return (
    new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2
  );
}
function units(minor: string, digits: number) {
  const v = minor.padStart(digits + 1, '0');
  return digits ? v.slice(0, -digits) + '.' + v.slice(-digits) : v;
}
function minor(input: string, digits: number) {
  if (!new RegExp('^[0-9]{1,14}' + (digits ? '(?:\\.[0-9]{1,' + digits + '})?' : '') + '$').test(input))
    throw new Error('Enter a valid payment amount.');
  const [whole, dec = ''] = input.split('.');
  return (BigInt(whole) * 10n ** BigInt(digits) + BigInt(dec.padEnd(digits, '0') || '0')).toString();
}
export function InvoicePayment({ invoice, paid }: { invoice: string; paid: () => Promise<void> }) {
  const [options, setOptions] = useState<Options | null>(null),
    [amount, setAmount] = useState(''),
    [tip, setTip] = useState(''),
    [channel, setChannel] = useState<'card'|'ach'>('card'),
    [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false),
    [note, setNote] = useState(''),
    [error, setError] = useState('');
  const key = useRef({ body: '', id: '' }),
    lock = useRef(false);
  const call = <T,>(name: string, body?: unknown) => hubApi<T>(name + '?id=' + invoice, body);
  function display(o: Options) {
    setOptions(o);
    if (!o.allowCard && o.allowAch) setChannel('ach');
    setAmount(units(o.availableMinor, places(o.currency)));
    setPending(o.pending);
  }
  async function reconcile(id: string, choice?: string) {
    const result = await call<{ status: string }>(choice ? 'invoiceSimulate' : 'invoiceRefresh', {
      attemptId: id,
      ...(choice ? { choice } : {})
    });
    if (result.status === 'succeeded') {
      setPending(null);
      setNote('Payment received.');
      await paid();
    } else if (result.status === 'declined' || result.status === 'expired') {
      key.current = { body: '', id: '' };
      setPending(null);
      setNote(result.status === 'expired' ? 'Checkout ended.' : 'The payment was declined.');
    } else {
      setNote(result.status === 'open' ? 'Checkout is ready.' : 'Your payment is processing.');
    }
    display(await call<Options>('invoiceOptions'));
  }
  useEffect(() => {
    let live = true;
    call<Options>('invoiceOptions')
      .then(async (o) => {
        if (!live) return;
        display(o);
        const url = new URL(location.href),
          attempt = url.searchParams.get('payment');
        if (attempt && url.searchParams.get('document') === invoice) {
          url.searchParams.delete('payment');
          history.replaceState(null, '', url);
          await reconcile(attempt);
        }
      })
      .catch((e) => {
        if (live) setError(errorText(e));
      });
    return () => {
      live = false;
    };
  }, [invoice]);
  async function run(fn: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function start() {
    if (!options) return;
    const digits = places(options.currency),
      amountMinor = minor(amount, digits),
      tipMinor = minor(tip || '0', digits);
    if (BigInt(amountMinor) <= 0n || BigInt(amountMinor) > BigInt(options.availableMinor))
      throw new Error('Enter an amount up to the available balance.');
    const body = JSON.stringify({ invoice, amountMinor, tipMinor, channel });
    if (key.current.body !== body) key.current = { body, id: crypto.randomUUID() };
    const result = await call<Pending & { status: string }>('invoiceCheckout', {
      commandId: key.current.id,
      channel: options?.allowCard ? channel : 'ach',
      amountMinor,
      tipMinor
    });
    if (result.status === 'succeeded' || result.status === 'declined') {
      await reconcile(result.attemptId);
      return;
    }
    setPending(result);
    if (result.checkoutUrl) location.assign(result.checkoutUrl);
  }
  return (
    <div className="invoice-pay">
      {error && <p role="alert">{error}</p>}
      {note && <p role="status">{note}</p>}
      {options && (
        <p>
          Outstanding balance{' '}
          <strong>
            {options.currency} {units(options.outstandingMinor, places(options.currency))}
          </strong>
        </p>
      )}
      {pending ? (
        <fieldset disabled={busy}>
          <legend>{pending.checkoutUrl ? 'Card payment' : 'Local payment simulator'}</legend>
          {pending.checkoutUrl ? (
            <a href={pending.checkoutUrl}>Resume secure checkout</a>
          ) : (
            (['approve', 'decline', 'delay', 'cancel'] as const).map((action) => (
              <button
                type="button"
                key={action}
                onClick={() => run(() => reconcile(pending.attemptId, action))}
              >
                {
                  {
                    approve: 'Approve payment',
                    decline: 'Decline payment',
                    delay: 'Delay settlement',
                    cancel: 'Cancel checkout'
                  }[action]
                }
              </button>
            ))
          )}
          <button type="button" onClick={() => run(() => reconcile(pending.attemptId))}>
            Check payment status
          </button>
        </fieldset>
      ) : (
        options && (options.allowCard || options.allowAch) &&
        BigInt(options.availableMinor) > 0n && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              run(start);
            }}
          >
            <fieldset disabled={busy}>
              <legend>Pay this invoice</legend>
              {options.allowCard && options.allowAch && <label>Payment method
                <select aria-label="Payment method" value={channel} onChange={e=>setChannel(e.target.value as 'card'|'ach')}>
                  <option value="card">Card or digital wallet</option><option value="ach">US bank account</option>
                </select>
              </label>}
              <label>
                Payment amount ({options.currency})
                <input
                  inputMode="decimal"
                  value={amount}
                  readOnly={!options.allowPartial}
                  onChange={(e) => setAmount(e.target.value)}
                />
              </label>
              <label>
                Tip ({options.currency}, optional)
                <input
                  inputMode="decimal"
                  value={tip}
                  onChange={(e) => setTip(e.target.value)}
                  placeholder="0"
                />
              </label>
              <button type="submit">{(!options.allowCard || channel==='ach') ? 'Continue to bank payment' : 'Continue to card payment'}</button>
            </fieldset>
          </form>
        )
      )}
    </div>
  );
}
