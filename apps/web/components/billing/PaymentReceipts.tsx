'use client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { graph, message } from '../../lib/staff';
import { amount } from './model';
type Receipt = {
  id: string;
  label: string;
  date: string;
  totalMinor: string;
  currency: string;
  recipients: { id: string; name: string; email: string }[];
};
export function PaymentReceipts({ invoice, refresh }: { invoice: string; refresh: number }) {
  const pending = useRef<{ id: string; key: string } | null>(null);
  const [rows, setRows] = useState<Receipt[]>([]),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    setRows([]);
    setNotice('');
    setError('');
    graph<{ invoiceReceipts: Receipt[] }>(
      'query($invoice:ID!){invoiceReceipts(invoiceId:$invoice){id label date totalMinor currency recipients{id name email}}}',
      { invoice }
    )
      .then((r) => {
        if (current) setRows(r.invoiceReceipts);
      })
      .catch((e) => {
        if (current && message(e) !== 'Your role does not have access to this action.') setError(message(e));
      });
    return () => {
      current = false;
    };
  }, [invoice, refresh]);
  async function send(e: FormEvent<HTMLFormElement>, receipt: Receipt) {
    e.preventDefault();
    const contactId = new FormData(e.currentTarget).get('contact');
    setBusy(true);
    setError('');
    setNotice('');
    const key = receipt.id + '-' + String(contactId);
    if (pending.current?.key !== key) pending.current = { id: crypto.randomUUID(), key };
    try {
      await graph('mutation($input:ReceiptDeliveryInput!){deliverPaymentReceipt(input:$input){id}}', {
        input: { commandId: pending.current.id, receiptId: receipt.id, contactId },
      });
      pending.current = null;
      setNotice('Receipt queued for email.');
    } catch (unexpected) {
      setError(message(unexpected));
    } finally {
      setBusy(false);
    }
  }
  if (!rows.length && !error) return null;
  return (
    <section className="panel" id="invoice-receipts">
      <h2>Payment receipts</h2>
      {rows.map((r) => (
        <form key={r.id} className="form" onSubmit={(e) => send(e, r)}>
          <strong>
            {r.label} · {amount(r.totalMinor, r.currency)} · {r.date}
          </strong>
          {r.recipients.length > 0 && (
            <>
              <label>
                Receipt recipient
                <select name="contact">
                  {r.recipients.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} · {c.email}
                    </option>
                  ))}
                </select>
              </label>
              <div>
                <button className="secondary" disabled={busy}>
                  Email receipt
                </button>
              </div>
            </>
          )}
        </form>
      ))}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
