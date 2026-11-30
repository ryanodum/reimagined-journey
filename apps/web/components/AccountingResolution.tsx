'use client';
import { useState } from 'react';
import { graph, message } from '../lib/staff';

export interface SettlementReceipt {
  id: string;
  principal: string;
  tip: string;
  fee: string;
  refunded: string;
  reference: string;
  currency: string;
  allocations: string[];
  credits: string[];
  processor: boolean;
}
export interface Dispute {
  id: string;
  reference: string;
  paymentId: string;
  state: string;
  amount: string;
  fee: string;
  due: string;
}
function inMinor(value: string, currency: string) {
  const digits =
    new Intl.NumberFormat('en-US', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ??
    2;
  if (!/^\d+(?:\.\d+)?$/.test(value)) throw new Error('Enter a nonnegative currency amount.');
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length > digits) throw new Error('The amount has too many decimal places.');
  return String(BigInt(whole) * 10n ** BigInt(digits) + BigInt(fraction.padEnd(digits, '0') || 0));
}
export function RefundControl({
  receipt,
  refresh,
}: {
  receipt: SettlementReceipt;
  refresh: () => Promise<void>;
}) {
  const sources = [
    ...receipt.allocations.map((id) => 'allocation/' + id),
    ...receipt.credits.map((id) => 'credit/' + id),
  ];
  const [chosen, select] = useState(sources[0] ?? ''),
    [principal, setPrincipal] = useState('0'),
    [tip, setTip] = useState('0'),
    [error, setError] = useState(''),
    [result, show] = useState(''),
    [busy, setBusy] = useState(false);
  if (!receipt.processor) return null;
  return (
    <details>
      <summary>Refund payment</summary>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          show('');
          try {
            const [source, id] = chosen.split('/'),
              input = {
                commandId: crypto.randomUUID(),
                paymentId: receipt.id,
                principalMinor: inMinor(principal, receipt.currency),
                tipMinor: inMinor(tip, receipt.currency),
                ...(source === 'allocation'
                  ? { allocationId: id }
                  : source === 'credit'
                    ? { creditId: id }
                    : {}),
              };
            const r = await graph<{ requestRefund: { state: string } }>(
              'mutation($i:RefundRequestInput!){requestRefund(input:$i)}',
              { i: input },
            );
            await refresh();
            show(
              r.requestRefund.state === 'paused'
                ? 'Refund paused pending sufficient processor funds.'
                : 'Refund submitted to the processor.',
            );
          } catch (e) {
            setError(message(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        {sources.length > 0 && (
          <label>
            Refund source
            <select value={chosen} onChange={(e) => select(e.target.value)}>
              {sources.map((s) => (
                <option key={s} value={s}>
                  {s.replace('/', ' · ')}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          Principal amount ({receipt.currency})
          <input
            inputMode="decimal"
            value={principal}
            onChange={(e) => setPrincipal(e.target.value)}
            required
          />
        </label>
        {Number(receipt.tip) > 0 && (
          <label>
            Tip amount ({receipt.currency})
            <input inputMode="decimal" value={tip} onChange={(e) => setTip(e.target.value)} required />
          </label>
        )}
        <button className="secondary" disabled={busy}>
          Submit refund
        </button>
      </form>
      {error && <p role="alert">{error}</p>}
      {result && <p role="status">{result}</p>}
    </details>
  );
}

export function DisputeControl({ dispute, refresh }: { dispute: Dispute; refresh: () => Promise<void> }) {
  const [description, change] = useState(''),
    [date, setDate] = useState(''),
    [customer, setCustomer] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  return (
    <details>
      <summary>
        {dispute.reference} · {dispute.state.replaceAll('_', ' ')}
      </summary>
      <p>Evidence due {new Date(dispute.due).toLocaleString()}</p>
      {dispute.state === 'needs_response' && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError('');
            try {
              await graph('mutation($i:DisputeEvidenceInput!){submitDisputeEvidence(input:$i)}', {
                i: {
                  commandId: crypto.randomUUID(),
                  disputeId: dispute.id,
                  description,
                  serviceDate: date || null,
                  customerName: customer || null,
                },
              });
              await refresh();
            } catch (e) {
              setError(message(e));
            } finally {
              setBusy(false);
            }
          }}
        >
          <label>
            Service description
            <textarea
              maxLength={2000}
              required
              value={description}
              onChange={(e) => change(e.target.value)}
            />
          </label>
          <label>
            Customer name
            <input maxLength={200} value={customer} onChange={(e) => setCustomer(e.target.value)} />
          </label>
          <label>
            Service date
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          <button disabled={busy} className="secondary">
            Submit dispute evidence
          </button>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
    </details>
  );
}
