import { useEffect, useRef, useState } from 'react';
import { FieldText as Text } from './FieldText';
import { View, TextInput } from 'react-native';
import {
  recordedPaymentMethods,
  type RecordedPaymentMethod,
  type ReceivedPaymentIntent,
} from '../../../packages/contracts/src/recorded-payments';
import { paymentIntents } from './payment-intents';
import type { ReceiptSlot } from './receipt-store';
import { minorText } from './quotes';
import { LocalDateTime } from './field/LocalDateTime';
import { formatMinorMoney } from './locale-text';
import { graph, describe, type Viewer } from './transport';
import { useLanguage } from './locale';
import { Heading, Button, s } from './ui';

type Invoice = {
  id: string;
  currency: string;
  availableMinor: string;
  canRecord: boolean;
  state: string;
};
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
  viewer,
  invoice,
  today,quickMethods=false,
  onRecorded,
  refreshInvoice,
}: {
  viewer: Viewer;
  invoice: Invoice;
  today: string;quickMethods?:boolean;
  onRecorded: (p: { state: string; availableMinor: string }) => void;
  refreshInvoice: () => Promise<void>;
}) {
  const { language } = useLanguage(),
    es = language === 'es';
  const tr = (en: string, sp: string) => (es ? sp : en);
  const [open, setOpen] = useState(false),
    [ready, setReady] = useState(false),
    [method, choose] = useState<RecordedPaymentMethod>('cash'),
    [value, setValue] = useState(''),
    [date, setDate] = useState(today),
    [reference, setRef] = useState(''),
    [status, setStatus] = useState(''),
    [error, setError] = useState(''),
    [needsRefresh, setNeedsRefresh] = useState(false),
    [busy, setBusy] = useState(false),
    [pending, setPending] = useState<ReceivedPaymentIntent | null>(null),
    [confirmSeparate, setConfirmSeparate] = useState(false),
    [attempt, setAttempt] = useState(0);
  const previousId = useRef<string | null>(null);
  const active = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  function showSlot(slot: ReceiptSlot | null) {
    previousId.current = slot?.commandId ?? null;
    setPending(slot?.input ? {commandId: slot.commandId, input: slot.input} : null);
  }
  const canStart = invoice.canRecord && invoice.state === 'issued';
  useEffect(() => {
    let live = true;
    if (!invoice.canRecord) return;
    setReady(false);
    setError('');
    paymentIntents(viewer)
      .then(store => store.read(invoice.id))
      .then((intent) => {
        if (live) {
          showSlot(intent);
          setReady(true);
        }
      })
      .catch(() => {
        if (live) setError(tr('Saved payment confirmations could not be opened. Try again.',
          'No se pudieron abrir las confirmaciones de pago guardadas. Inténtalo de nuevo.'));
      });
    return () => {
      live = false;
    };
  }, [viewer.tenantId, viewer.memberId, invoice.id, invoice.canRecord, attempt]);

  async function refresh() {
    try {
      await refreshInvoice();
      setNeedsRefresh(false);
    } catch {
      setNeedsRefresh(true);
    }
  }
  function newInput() {
    const digits =
      new Intl.NumberFormat('en', {
        style: 'currency',
        currency: invoice.currency,
      }).resolvedOptions().maximumFractionDigits ?? 2;
    const match = /^(\d{1,15})(?:[.,](\d+))?$/.exec(value.trim());
    if (!match || (match[2]?.length ?? 0) > digits)
      throw Error(tr('Enter a valid amount.', 'Introduce un importe válido.'));
    const amount =
      BigInt(match[1]) * 10n ** BigInt(digits) + BigInt((match[2] ?? '').padEnd(digits, '0') || '0');
    if (amount <= 0n || amount > BigInt(invoice.availableMinor))
      throw Error(
        tr('Amount exceeds the available invoice balance.', 'El importe supera el saldo disponible.'),
      );
    const day = new Date(date + 'T00:00:00.000Z');
    if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== date)
      throw Error(tr('Enter a valid payment date.', 'Introduce una fecha de cobro válida.'));
    return {
      invoiceId: invoice.id,
      method,
      amountMinor: String(amount),
      receivedOn: date,
      reference: reference.trim(),
    };
  }
  async function record() {
    if (active.current || !ready || !invoice.canRecord) return;
    active.current = true;
    setBusy(true);
    setStatus('');
    setError('');
    try {
      const store = await paymentIntents(viewer);
      let intent = pending;
      if (intent) {
        const current = await store.read(invoice.id);
        if (!current?.input || current.commandId !== intent.commandId) {
          showSlot(current);
          setOpen(false);
          await refresh();
          return;
        }
      } else {
        if (!canStart || needsRefresh) return;
        const reservation = await store.begin(newInput(), previousId.current);
        showSlot(reservation.slot);
        if (!reservation.slot.input) {
          setOpen(false);
          setStatus(tr('The invoice payments changed. Review the current balance before recording another payment.',
            'Los pagos de la factura han cambiado. Revisa el saldo actual antes de registrar otro pago.'));
          await refresh();
          return;
        }
        intent = {commandId: reservation.slot.commandId, input: reservation.slot.input};
        // A second form may already have started a different receipt for this invoice.
        // Show its original details for confirmation before sending anything.
        if (!reservation.created) return;
      }
      const result = await graph<{
        recordExternalPayment: {
          invoice: { state: string; availableMinor: string };
        };
      }>('mutation($i:FinancialRecordPayment!){recordExternalPayment(input:$i)}', {
        i: { ...intent.input, commandId: intent.commandId },
      });
      // If the operator has already left this screen, keep the receipt for confirmation
      // on return. An invisible network response cannot tell them that funds posted.
      if (!mounted.current) return;
      onRecorded(result.recordExternalPayment.invoice);
      setStatus(tr('Payment recorded.', 'Pago registrado.'));
      try {
        showSlot(await store.finish(invoice.id, intent.commandId));
        setConfirmSeparate(false);
        setValue('');
        setRef('');
        setOpen(false);
      } catch {
        setError(
          tr(
            'The confirmation is still saved on this device. Check it again to finish.',
            'La confirmación sigue guardada en este dispositivo. Compruébala de nuevo para terminar.',
          ),
        );
      }
      await refresh();
    } catch (e) {
      setError(describe(e));
    } finally {
      active.current = false;
      setBusy(false);
    }
  }
  async function separate() {
    if (!pending || active.current) return;
    active.current = true;
    setBusy(true);
    try {
      const store = await paymentIntents(viewer);
      showSlot(await store.finish(invoice.id, pending.commandId));
      setConfirmSeparate(false);
      setOpen(false);
      setValue('');
      setRef('');
      setError('');
      setStatus('');
      await refresh();
    } catch (e) {
      setError(describe(e));
    } finally {
      active.current = false;
      setBusy(false);
    }
  }
  if (!invoice.canRecord && !status) return null;
  return (
    <View style={{ gap: 8 }}>
      {!!status && <Text accessibilityLiveRegion="polite">{status}</Text>}
      {!!error && <Text accessibilityRole="alert">{error}</Text>}
      {needsRefresh && (
        <>
          <Text accessibilityRole="alert">
            {tr('Invoice balance could not be refreshed.', 'No se pudo actualizar el saldo de la factura.')}
          </Text>
          <Button disabled={busy} onPress={() => void refresh()}>
            {tr('Refresh invoice balance', 'Actualizar saldo de la factura')}
          </Button>
        </>
      )}
      {!ready && !!error && (
        <Button onPress={() => setAttempt((n) => n + 1)}>{tr('Try again', 'Reintentar')}</Button>
      )}
      {ready && invoice.canRecord && pending ? (
        <>
          <Heading small>{tr('Check the previous payment', 'Comprueba el pago anterior')}</Heading>
          <Text>
            {formatMinorMoney(pending.input.amountMinor, invoice.currency, language)} ·{' '}
            {es ? spanish[pending.input.method] : recordedPaymentMethods[pending.input.method]} ·{' '}
            {pending.input.receivedOn}
          </Text>
          {!!pending.input.reference && <Text>{pending.input.reference}</Text>}
          <Text>
            {tr(
              'Checking reuses the original receipt and prevents a second entry.',
              'Al comprobar el pago se reutiliza el recibo original para evitar registrarlo dos veces.',
            )}
          </Text>
          <Button disabled={busy} variant="primary" onPress={() => void record()}>
            {tr('Check payment confirmation', 'Comprobar confirmación del pago')}
          </Button>
          {confirmSeparate ? (
            <>
              <Text>
                {tr(
                  'The earlier payment may already be recorded. Check the invoice history before starting a separate payment.',
                  'Puede que el pago anterior ya esté registrado. Revisa el historial de la factura antes de iniciar otro pago.',
                )}
              </Text>
              <Button disabled={busy} onPress={() => void separate()}>
                {tr('I checked the invoice history', 'He revisado el historial de la factura')}
              </Button>
              <Button disabled={busy} onPress={() => setConfirmSeparate(false)}>
                {tr('Cancel', 'Cancelar')}
              </Button>
            </>
          ) : (
            <Button disabled={busy} variant="text" onPress={() => setConfirmSeparate(true)}>
              {tr('Start a separate payment', 'Iniciar un pago distinto')}
            </Button>
          )}
        </>
      ) : (
        ready &&
        canStart &&
        !needsRefresh &&
        (!open ? (
          <View style={s.row}>{(quickMethods ? ['cash','check'] as const : ['other'] as const).map(k=>
            <Button key={k} disabled={busy} onPress={()=>{
              choose(k==='other'?'cash':k);
              setValue(minorText(invoice.availableMinor,invoice.currency));setDate(today);setRef('');
              setOpen(true);setStatus('');setError('');
            }}>{k==='cash'?tr('Cash','Efectivo'):k==='check'?tr('Check','Cheque'):tr('Record a received payment', 'Registrar un pago recibido')}</Button>)}</View>
        ) : (
          <>
            <Heading small>{tr('Record a received payment', 'Registrar un pago recibido')}</Heading>
            <Text>{tr('Payment method', 'Forma de pago')}</Text>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
              {(Object.keys(recordedPaymentMethods) as RecordedPaymentMethod[]).map((k) => (
                <Button
                  disabled={busy}
                  variant={k === method ? 'primary' : 'text'}
                  key={k}
                  onPress={() => choose(k)}
                >
                  {es ? spanish[k] : recordedPaymentMethods[k]}
                </Button>
              ))}
            </View>
            {(
              [
                [tr('Amount', 'Importe'), value, setValue, 20],
                [method==='check' ? tr('Check #','N.º de cheque') : tr('Reference', 'Referencia'), reference, setRef, 200],
              ] as const
            ).map(([label, v, update, maxLength]) => (
              <View key={label}>
                <Text>{label}</Text>
                <TextInput
                  editable={!busy}
                  keyboardType={update===setValue?'decimal-pad':'default'}
                  accessibilityLabel={label}
                  style={s.input}
                  value={v}
                  onChangeText={update}
                  maxLength={maxLength}
                />
              </View>
            ))}
            <LocalDateTime label={tr('Received on','Fecha de cobro')} value={date} onChange={setDate} disabled={busy}/>
            <Button disabled={busy} variant="primary" onPress={() => void record()}>
              {tr('Record payment', 'Registrar pago')}
            </Button>
            <Button disabled={busy} onPress={() => setOpen(false)}>
              {tr('Cancel', 'Cancelar')}
            </Button>
          </>
        ))
      )}
    </View>
  );
}
