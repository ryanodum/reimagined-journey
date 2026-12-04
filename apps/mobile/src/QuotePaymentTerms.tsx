import { View } from 'react-native';
import type { QuoteInstallment } from '../../../packages/contracts/src/quote-proposal';
import { Button, Heading, Input, s } from './ui';
import { fromMoney, minorText } from './quotes';
import { t } from './locale';

type StageDraft = { label: string; kind: QuoteInstallment['kind']; value: string; due: string };
export function mobileStages(terms: QuoteInstallment[], currency: string): StageDraft[] {
  return terms.map((v) => ({
    label: v.label,
    kind: v.kind,
    value:
      v.kind === 'fixed'
        ? minorText(v.amountMinor ?? '0', currency)
        : v.kind === 'percentage'
          ? minorText(String(v.basisPoints ?? 0), 'USD')
          : '',
    due: v.dueOn ?? '',
  }));
}
export function stageTerms(stages: StageDraft[], currency: string): QuoteInstallment[] {
  return stages.map((v) => ({
    label: v.label,
    kind: v.kind,
    dueOn: v.due || null,
    ...(v.kind === 'fixed'
      ? { amountMinor: fromMoney(v.value || '0', currency) }
      : v.kind === 'percentage'
        ? { basisPoints: Number(fromMoney(v.value || '0', 'USD')) }
        : {}),
  }));
}
export default function QuotePaymentTerms({
  rows,
  change,
  currency,
  editable,
}: {
  rows: StageDraft[];
  change: (rows: StageDraft[]) => void;
  currency: string;
  editable: boolean;
}) {
  const update = (i: number, patch: Partial<StageDraft>) =>
    change(rows.map((r, n) => (n === i ? { ...r, ...patch } : r)));
  return (
    <View style={s.section}>
      <Heading small>{t('Payment schedule')}</Heading>
      {rows.map((r, i) => (
        <View key={i} style={s.section}>
          <Input
            label={t('Installment name')}
            editable={editable}
            value={r.label}
            onChangeText={(label) => update(i, { label })}
          />
          <View style={s.row}>
            {(['fixed', 'percentage', 'remainder'] as const).map((kind) => (
              <Button
                key={kind}
                disabled={!editable}
                variant={kind === r.kind ? 'primary' : 'text'}
                onPress={() => update(i, { kind, value: '' })}
              >
                {kind === 'fixed'
                  ? t('Fixed amount')
                  : kind === 'percentage'
                    ? t('Percentage')
                    : t('Remaining balance')}
              </Button>
            ))}
          </View>
          {r.kind !== 'remainder' && (
            <Input
              label={
                r.kind === 'fixed'
                  ? t('Installment amount') + ' (' + currency + ')'
                  : t('Installment percent')
              }
              editable={editable}
              value={r.value}
              keyboardType="decimal-pad"
              onChangeText={(value) => update(i, { value })}
            />
          )}
          <Input
            label={t('Installment due date')}
            placeholder={t('YYYY-MM-DD')}
            editable={editable}
            value={r.due}
            onChangeText={(due) => update(i, { due })}
          />
          <Button disabled={!editable} variant="text" onPress={() => change(rows.filter((_, n) => n !== i))}>
            {t('Remove installment')}
          </Button>
        </View>
      ))}
      <Button
        disabled={!editable || rows.length >= 100}
        variant="text"
        onPress={() => change([...rows, { label: '', kind: 'remainder', value: '', due: '' }])}
      >
        {t('Add installment')}
      </Button>
    </View>
  );
}
