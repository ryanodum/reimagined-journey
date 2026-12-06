'use client';
import { useRef, useState } from 'react';
import { recordedPaymentMethods } from '../../../../packages/contracts/src/recorded-payments';
import { useWebLocale } from '../WebLocale';
import { minor, type Invoice, type Run } from './model';
import { useBillingMutation } from './commands';

export type CashDraft = {
  amount: string;
  tip: string;
  method: string;
  receivedOn: string;
  reference: string;
  commandId?: string;
};
const empty = (day: string): CashDraft => ({
  amount: '',
  tip: '',
  method: 'cash',
  receivedOn: day,
  reference: '',
});

export function CashEntry({
  invoice,
  customer,
  today,
  drafts,
  run,
}: {
  invoice: Invoice;
  customer: string;
  today: string;
  drafts: Map<string, CashDraft>;
  run: Run;
}) {
  const mutate = useBillingMutation();
  const { t } = useWebLocale();
  const [draft, setDraft] = useState(() => drafts.get(invoice.id) ?? empty(today));
  const inFlight = useRef(false);
  function edit(field: Exclude<keyof CashDraft, 'commandId'>, value: string) {
    const next = { ...draft, [field]: value, commandId: undefined };
    drafts.set(invoice.id, next);
    setDraft(next);
  }
  return (
    <form
      className="wf-card"
      onSubmit={async (e) => {
        e.preventDefault();
        if (inFlight.current || !draft.amount) return;
        inFlight.current = true;
        const command = { ...draft, commandId: draft.commandId ?? crypto.randomUUID() };
        drafts.set(invoice.id, command);
        setDraft(command);
        try {
          await run(async () => {
            await mutate('recordExternalPayment', 'FinancialRecordPayment', {
              commandId: command.commandId,
              invoiceId: invoice.id,
              amountMinor: minor(command.amount, invoice.currency),
              tipMinor: command.tip ? minor(command.tip, invoice.currency) : '0',
              method: command.method,
              receivedOn: command.receivedOn,
              reference: command.reference,
            });
            drafts.delete(invoice.id);
            setDraft(empty(today));
          }, t('Payment recorded.'));
        } finally {
          inFlight.current = false;
        }
      }}
    >
      <h2>
        {t('Record a received payment · ')}
        {invoice.number} · {customer}
      </h2>
      <div className="wf-fields">
        <label>
          {t('Amount received')}
          <input
            required
            type="number"
            min="0"
            step="any"
            value={draft.amount}
            onChange={(e) => edit('amount', e.target.value)}
          />
        </label>
        <label>
          {t('Tip')}
          <input
            type="number"
            min="0"
            step="any"
            value={draft.tip}
            onChange={(e) => edit('tip', e.target.value)}
          />
        </label>
        <label>
          {t('Payment method')}
          <select value={draft.method} onChange={(e) => edit('method', e.target.value)}>
            {Object.entries(recordedPaymentMethods).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('Received on')}
          <input
            required
            type="date"
            value={draft.receivedOn}
            onChange={(e) => edit('receivedOn', e.target.value)}
          />
        </label>
        <label>
          {t('Reference')}
          <input value={draft.reference} onChange={(e) => edit('reference', e.target.value)} />
        </label>
      </div>
      <button disabled={!draft.amount || Number(draft.amount) <= 0}>{t('Record payment')}</button>
    </form>
  );
}
