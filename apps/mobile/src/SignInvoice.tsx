import {RecordedPayment} from './RecordedPayment';
import { useEffect, useRef, useState } from 'react';
import {useFieldConnection} from './field/connection';
import { FieldText as Text } from './FieldText';
import { TextInput, Switch, View, ScrollView } from 'react-native';
import * as Crypto from 'expo-crypto';
import { graph, describe, type Viewer } from './transport';
import { Button, Heading, Input, Loading, s } from './ui';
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
type InvoicePage = { items: Invoice[]; nextCursor: string | null; today: string };
const invoicePage = 'query SignableInvoices($input:BillingInvoicePageInput!){page:financialInvoicePage(input:$input)}';
export function SignInvoice({viewer}: {viewer: Viewer}) {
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
  const online = useFieldConnection();
  const [search, setSearch] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState('');
  const [checkingInvoice, setCheckingInvoice] = useState(false);
  const generation = useRef(0);
  const currentInvoice = useRef(invoice);
  currentInvoice.current = invoice;

  async function loadPage(term: string, after?: string) {
    const current = ++generation.current;
    setLoading(true);
    setListError('');
    if (!after) {
      setInvoices([]);
      setNextCursor(null);
      setAppliedSearch(term);
    }
    try {
      const { page } = await graph<{ page: InvoicePage }>(invoicePage, {
        input: { status: 'signable', first: 30, search: term, after },
      });
      if (generation.current !== current) return;
      setToday(page.today);
      setNextCursor(page.nextCursor);
      setInvoices((previous) => {
        if (!after) return page.items;
        const rows = new Map(previous.map((row) => [row.id, row]));
        for (const row of page.items) rows.set(row.id, row);
        return [...rows.values()];
      });
    } catch (error) {
      if (generation.current === current) {
        // A change to scope can invalidate a cursor. Retry from the beginning
        // so old records never outlive the request that authorized them.
        setInvoices([]);
        setNextCursor(null);
        setListError(describe(error));
      }
    } finally {
      if (generation.current === current) setLoading(false);
    }
  }
  useEffect(() => {
    let live = true;
    if (!online) {
      setLoading(false);
      setCheckingInvoice(false);
    } else {
      void loadPage(appliedSearch);
      const selected = currentInvoice.current;
      if (selected) {
        // Signing requires the current revision. Keep offline strokes only when
        // the selected invoice remains visible, eligible and unchanged.
        setCheckingInvoice(true);
        void graph<{ row: Invoice | null }>('query SignableInvoice($id:ID!){row:financialInvoiceDetail(invoiceId:$id)}', {id:selected.id})
          .then(({row}) => {
            if (!live || currentInvoice.current?.id !== selected.id) return;
            if (!row || !['issued','paid'].includes(row.state) || row.revision !== selected.revision) {
              setSigner(''); setStrokes([]); setConsent(false); setKey(Crypto.randomUUID());
              setStatus(tx('Review the current invoice before signing.', 'Revisa la factura actual antes de firmar.'));
            }
            setInvoice(row && ['issued','paid'].includes(row.state) ? row : undefined);
          })
          .catch((error) => {
            if (live && currentInvoice.current?.id === selected.id) {
              setInvoice(undefined); setSigner(''); setStrokes([]); setConsent(false);
              setStatus(describe(error));
            }
          })
          .finally(() => { if (live) setCheckingInvoice(false); });
      }
    }
    return () => { live = false; generation.current++; };
  }, [online]);
  function change() {
    setKey(Crypto.randomUUID());
    setStatus('');
  }
  async function sign() {
    if (!invoice || !online || checkingInvoice) return;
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
      {!online && <Text accessibilityLiveRegion="polite">{tx('Connect to view current invoices or submit a signature.', 'Conéctate para ver las facturas actuales o enviar una firma.')}</Text>}
      {!invoice ? (
        <View style={s.stack}>
          <Input label={tx('Invoice number or client', 'Número de factura o cliente')} value={search} onChangeText={setSearch} />
          <Button disabled={!online} onPress={() => void loadPage(search.trim())}>
            {tx('Search invoices', 'Buscar facturas')}
          </Button>
          {!!appliedSearch && <Button variant="text" disabled={!online} onPress={() => {setSearch(''); void loadPage('');}}>
            {tx('Clear search', 'Borrar búsqueda')}
          </Button>}
          {loading && <Loading />}
          {!!listError && <><Text accessibilityLiveRegion="polite">{listError}</Text>
            <Button disabled={!online || loading} onPress={() => void loadPage(appliedSearch)}>{tx('Try again', 'Reintentar')}</Button></>}
          {online && !loading && !listError && !invoices.length && !nextCursor &&
            <Text>{tx('No invoices match this view.', 'Ninguna factura coincide con esta vista.')}</Text>}
          {invoices.map((i) => (
          <Button
            key={i.id}
            disabled={!online}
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
        ))}
          {nextCursor && <Button disabled={!online || loading} onPress={() => void loadPage(appliedSearch, nextCursor)}>
            {tx('Load more invoices', 'Cargar más facturas')}
          </Button>}
        </View>
      ) : (
        <View style={{ gap: 12 }}>
          <Heading small>{invoice.number}</Heading>
          {online && !checkingInvoice && <RecordedPayment key={viewer.tenantId + viewer.memberId + invoice.id} viewer={viewer} invoice={invoice} today={today}
            onRecorded={next => {
              setInvoice(current => current?.id === invoice.id ? {...current, ...next} : current);
              setInvoices(list => list.map(row => row.id === invoice.id ? {...row, ...next} : row));
            }}
            refreshInvoice={async () => {
              const {row} = await graph<{row: Invoice | null}>(
                'query MobilePaymentBalance($id:ID!){row:financialInvoiceDetail(invoiceId:$id)}', {id:invoice.id},
              );
              setInvoice(current => current?.id === invoice.id ? row ?? undefined : current);
              setInvoices(list => row ? list.map(item => item.id === invoice.id ? row : item) : list.filter(item => item.id !== invoice.id));
            }}/>}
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
          <Button disabled={!online || checkingInvoice || busy || !consent || !signer.trim() || !strokes.length} onPress={() => void sign()}>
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
