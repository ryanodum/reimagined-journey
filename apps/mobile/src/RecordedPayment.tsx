import { useRef, useState } from 'react';
import { FieldText as Text } from './FieldText';
import { View, TextInput } from 'react-native';
import * as Crypto from 'expo-crypto';
import {
  recordedPaymentMethods,
  type RecordedPaymentMethod,
} from '../../../packages/contracts/src/recorded-payments';
import { graph, describe } from './transport';
import { useLanguage } from './locale';
import { Heading, Button, s } from './ui';
type Invoice = { id: string; currency: string; availableMinor: string; canRecord: boolean; state: string };
const spanish: Record<RecordedPaymentMethod, string> = {
  cash: 'Efectivo',
  check: 'Cheque',
  bank_transfer: 'Transferencia bancaria',
  external_card: 'Tarjeta externa',
  venmo: 'Venmo',
  zelle: 'Zelle',
  paypal: 'PayPal',
  other: 'Otro',
};
export function RecordedPayment({
  invoice,
  today,
  onRecorded,
}: {
  invoice: Invoice;
  today: string;
  onRecorded: (p: { state: string; availableMinor: string }) => void;
}) {
  const { language } = useLanguage(),
    es = language === 'es',
    tr = (en: string, sp: string) => (es ? sp : en);
  const [open, setOpen] = useState(false),
    [method, choose] = useState<RecordedPaymentMethod>('cash'),
    [value, setValue] = useState(''),
    [date, setDate] = useState(today),
    [reference, setRef] = useState(''),
    [status, setStatus] = useState(''),
    [busy, setBusy] = useState(false);
  const pending = useRef<{ values: string; id: string } | null>(null);
  if (!invoice.canRecord || invoice.state !== 'issued')
    return status ? <Text accessibilityLiveRegion="polite">{status}</Text> : null;
  async function record() {
    setBusy(true);
    setStatus('');
    try {
      const digits =
        new Intl.NumberFormat('en', { style: 'currency', currency: invoice.currency }).resolvedOptions()
          .maximumFractionDigits ?? 2;
      const match = /^(\d{1,15})(?:[.,](\d+))?$/.exec(value.trim());
      if (!match || (match[2]?.length ?? 0) > digits)
        throw new Error(tr('Enter a valid amount.', 'Introduce un importe válido.'));
      const amount =
        BigInt(match[1]) * 10n ** BigInt(digits) + BigInt((match[2] ?? '').padEnd(digits, '0') || '0');
      if (amount <= 0n || amount > BigInt(invoice.availableMinor))
        throw new Error(
          tr('Amount exceeds the available invoice balance.', 'El importe supera el saldo disponible.')
        );
      const input = {
        invoiceId: invoice.id,
        method,
        amountMinor: String(amount),
        receivedOn: date,
        reference,
      };
      const values = JSON.stringify(input);
      if (pending.current?.values !== values) pending.current = { id: Crypto.randomUUID(), values };
      const r = await graph<{
        recordExternalPayment: { invoice: { state: string; availableMinor: string } };
      }>('mutation($i:FinancialRecordPayment!){recordExternalPayment(input:$i)}', {
        i: { ...input, commandId: pending.current.id },
      });
      pending.current = null;
      setValue('');
      setRef('');
      setOpen(false);
      setStatus(tr('Payment recorded.', 'Pago registrado.'));
      onRecorded(r.recordExternalPayment.invoice);
    } catch (e) {
      setStatus(describe(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={{ gap: 8 }}>
      {!open ? (
        <Button onPress={() => setOpen(true)}>
          {tr('Record a received payment', 'Registrar un pago recibido')}
        </Button>
      ) : (
        <>
          <Heading small>{tr('Record a received payment', 'Registrar un pago recibido')}</Heading>
          <Text>{tr('Payment method', 'Forma de pago')}</Text>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
            {(Object.keys(recordedPaymentMethods) as RecordedPaymentMethod[]).map((k) => (
              <Button variant={k === method ? 'primary' : 'text'} key={k} onPress={() => choose(k)}>
                {es ? spanish[k] : recordedPaymentMethods[k]}
              </Button>
            ))}
          </View>
          {[
            [tr('Amount', 'Importe'), value, setValue],
            [tr('Received on (YYYY-MM-DD)', 'Fecha de cobro (AAAA-MM-DD)'), date, setDate],
            [tr('Reference', 'Referencia'), reference, setRef],
          ].map(([label, v, update]) => (
            <View key={String(label)}>
              <Text>{String(label)}</Text>
              <TextInput
                accessibilityLabel={String(label)}
                style={s.input}
                value={String(v)}
                onChangeText={update as (x: string) => void}
              />
            </View>
          ))}
          <Button disabled={busy} variant="primary" onPress={() => void record()}>
            {tr('Record payment', 'Registrar pago')}
          </Button>
          <Button disabled={busy} onPress={() => setOpen(false)}>
            {tr('Cancel', 'Cancelar')}
          </Button>
        </>
      )}
      {!!status && <Text accessibilityLiveRegion="polite">{status}</Text>}
    </View>
  );
}
