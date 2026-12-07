'use client';
import { useWebLocale } from '../WebLocale';
import { useEffect, useState } from 'react';
import { graph, message } from '../../lib/staff';
import { Alert } from '../ui';
import { PaymentResolution } from './PaymentResolution';
import { PaymentReceipts } from './PaymentReceipts';
import { val, type Invoice, type Run } from './model';
import { useBillingMutation } from './commands';
type Change = {
  revision: number;
  previousState: string;
  newState: string;
  reason: string;
  changedAt: string;
  actor: string | null;
};
export default function InvoiceHistory({
  invoice,
  today,
  run,
  refresh,
  onPaymentChanged
}: {
  invoice: Invoice;
  today: string;
  run: Run;
  refresh: number;
  onPaymentChanged: () => void;
}) {
  const mutate = useBillingMutation();
  const { t, systemValue } = useWebLocale();
  const [history, setHistory] = useState<Change[]>([]),
    [err, setErr] = useState('');
  useEffect(() => {
    let active = true;
    setHistory([]);
    setErr('');
    graph<{ invoiceHistory: Change[] }>('query($id:ID!){invoiceHistory(invoiceId:$id)}', {
      id: invoice.id
    })
      .then((r) => {
        if (active) setHistory(r.invoiceHistory);
      })
      .catch((e) => {
        if (active) setErr(message(e));
      });
    return () => {
      active = false;
    };
  }, [invoice.id, invoice.revision]);
  const actions =
    invoice.state === 'issued'
      ? [...(invoice.canVoid ? ['void'] : []), ...(invoice.canWriteOff ? ['write_off'] : [])]
      : invoice.state === 'written_off' && invoice.canWriteOff
        ? ['reopen']
        : [];
  return (
    <section className="wf-card">
      <h2>
        {t('Invoice history · ')}
        {invoice.number}
      </h2>
      <Alert>{err}</Alert>
      <p>
        {t('Due ')}
        {invoice.dueOn}
        {invoice.pastDue ? t(' · Past due') : ''}
      </p>
      <ul>
        {history.map((h) => (
          <li key={h.revision}>
            {h.changedAt.slice(0, 10)} · {systemValue(h.newState.replace('_', ' '))} · {h.reason}
            {h.actor ? ' · ' + h.actor : ''}
          </li>
        ))}
      </ul>
      <PaymentResolution invoiceId={invoice.id} revision={refresh} changed={onPaymentChanged}/>
      <PaymentReceipts invoice={invoice.id} refresh={refresh} />
      {!!actions.length && (
        <form
          key={invoice.id + invoice.state}
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            void run(
              () =>
                mutate('changeInvoiceStatus', 'InvoiceStatusInput', {
                  invoiceId: invoice.id,
                  expectedRevision: invoice.revision,
                  action: val(f, 'action'),
                  reason: val(f, 'reason'),
                  effectiveOn: val(f, 'date')
                }),
              t('Invoice status updated.')
            );
          }}
        >
          <label>
            {t('Change status')}
            <select name="action" required defaultValue="">
              <option value="">{t('Select an action')}</option>
              {actions.map((a) => (
                <option value={a} key={a}>
                  {a === 'write_off'
                    ? t('Write off unpaid balance')
                    : a === 'reopen'
                      ? t('Reopen invoice')
                      : t('Void invoice and notify billing contacts')}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('Reason')}
            <input name="reason" maxLength={500} required />
          </label>
          <label>
            {t('Effective date')}
            <input name="date" type="date" defaultValue={today} required />
          </label>
          <button>{t('Confirm status change')}</button>
        </form>
      )}
    </section>
  );
}
