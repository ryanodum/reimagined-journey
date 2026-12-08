import {RecordedPayment} from './RecordedPayment';
import { useEffect, useRef, useState } from 'react';
import {useFieldConnection} from './field/connection';
import { FieldText as Text } from './FieldText';
import { TextInput, Switch, View, ScrollView } from 'react-native';
import * as Crypto from 'expo-crypto';
import { graph, request, describe, type Viewer } from './transport';
import { Button, Heading, Input, Loading, s } from './ui';
import { SignaturePad, type Point } from './Signature';
import {money,reusableCommand} from './quotes';
import { useLanguage } from './locale';
type Invoice = {
  id: string;
  number: string; clientName?:string|null; outstandingMinor:string;
  revision: number;
  state: string;
  currency: string;
  totalMinor: string;
  canRecord:boolean;
  availableMinor:string;
};
type InvoicePage = { items: Invoice[]; nextCursor: string | null; today: string };
const invoicePage = 'query SignableInvoices($input:BillingInvoicePageInput!){page:financialInvoicePage(input:$input)}';
type SignedLine={description:string;quantity:string;netMinor:string};
type Review={invoice:Invoice;lines:SignedLine[];today:string};
export function SignInvoice({viewer,jobId,issuedId,onPaymentStep,drawingChanged}: {viewer: Viewer;jobId?:string;issuedId?:string;onPaymentStep?:(id:string)=>void;drawingChanged?:(ink:boolean)=>void}) {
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
  const [review,setReview]=useState<Review|null>(null), [paidStep,setPaidStep]=useState(false);
  const [detailRound,refreshDetail]=useState(0);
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
        input: { jobId,status: 'signable', first: 30, search: term, after },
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
    if (!online) {
      setLoading(false);
      setCheckingInvoice(false);
    } else {
      void loadPage(appliedSearch);
    }
    return () => { generation.current++; };
  }, [online]);
  const reviewId=invoice?.id ?? issuedId;
  useEffect(()=>{
    let live=true;
    if (!online || !reviewId) return;
    setCheckingInvoice(true);
    request<Review>('/v1/field/invoices/'+reviewId+'/signature-review','GET').then(r=>{
      if (!live) return;
      if (currentInvoice.current && r.invoice.revision!==currentInvoice.current.revision) {
        setStrokes([]);setSigner('');setConsent(false);setKey(Crypto.randomUUID());
      }
      setReview(r);setInvoice(r.invoice);setToday(r.today);
    }).catch(e=>{
      if (!live) return;
      setReview(null);
      if (['NOT_FOUND','FORBIDDEN','403','404'].includes(e?.code)) {
        setInvoice(undefined);setStrokes([]);setConsent(false);setSigner('');setPaidStep(false);
        setStatus(tx('Review the current invoice before signing.', 'Revisa la factura actual antes de firmar.'));
      } else setStatus(describe(e));
    })
      .finally(()=>{if(live)setCheckingInvoice(false);});
    return ()=>{live=false;};
  },[online,reviewId,detailRound]);
  function change() {
    setKey(Crypto.randomUUID());
    setStatus('');
  }
  async function sign() {
    if (!invoice || !online || checkingInvoice || review?.invoice.id!==invoice.id || review.invoice.revision!==invoice.revision) return;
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
      if (jobId) {setPaidStep(true);onPaymentStep?.(invoice.id);refreshDetail(n=>n+1);} else {setInvoice(undefined);setReview(null);}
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
      <Heading>{jobId ? paidStep ? tx('Pay','Pagar') : tx('Customer sign','Firma del cliente') : tx('Sign an invoice', 'Firmar una factura')}</Heading>
      {!!status && <Text accessibilityLiveRegion="polite">{status}</Text>}
      {!online && <Text accessibilityLiveRegion="polite">{tx('Connect to view current invoices or submit a signature.', 'Conéctate para ver las facturas actuales o enviar una firma.')}</Text>}
      {!invoice && issuedId ? <Button onPress={()=>refreshDetail(n=>n+1)}>{tx('Load invoice','Cargar factura')}</Button> : !invoice ? (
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
              setPaidStep(false);setReview(null);setInvoice(i);
            }}
          >
            {[i.number,i.clientName,money(i.outstandingMinor,i.currency)].filter(Boolean).join(' · ')}
          </Button>
        ))}
          {nextCursor && <Button disabled={!online || loading} onPress={() => void loadPage(appliedSearch, nextCursor)}>
            {tx('Load more invoices', 'Cargar más facturas')}
          </Button>}
        </View>
      ) : (
        <View style={{ gap: 12 }}>
          <Heading small>{invoice.number}</Heading>
          {online && review?.invoice.id===invoice.id && !checkingInvoice && (!jobId || paidStep) && <RecordedPayment quickMethods={!!jobId} key={viewer.tenantId + viewer.memberId + invoice.id} viewer={viewer} invoice={invoice} today={today}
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
          {review?.invoice.id===invoice.id && review.lines.map((l,i)=><Text key={i}>{l.quantity+' × '+l.description+' · '+money(l.netMinor,invoice.currency)}</Text>)}
          {!checkingInvoice && !review && <Button onPress={()=>refreshDetail(n=>n+1)}>{tx('Load invoice lines','Cargar partidas')}</Button>}
          {review?.invoice.id===invoice.id && (!jobId || paidStep) && online && invoice.state==='issued' && <PayLink invoice={invoice}/>}
          {jobId && !paidStep && <Button disabled={!online || busy || checkingInvoice || review?.invoice.id!==invoice.id}
            onPress={()=>{setPaidStep(true);onPaymentStep?.(invoice.id);}}>
            {tx('Skip signature → Pay','Omitir firma → Pagar')}
          </Button>}
          {!paidStep && <>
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
            active={v=>{setDrawing(v);drawingChanged?.(v);}}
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
          <Button disabled={!online || !review || review.invoice.id!==invoice.id || review.invoice.revision!==invoice.revision || checkingInvoice || busy || !consent || !signer.trim() || !strokes.length} onPress={() => void sign()}>
            {tx('Save signed invoice', 'Guardar factura firmada')}
          </Button>
          </>}
          {!issuedId && <Button onPress={() => {setInvoice(undefined);setPaidStep(false);setReview(null);}} variant="text">
            {tx('Back', 'Volver')}
          </Button>}
        </View>
      )}
    </ScrollView>
  );
}

