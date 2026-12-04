import { useWebLocale } from '../WebLocale';
import type { QuoteInstallment } from '../../../../packages/contracts/src/quote-proposal';
import { major, minor } from './model';
type Row = { label: string; kind: QuoteInstallment['kind']; value: string; dueOn: string };
export function editInstallments(terms: QuoteInstallment[], currency: string): Row[] {
  return terms.map((s) => ({
    label: s.label,
    kind: s.kind,
    dueOn: s.dueOn ?? '',
    value:
      s.kind === 'percentage'
        ? String((s.basisPoints ?? 0) / 100)
        : s.kind === 'fixed'
          ? major(s.amountMinor, currency)
          : '',
  }));
}
export function serializeInstallments(rows: Row[], currency: string): QuoteInstallment[] {
  return rows.map((s) => ({
    label: s.label,
    kind: s.kind,
    dueOn: s.dueOn || null,
    ...(s.kind === 'percentage'
      ? { basisPoints: Number(minor(s.value || '0', 'USD')) }
      : s.kind === 'fixed'
        ? { amountMinor: minor(s.value || '0', currency) }
        : {}),
  }));
}
export default function InstallmentEditor({
  value,
  currency,
  disabled,
  change,
}: {
  value: Row[];
  currency: string;
  disabled: boolean;
  change: (terms: Row[]) => void;
}) {
  const { t } = useWebLocale();
  const update = (i: number, next: Partial<Row>) =>
    change(value.map((v, n) => (n === i ? { ...v, ...next } : v)));
  return (
    <fieldset disabled={disabled}>
      <legend>{t('Payment schedule')}</legend>
      {value.map((stage, index) => (
        <div key={index} className="quote-grid">
          <label>
            {t('Installment name')}
            <input
              value={stage.label}
              maxLength={160}
              onChange={(e) => update(index, { label: e.target.value })}
            />
          </label>
          <label>
            {t('Calculation')}
            <select
              value={stage.kind}
              onChange={(e) => update(index, { kind: e.target.value as Row['kind'], value: '' })}
            >
              <option value="fixed">{t('Fixed amount')}</option>
              <option value="percentage">{t('Percentage of total')}</option>
              <option value="remainder">{t('Remaining balance')}</option>
            </select>
          </label>
          {stage.kind !== 'remainder' && (
            <label>
              {stage.kind === 'percentage' ? t('Installment (%)') : t('Amount (') + currency + ')'}
              <input
                type="number"
                min="0"
                step="any"
                value={stage.value}
                onChange={(e) => update(index, { value: e.target.value })}
              />
            </label>
          )}
          <label>
            {t('Due date')}
            <input
              type="date"
              value={stage.dueOn}
              onChange={(e) => update(index, { dueOn: e.target.value })}
            />
          </label>
          <button type="button" onClick={() => change(value.filter((_, n) => n !== index))}>
            {t('Remove installment')}
          </button>
        </div>
      ))}
      <button
        type="button"
        disabled={value.length >= 100}
        onClick={() => change([...value, { label: '', kind: 'remainder', value: '', dueOn: '' }])}
      >
        {t('Add installment')}
      </button>
    </fieldset>
  );
}
