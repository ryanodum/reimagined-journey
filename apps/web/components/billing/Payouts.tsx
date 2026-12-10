'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { graph, message } from '../../lib/staff';
import { amount, minor } from './model';
import { useFinancialRefresh } from './FinancialRefresh';
import { useBillingMutation } from './commands';
type Workspace = {
  currency: string;
  canConfirmPricing: boolean;
  instantPayoutFeeBps: number;
  cards: { destination: string; lastFour: string; limitMinor: string }[];
  pending: {
    paymentId: string;
    method: string;
    principal: string;
    currency: string;
    receivedOn: string;
    estimatedOn: string | null;
  }[];
  orders: {
    id: string;
    reference: string | null;
    state: string;
    netMinor: string;
    quotedFeeMinor: string;
    actualFeeMinor: string | null;
    arrivalOn: string | null;
    currency: string;
  }[];
};
type Paid = {
  id: string;
  reference: string;
  currency: string;
  net: string;
  day: string;
  state: string;
  parts: { kind: string; amount: string; reference: string }[];
};
export function Payouts() {
  const [data, setData] = useState<Workspace>(),
    [paid, setPaid] = useState<Paid[]>([]),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [value, setValue] = useState(''),
    [destination, choose] = useState(''),
    [busy, setBusy] = useState(false);
  const mutate = useBillingMutation();
  const load = useCallback(async () => {
    const d = await graph<{ payoutWorkspace: Workspace; payoutTimeline: Paid[] }>(
      '{payoutWorkspace payoutTimeline}'
    );
    setData(d.payoutWorkspace);
    setPaid(d.payoutTimeline);
    choose((v) =>
      d.payoutWorkspace.cards.some((c) => c.destination === v)
        ? v
        : (d.payoutWorkspace.cards[0]?.destination ?? '')
    );
  }, []);
  const activity = useFinancialRefresh(load);
  useEffect(() => {
    load().catch((e) => setError(message(e)));
  }, [load]);
  const card = data?.cards.find((c) => c.destination === destination);
  let net = 0n;
  try {
    net = BigInt(minor(value, data?.currency ?? 'USD'));
  } catch {}
  const feeBps = data?.instantPayoutFeeBps ?? 0;
  const fee = (net * BigInt(feeBps) + 5000n) / 10000n;
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || activity.stale || !data || !card || net <= 0n) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const payout = await mutate<{ reference: string | null; state: string }>('requestInstantPayout', 'InstantPayoutInput', {
        destination, amountMinor: String(net), currency: data.currency,
      });
      setNotice(
        payout.state === 'needs_review'
          ? 'Payout is awaiting reconciliation.'
          : payout.reference
            ? 'Payout submitted · ' + payout.reference
            : 'Payout queued.'
      );
      setValue('');
      await activity.refresh();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <header className="pagehead">
        <h1>Payouts</h1>
        <button className="secondary" onClick={activity.refresh}>
          Refresh
        </button>
      </header>
      {activity.recovery}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {data && (
        <>
          {data.canConfirmPricing && (
            <form
              className="panel form"
              onSubmit={async (e) => {
                e.preventDefault();
                setBusy(true);
                setError('');
                try {
                  await mutate('confirmInstantPricing', 'InstantPayoutPricing', { acknowledge: true });
                  setNotice('Instant payout pricing confirmed.');
                  await activity.refresh();
                } catch (err) {
                  setError(message(err));
                } finally {
                  setBusy(false);
                }
              }}
            >
              <h2>Instant payout pricing</h2>
              <label>
                <input type="checkbox" required /> I configured a {feeBps / 100}% instant-payout application fee for this
                connected account in Stripe.
              </label>
              <div>
                <button className="secondary" disabled={busy || activity.stale}>
                  Confirm processor pricing
                </button>
              </div>
            </form>
          )}
          {!!data.cards.length && (
            <form className="panel form" onSubmit={submit}>
              <h2>Instant payout</h2>
              <label>
                Linked debit card
                <select value={destination} onChange={(e) => choose(e.target.value)}>
                  {data.cards.map((c) => (
                    <option key={c.destination} value={c.destination}>
                      Debit card ending in {c.lastFour}
                    </option>
                  ))}
                </select>
              </label>
              {card && <p>Available for instant payout {amount(card.limitMinor, data.currency)}</p>}
              <label>
                Amount to debit card
                <input
                  required
                  inputMode="decimal"
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                />
              </label>
              {net > 0n && (
                <p>
                  Fee ({feeBps / 100}%) {amount(String(fee), data.currency)} · Total from balance{' '}
                  {amount(String(net + fee), data.currency)}
                </p>
              )}
              <div>
                <button
                  className="primary"
                  disabled={busy || activity.stale || !card || net <= 0n || net > BigInt(card.limitMinor)}
                >
                  Request instant payout
                </button>
              </div>
            </form>
          )}
          <section className="panel">
            <h2>Incoming settlements</h2>
            {!data.pending.length && <p>No pending collections.</p>}
            {data.pending.map((p) => (
              <p key={p.paymentId}>
                {amount(p.principal, p.currency)} · {p.method} · Collected {p.receivedOn} ·{' '}
                {p.estimatedOn ? 'Estimated arrival ' + p.estimatedOn : 'Awaiting processor date'}
              </p>
            ))}
          </section>
          {!!data.orders.length && (
            <section className="panel">
              <h2>Instant payout requests</h2>
              {data.orders.map((o) => (
                <p key={o.id}>
                  {amount(o.netMinor, o.currency)} · {o.state} · {o.reference} · Fee{' '}
                  {amount(o.actualFeeMinor ?? o.quotedFeeMinor, o.currency)}
                  {o.arrivalOn ? ' · ' + o.arrivalOn : ''}
                </p>
              ))}
            </section>
          )}
          <section className="panel">
            <h2>Bank deposits</h2>
            {!paid.length && <p>No deposits have settled.</p>}
            {paid.map((p) => (
              <details key={p.id}>
                <summary>
                  {amount(p.net, p.currency)} · {p.day} · {p.state}
                </summary>
                <p>{p.reference}</p>
                {p.parts.map((c, i) => (
                  <p key={c.reference + c.kind + i}>
                    {c.kind} · {amount(c.amount, p.currency)}
                  </p>
                ))}
              </details>
            ))}
          </section>
        </>
      )}
    </>
  );
}