function PayLink({invoice}:{invoice:Invoice}) {
  const {language}=useLanguage(), es=language==='es';
  const [recipients,setRecipients]=useState<{id:string;name:string;channel:string}[]|null>(null),
    [notice,setNotice]=useState(''),[busy,setBusy]=useState(false);
  const key=useRef(reusableCommand());
  return <View style={s.stack}><Button disabled={busy} onPress={async()=>{
    setBusy(true);setNotice('');
    try {
      const {invoiceDeliveryWorkspace:r}=await graph<{invoiceDeliveryWorkspace:{recipients:{id:string;name:string;channel:string}[]}}>(
        'query($id:ID){invoiceDeliveryWorkspace(invoiceId:$id)}',{id:invoice.id});
      setRecipients(r.recipients);
      if (!r.recipients.length) setNotice(es?'No hay destinatarios disponibles.':'No eligible billing contacts.');
    } catch(e){setNotice(describe(e));} finally {setBusy(false);}
  }}>{es?'Enviar enlace de pago':'Send pay link'}</Button>
  {recipients?.map(r=><Button key={r.id+r.channel} disabled={busy} onPress={async()=>{
    setBusy(true);setNotice('');
    try {const input={invoiceId:invoice.id,expectedRevision:invoice.revision,contactId:r.id,channel:r.channel,includePdf:false};
      await graph('mutation($i:SendInvoiceInput!){deliverInvoice(input:$i)}',{i:{...input,commandId:key.current(input)}});
      setRecipients(null);setNotice(es?'Enlace de pago en cola.':'Pay link queued.');
    } catch(e){setNotice(describe(e));} finally {setBusy(false);}
  }}>{(r.channel==='sms'?'SMS':'Email')+' · '+r.name}</Button>)}
  {!!notice && <Text accessibilityLiveRegion="polite">{notice}</Text>}</View>;
}
