import {RecordedPayment} from './RecordedPayment';
import { useEffect, useState } from 'react';
import { FieldText as Text } from './FieldText';
import { TextInput, Switch, View, ScrollView } from 'react-native';
import * as Crypto from 'expo-crypto';
import { graph, describe } from './transport';
import { Button, Heading, s } from './ui';
import { SignaturePad, type Point } from './Signature';
import {money} from './quotes';
import { useLanguage } from './locale';
type Invoice = {
  id: string;
  number: string;
  revision: number;
  state: string;
  currency: string;
  totalMinor: string;
  canRecord:boolean;
  availableMinor:string;
};
export function SignInvoice() {
  const { language } = useLanguage(),
    es = language === 'es',
    tx = (en: string, sp: string) => (es ? sp : en),
    [invoices, setInvoices] = useState<Invoice[]>([]),
    [today,setToday]=useState(''),
    [invoice, setInvoice] = useState<Invoice>(),
    [signer, setSigner] = useState(''),
    [strokes, setStrokes] = useState<Point[][]>([]),
    [consent, setConsent] = useState(false),
    [drawing, setDrawing] = useState(false),
    [busy, setBusy] = useState(false),
    [status, setStatus] = useState(''),
    [key, setKey] = useState(Crypto.randomUUID);
  useEffect(() => {
    graph<{ financialWorkspace: { invoices: Invoice[];today:string } }>('{financialWorkspace}')
      .then((r) => {setToday(r.financialWorkspace.today);setInvoices(r.financialWorkspace.invoices.filter((i)=>['issued','paid'].includes(i.state)));})
      .catch((e) => setStatus(describe(e)));
  }, []);
  function change() {
    setKey(Crypto.randomUUID());
    setStatus('');
  }
  async function sign() {
    if (!invoice) return;
    setBusy(true);
    try {
      await graph('mutation($i:InvoiceSignInput!){signInvoiceOnDevice(input:$i)}', {
        i: {
          invoiceId: invoice.id,
          commandId: key,
          expectedRevision: invoice.revision,
          signer,
          strokes,
          consented: consent,
          language: es ? 'es' : 'en',
        },
      });
      setInvoice(undefined);
      setStatus(
        tx('Signed PDF saved to the invoice notes.', 'PDF firmado guardado en las notas de la factura.')
      );
    } catch (e) {
      setStatus(describe(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <ScrollView scrollEnabled={!drawing} contentContainerStyle={{ padding: 12, gap: 12 }}>
      <Heading>{tx('Sign an invoice', 'Firmar una factura')}</Heading>
      {!!status && <Text accessibilityLiveRegion="polite">{status}</Text>}
      {!invoice ? (
        invoices.map((i) => (
          <Button
            key={i.id}
            onPress={() => {
              change();
              setSigner('');
              setConsent(false);
              setStrokes([]);
              setInvoice(i);
            }}
          >
            {i.number}
          </Button>
        ))
      ) : (
        <View style={{ gap: 12 }}>
          <Heading small>{invoice.number}</Heading>
          <RecordedPayment key={invoice.id} invoice={invoice} today={today} onRecorded={next=>{setInvoice({...invoice,...next});setInvoices(list=>list.map(row=>row.id===invoice.id?{...row,...next}:row));}}/>
          <Text>
            {tx('Total', 'Total') +
              ' ' +
              money(invoice.totalMinor, invoice.currency)}
          </Text>
          <Text>{tx('Customer name', 'Nombre del cliente')}</Text>
          <TextInput
            accessibilityLabel={tx('Customer name', 'Nombre del cliente')}
            value={signer}
            onChangeText={(v) => {
              change();
              setSigner(v);
            }}
            style={s.input}
          />
          <SignaturePad
            strokes={strokes}
            update={(v) => {
              change();
              setStrokes(v);
            }}
            active={setDrawing}
          />
          <Button
            variant="text"
            onPress={() => {
              change();
              setStrokes([]);
            }}
          >
            {tx('Clear signature', 'Borrar firma')}
          </Button>
          <Text>
            {tx(
              'I acknowledge this invoice and consent to signing it electronically.',
              'Reconozco esta factura y doy mi consentimiento para firmarla electrónicamente.'
            )}
          </Text>
          <Switch
            accessibilityLabel={tx('I consent to signing', 'Doy mi consentimiento para firmar')}
            value={consent}
            onValueChange={(v) => {
              change();
              setConsent(v);
            }}
          />
          <Button disabled={busy || !consent || !signer.trim() || !strokes.length} onPress={() => void sign()}>
            {tx('Save signed invoice', 'Guardar factura firmada')}
          </Button>
          <Button onPress={() => setInvoice(undefined)} variant="text">
            {tx('Back', 'Volver')}
          </Button>
        </View>
      )}
    </ScrollView>
  );
}
