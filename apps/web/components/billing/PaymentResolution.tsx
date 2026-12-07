'use client';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { useWorkspaceGraph } from '../WorkspaceActor';
import { DisputeControl, RefundControl, type Dispute, type SettlementReceipt } from '../AccountingResolution';
import { amount } from './model';
import { useBillingMutation } from './commands';
import { message } from '../../lib/staff';

type Payment = SettlementReceipt & {
  method: string;
  state: string;
  reason: string | null;
  available: string;
  availableTip: string;
  paymentTotalMinor: string;
  canRefund: boolean;
  canReverse: boolean;
  disputes: Dispute[];
};

export function PaymentResolution({
  invoiceId,
  paymentId,
  revision = 0,
  changed,
}: {
  invoiceId: string;
  paymentId?: string;
  revision?: number;
  changed?: () => void;
}) {
  const graph = useWorkspaceGraph(),
    mutate = useBillingMutation();
  const [rows, setRows] = useState<Payment[]>([]),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const load = useCallback(
    async () =>
      (
        await graph<{ invoicePaymentDetails: Payment[] }>(
          'query($id:ID!){invoicePaymentDetails(invoiceId:$id)}',
          { id: invoiceId },
        )
      ).invoicePaymentDetails,
    [invoiceId, graph],
  );
  useEffect(() => {
    let live = true;
    setRows([]);
    setError('');
    load()
      .then((data) => {
        if (live) setRows(data);
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [load, revision]);
  const refresh = async () => {
    setRows(await load());
    changed?.();
  };
  return (
    <section aria-label="Payment details">
      {error && <p role="alert">{error}</p>}
      {rows
        .filter((p) => !paymentId || p.id === paymentId)
        .map((p) => (
          <article key={p.id} className="job-card">
            <h3>
              {p.method.replaceAll('_', ' ')} payment {amount(p.principal, p.currency)}
            </h3>
            <p>
              {p.reference} {p.state}
              {p.reason && ' / ' + p.reason}
            </p>
            {!paymentId && (
              <Link href={'/billing/payments/' + p.id + '?invoice=' + invoiceId}>Payment details</Link>
            )}
            {p.canRefund && <RefundControl receipt={p} refresh={refresh} />}
            {p.canReverse && (
              <details>
                <summary>Reverse / Bounced Check</summary>
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const reason = new FormData(e.currentTarget).get('reason');
                    setBusy(true);
                    setError('');
                    try {
                      await mutate('reverseOfflinePayment', 'OfflineReversalInput', {
                        paymentId: p.id,
                        reason,
                      });
                      await refresh();
                    } catch (err) {
                      setError(message(err));
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  <p>
                    Reverse the entire {amount(p.paymentTotalMinor, p.currency)} payment, including its tip
                    and all invoice or credit allocations.
                  </p>
                  <label>
                    Reason
                    <input name="reason" required maxLength={500} />
                  </label>
                  <button disabled={busy}>Confirm reversal</button>
                </form>
              </details>
            )}
            {p.disputes.map((d) => (
              <section key={d.id}>
                <h4>Dispute evidence and status</h4>
                <DisputeControl dispute={d} refresh={refresh} />
              </section>
            ))}
          </article>
        ))}
    </section>
  );
}
