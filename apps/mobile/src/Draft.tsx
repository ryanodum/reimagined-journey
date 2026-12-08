import QuotePaymentTerms,{mobileStages,stageTerms} from './QuotePaymentTerms';
import { MobileGalleryPicker, MobileSellerPicker, MobilePricebookPicker } from './QuotePickers';
import { t } from './locale';
import { useRef, useState } from 'react';
import { FieldText as Text } from './FieldText';
import { Image, View } from 'react-native';
import type { QuoteSection } from '../../../packages/contracts/src/quote-proposal';
import type { QuoteLineInput } from '../../../packages/contracts/src/quote-editor';
import {
  applyTemplate,
  fromMoney,
  minorText,
  money,
  reusableCommand,
  reviewChoices,
  saveQuote,
  saveTemplate,
  templates,
  type QuoteDraftInput,
  type Review,
  type StaffQuote,
  type Template,
} from './quotes';
import { RecordPhotoControl } from './field/PhotoMarkup';
import { describe, imageSource, upload, type MediaKind } from './transport';
import { commandId } from './upload';
import { Button, Check, Heading, Input, Notice, s } from './ui';
export type Page = 'Details' | 'Items' | 'Proposal' | 'Approve';
type Line = QuoteLineInput & { key: string; price: string; cost: string; fixedText?:string; percentText?:string };
const emptyLine = (): Line => ({
  key: commandId(),
  name: '',
  description: '',
  quantity: '1',
  price: '0.00',
  cost: '0.00',
  optional: false,
  preselected: false,
});
function draftLines(q: StaffQuote): Line[] {
  return q.lines.map((l) => ({
    key: l.id,
    id: l.id,
    name: l.name,
    description: l.description ?? '',
    quantity: l.quantity,
    price: minorText(l.unitPriceMinor, q.currency),
    cost: minorText(l.unitCostMinor, q.currency),
    markupRate: l.markupRate,
    optional: l.optional,
    preselected: l.preselected,
    imageId: l.imageId,
    catalogItemId: l.catalogItemId,
    optionId: l.optionId,
    sectionId: l.sectionId,
    taxBps: l.taxBps,
    useDocumentTax: l.useDocumentTax,
    discountBps: l.discountBps, fixedText:minorText(l.discountFixedMinor??'0',q.currency),percentText:minorText(String(l.discountBps??0)),
  }));
}
type Change =
  | 'salesperson'
  | 'terms'
  | 'clientMessage'
  | 'signatureRequired'
  | 'quoteFinancialTerms'
  | 'deposit'
  | 'display'
  | 'options'
  | 'lines'
  | 'sections'
  | 'reviews';
export function Draft({
  q,
  page,
  adopt,
  dirtyChanged, present,
  admin,
}: {
  present: () => void;
  admin: boolean;
  q: StaffQuote;
  page: Page;
  adopt: (q: StaffQuote, msg: string) => void;
  dirtyChanged: (v: boolean) => void;
}) {
  const [lines, setLines] = useState(() => draftLines(q)),
    [options,setOptions] = useState(()=>(q.options??[]).map(({id,name,summary,position,isRecommended})=>({id,name,summary,position,isRecommended}))),
    [sections, setSections] = useState<QuoteSection[]>(q.sections),
    [seller,setSeller]=useState(q.salespersonId),
    [terms, setTerms] = useState(q.terms ?? ''),
    [msg, setMsg] = useState(q.clientMessage ?? ''),
    [signature, setSignature] = useState(q.signatureRequired),
    [stages,setStages]=useState(()=>mobileStages(q.installmentTerms??[],q.currency)),
    [globalFixed,setGlobalFixed]=useState(minorText(q.globalDiscountFixedMinor??'0',q.currency)),
    [globalPct,setGlobalPct]=useState(minorText(String(q.globalDiscountBps??0),'USD')),
    [allowCard,setAllowCard]=useState(q.depositAllowCard ?? true),[allowAch,setAllowAch]=useState(q.depositAllowAch ?? false),
    [mode, setMode] = useState(q.depositMode),
    [amount, setAmount] = useState(minorText(q.depositAmountMinor, q.currency) || '0.00'),
    [bps, setBps] = useState(minorText(q.depositBps === null ? '0' : String(q.depositBps))),
    [display, setDisplay] = useState({
      showQuantity: q.showQuantity,
      showUnitPrice: q.showUnitPrice,
      showLineTotal: q.showLineTotal,
      showTotal: q.showTotal,
    });
  const [choices, setChoices] = useState<Review[] | null>(null),
    [reviewIds, setReviewIds] = useState(q.reviews.map((r) => r.id)),
    [available, setAvailable] = useState<Template[] | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [changed, setChanged] = useState<Change[]>([]);
  const [openLine, setOpenLine] = useState<string | null>(null);
  const key = useRef(reusableCommand());
  const [templateName, setTemplateName] = useState('');
  const has = (feature: string) => q.availableFeatures.includes(feature);
  const edit = has('FIN-002');
  const sectionAllowed = (kind: QuoteSection['kind']) =>
    has(
      {
        text: 'FIN-021',
        intro: 'FIN-022',
        items: 'FIN-002',
        gallery: 'FIN-023',
        attachments: 'FIN-023',
        reviews: 'FIN-024',
      }[kind]
    );
  function touch(k: Change) {
    setChanged((old) => (old.includes(k) ? old : [...old, k]));
    dirtyChanged(true);
    setNotice('');
  }
  function line(i: number, patch: Partial<Line>) {
    touch('lines');
    setLines((prev) => prev.map((l, index) => (index === i ? { ...l, ...patch } : l)));
  }
  function section(i: number, patch: Partial<QuoteSection>) {
    touch('sections');
    setSections((prev) => prev.map((v, index) => (index === i ? { ...v, ...patch } : v)));
  }
  function addSection(kind: QuoteSection['kind']) {
    touch('sections');
    setSections((old) => [
      ...old,
      { id: commandId(), kind, title: '', body: '', assetIds: [], headerImageId: null },
    ]);
  }
  async function work(fn: () => Promise<void>) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await fn();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }
  async function attach(kind: MediaKind, accept: (id: string) => void) {
    await work(async () => {
      const id = await upload(q.id, kind);
      if (id) {
        accept(id);
        setNotice(t('Upload complete. Save changes to include it in the quote.'));
      }
    });
  }
  function persist() {
    return work(async () => {
      const payload: QuoteDraftInput = {};
      if (changed.includes('lines'))
        payload.lines = lines.map((l) => {
          if (
            !l.name?.trim() ||
            !/^\d{1,10}(?:\.\d{1,6})?$/.test(l.quantity ?? '') ||
            Number(l.quantity) <= 0
          )
            throw new Error(t('Each item needs a name and a positive quantity.'));
          const { key: _, cost, price, markupRate, taxBps, useDocumentTax, discountBps, fixedText,percentText,discountFixedMinor, ...rest } = l;
          return {
            ...rest,
            name: rest.name?.trim(),
            ...(q.canEditPrices
              ? { unitPriceMinor: fromMoney(price, q.currency,true), taxBps, useDocumentTax, discountBps:percentText!==undefined?Number(fromMoney(percentText||'0','USD')):discountBps,discountFixedMinor:fixedText!==undefined?fromMoney(fixedText||'0',q.currency):discountFixedMinor }
              : {}),
            ...(q.canEditCosts
              ? { unitCostMinor: fromMoney(cost || '0', q.currency), markupRate }
              : {}),
          };
        });
      if (changed.includes('salesperson')) payload.salespersonId=seller;
      if (changed.includes('terms')) payload.terms = terms;
      if (changed.includes('clientMessage')) payload.clientMessage = msg;
      if (changed.includes('signatureRequired')) payload.signatureRequired = signature;
      if(changed.includes('quoteFinancialTerms')){
        payload.installmentTerms=stageTerms(stages,q.currency);
        payload.globalDiscountFixedMinor=fromMoney(globalFixed||'0',q.currency);
        payload.globalDiscountBps=Number(fromMoney(globalPct||'0','USD'));
      }
      if (changed.includes('deposit')) {
        payload.depositAllowCard=allowCard; payload.depositAllowAch=allowAch;
        payload.depositMode = mode;
        payload.depositAmountMinor = mode === 'fixed' ? fromMoney(amount, q.currency) : null;
        payload.depositBps = mode === 'percent' ? Number(fromMoney(bps)) : null;
        if (payload.depositBps !== null && payload.depositBps > 10000)
          throw new Error(t('Enter a deposit percentage from zero to 100.'));
      }
      if (changed.includes('display')) Object.assign(payload, display);
      if (changed.includes('options')) payload.options=options;
      if (changed.includes('sections')) payload.sections = sections;
      if (changed.includes('reviews')) payload.reviewIds = reviewIds;
      const updated = await saveQuote(q, payload, key.current([q.id, q.revision, payload]));
      adopt(updated, 'Quote changes saved.');
    });
  }
  return (
    <View style={s.section}>
      <Notice text={error} error />
      <Notice text={notice} />
      <Button disabled={busy || changed.length>0} variant="primary" onPress={present}>{t('Present to customer')}</Button>
      {page === 'Details' && (
        <>
          <Heading small>{t('Quote details')}</Heading>
          {has('FIN-025') && <MobileSellerPicker quote={q.id} selected={seller} onChange={v=>{setSeller(v);touch('salesperson');}}/>}
          <Input
            label={t('Client message')}
            value={msg}
            multiline
            editable={edit && !busy}
            onChangeText={(v) => {
              setMsg(v);
              touch('clientMessage');
            }}
          />
          <Input
            label={t('Terms')}
            value={terms}
            multiline
            editable={has('FIN-007') && !busy}
            onChangeText={(v) => {
              setTerms(v);
              touch('terms');
            }}
          />
          <Check
            checked={signature}
            disabled={!edit || busy}
            onPress={() => {
              setSignature(!signature);
              touch('signatureRequired');
            }}
          >
            {t('Require signature')}
          </Check>
          {q.canEditPrices && (
            <>
              <Text style={s.strong}>{t('Deposit')}</Text>
              <View style={s.row}>
                {(['none', 'fixed', 'percent'] as const).map((v) => (
                  <Button
                    key={v}
                    disabled={!edit || busy}
                    variant={v === mode ? 'primary' : 'secondary'}
                    onPress={() => {
                      setMode(v);
                      touch('deposit');
                    }}
                  >
                    {v === 'none'
                      ? t('No deposit')
                      : v === 'fixed'
                        ? t('Fixed amount')
                        : t('Percentage')}
                  </Button>
                ))}
              </View>
              {mode!=='none' && <>
                <Check disabled={!edit||busy} checked={allowCard} onPress={()=>{setAllowCard(!allowCard);touch('deposit');}}>{t('Accept cards for this deposit')}</Check>
                <Check disabled={!edit||busy} checked={allowAch} onPress={()=>{setAllowAch(!allowAch);touch('deposit');}}>{t('Accept US bank payment for this deposit')}</Check>
              </>}
              {mode === 'fixed' && (
                <Input
                  label={t('Deposit amount')}
                  keyboardType="decimal-pad"
                  editable={edit && !busy}
                  value={amount}
                  onChangeText={(v) => {
                    setAmount(v);
                    touch('deposit');
                  }}
                />
              )}
              {mode === 'percent' && (
                <Input
                  label={t('Deposit percent')}
                  keyboardType="decimal-pad"
                  editable={edit && !busy}
                  value={bps}
                  onChangeText={(v) => {
                    setBps(v);
                    touch('deposit');
                  }}
                />
              )}
            </>
          )}
          {q.canEditPrices && <>
            <Input label={t('Overall discount amount')} value={globalFixed} editable={edit&&!busy} keyboardType="decimal-pad"
              onChangeText={v=>{setGlobalFixed(v);setGlobalPct('');touch('quoteFinancialTerms');}}/>
            <Input label={t('Overall discount percent')} value={globalPct} editable={edit&&!busy} keyboardType="decimal-pad"
              onChangeText={v=>{setGlobalPct(v);setGlobalFixed('');touch('quoteFinancialTerms');}}/>
            <QuotePaymentTerms rows={stages} currency={q.currency} editable={edit&&!busy} change={v=>{setStages(v);touch('quoteFinancialTerms');}}/>
          </>}
          <Text style={s.strong}>{t('Customer pricing display')}</Text>
          {(Object.keys(display) as Array<keyof typeof display>).map((k) => (
            <Check
              key={k}
              checked={display[k]}
              disabled={!has('FIN-005') || busy}
              onPress={() => {
                setDisplay({ ...display, [k]: !display[k] });
                touch('display');
              }}
            >
              {
                {
                  showQuantity: t('Show quantity'),
                  showUnitPrice: t('Show unit price'),
                  showLineTotal: t('Show line totals'),
                  showTotal: t('Show total'),
                }[k]
              }
            </Check>
          ))}
          {admin && has('FIN-003') && (
            <>
              <Input
                label={t('Template name')}
                value={templateName}
                onChangeText={setTemplateName}
              />
              <Button
                disabled={busy || !!changed.length || !templateName.trim()}
                onPress={() =>
                  work(async () => {
                    const name = templateName.trim();
                    await saveTemplate(
                      q,
                      name,
                      key.current([q.id, q.revision, 'save-template', name])
                    );
                    setTemplateName('');
                    setNotice(t('Quote template saved.'));
                    setAvailable(await templates());
                  })
                }
              >
                {t('Save as template')}
              </Button>
            </>
          )}
          {has('FIN-003') && (
            <>
              <Button
                disabled={busy || changed.length > 0}
                onPress={() =>
                  work(async () => {
                    setAvailable(await templates());
                  })
                }
              >
                {t('Browse templates')}
              </Button>
              {available?.length === 0 && <Text style={s.small}>{t('No saved templates.')}</Text>}
              {available?.map((template) => (
                <Button
                  key={template.id}
                  disabled={busy || changed.length > 0}
                  onPress={() =>
                    work(async () =>
                      adopt(
                        await applyTemplate(
                          q,
                          template.id,
                          key.current([q.id, q.revision, template.id])
                        ),
                        'Template applied.'
                      )
                    )
                  }
                >
                  {t('Apply ') + template.name}
                </Button>
              ))}
            </>
          )}
        </>
      )}
      {page === 'Items' && (
        <>
          <View style={s.between}>
            <Heading small>{t('Line items')}</Heading>
            {edit && q.canEditPrices && (
              <Button
                variant="text"
                disabled={busy}
                onPress={() => {
                  touch('lines');
                  const newLine = emptyLine();
                  setLines([...lines, newLine]);
                  setOpenLine(newLine.key);
                }}
              >
                {t('Add item')}
              </Button>
            )}
          </View>
          {edit && <View style={s.stack}>
            <Heading small>{t('Proposal options')}</Heading>
            {options.map(o=><View key={o.id} style={s.panel}>
              <Input label={t('Option name')} value={o.name} onChangeText={name=>{touch('options');setOptions(options.map(x=>x.id===o.id?{...x,name}:x));}}/>
              <Input label={t('Option summary')} value={o.summary??''} onChangeText={summary=>{touch('options');setOptions(options.map(x=>x.id===o.id?{...x,summary}:x));}}/>
              <Check checked={!!o.isRecommended} onPress={()=>{touch('options');setOptions(options.map(x=>({...x,isRecommended:x.id===o.id})));}}>{t('Recommended')}</Check>
              <Button disabled={busy} onPress={()=>{
                touch('options');touch('lines');
                setOptions(options.filter(x=>x.id!==o.id).map((x,i)=>({...x,position:i+1})));
                setLines(lines.map(l=>l.optionId===o.id?{...l,optionId:null}:l));
              }}>{t('Remove option')}</Button>
            </View>)}
            <Button disabled={busy || options.length>=10} onPress={()=>{touch('options');setOptions([...options,{
              id:commandId(),name:['Good','Better','Best'][options.length]??t('New option'),summary:'',position:options.length+1,isRecommended:options.length===1 && !options.some(o=>o.isRecommended)}]);}}>{t('Add proposal option')}</Button>
            <MobilePricebookPicker clientId={q.clientId} currency={q.currency} costs={q.canEditCosts} onSelect={item=>{
              const l={...emptyLine(),catalogItemId:item.id,name:item.name,description:item.description??'',
                price:minorText(item.unitPriceMinor,q.currency),cost:minorText(item.unitCostMinor??null,q.currency),useDocumentTax:item.taxable,taxBps:0};
              touch('lines');setLines([...lines,l]);setOpenLine(l.key);
            }}/>
          </View>}
          {!lines.length && <Text style={s.small}>{t('No line items yet.')}</Text>}
          {lines.map((l, i) => (
            <View
              key={l.key}
              style={[s.panel, { backgroundColor: l.optional ? '#f1f5ef' : 'white' }]}
            >
              {openLine !== l.key ? (
                <>
                  <View style={s.between}>
                    <View style={{ flex: 1, gap: 4 }}>
                      <Text style={s.strong}>{l.name || t('Untitled item')}</Text>
                      {l.optional && (
                        <Text style={s.small}>
                          {l.preselected ? t('Optional · Preselected') : t('Optional')}
                        </Text>
                      )}
                      {!!l.description && <Text style={s.p}>{l.description}</Text>}
                    </View>
                    {l.imageId && (
                      <Image
                        source={imageSource(q.id, l.imageId)}
                        accessibilityLabel={t('Item image ') + (i + 1)}
                        style={{ width: 48, height: 48, borderRadius: 6 }}
                      />
                    )}
                  </View>
                  <View style={s.row}>
                    <View style={{ flex: 1 }}>
                      <Text style={s.small}>{t('Quantity')}</Text>
                      <Text style={s.p}>{l.quantity}</Text>
                    </View>
                    {q.canEditPrices && (
                      <View style={{ flex: 1 }}>
                        <Text style={s.small}>{t('Unit price')}</Text>
                        <Text style={s.p}>
                          {q.currency} {l.price}
                        </Text>
                      </View>
                    )}
                    {edit && (
                      <Button
                        label={t('Edit item ') + (i + 1)}
                        variant="text"
                        disabled={busy}
                        onPress={() => setOpenLine(l.key)}
                      >
                        {t('Edit')}
                      </Button>
                    )}
                  </View>
                </>
              ) : (
                <>
                  <Input
                    label={t('Item ') + (i + 1) + t(' name')}
                    editable={edit && !busy}
                    value={l.name ?? ''}
                    onChangeText={(v) => line(i, { name: v })}
                  />
                  <Input
                    label={t('Description ') + (i + 1)}
                    editable={edit && !busy}
                    value={l.description ?? ''}
                    onChangeText={(v) => line(i, { description: v })}
                  />
                  <View style={s.row}>
                    <Input
                      label={t('Quantity ') + (i + 1)}
                      editable={edit && !busy}
                      keyboardType="decimal-pad"
                      value={l.quantity ?? ''}
                      onChangeText={(v) => line(i, { quantity: v })}
                    />
                    {q.canEditPrices && (
                      <Input
                        label={t('Unit price ') + (i + 1)}
                        editable={edit && !busy}
                        keyboardType="decimal-pad"
                        value={l.price}
                        onChangeText={(v) => line(i, { price: v, markupRate: null })}
                      />
                    )}
                  </View>
                  {q.canEditPrices && <>
                    <Input label={t('Line discount amount')} editable={edit&&!busy} keyboardType="decimal-pad" value={l.fixedText??''} onChangeText={v=>line(i,{fixedText:v,percentText:''})}/>
                    <Input label={t('Line discount percent')} editable={edit&&!busy} keyboardType="decimal-pad" value={l.percentText??''} onChangeText={v=>line(i,{percentText:v,fixedText:''})}/>
                  </>}
                  {q.canEditCosts && (
                    <>
                      <Input
                        label={t('Internal unit cost ') + (i + 1)}
                        editable={edit && !busy}
                        keyboardType="decimal-pad"
                        value={l.cost}
                        onChangeText={(v) => line(i, { cost: v })}
                      />
                      <Input
                        label={t('Markup rate ') + (i + 1)}
                        placeholder={t('0.25 for 25%')}
                        editable={edit && !busy}
                        keyboardType="decimal-pad"
                        value={l.markupRate ?? ''}
                        onChangeText={(v) => line(i, { markupRate: v || null })}
                      />
                    </>
                  )}
                  {edit && options.length>0 && <View style={s.row}>
                    {[{id:null,name:t('All proposals')},...options].map(o=><Button key={o.id??'common'}
                      variant={(l.optionId??null)===o.id?'primary':'secondary'} onPress={()=>line(i,{optionId:o.id,...(o.id?{optional:false,preselected:false}:{})})}>{o.name}</Button>)}
                  </View>}
                  {!l.optionId && has('FIN-016') && (
                    <Check
                      disabled={!edit || busy}
                      checked={!!l.optional}
                      onPress={() => line(i, { optional: !l.optional, preselected: false })}
                    >
                      {t('Optional item ') + (i + 1)}
                    </Check>
                  )}
                  {has('FIN-017') && l.optional && (
                    <Check
                      checked={!!l.preselected}
                      disabled={!edit || busy}
                      onPress={() => line(i, { preselected: !l.preselected })}
                    >
                      {t('Preselect item ') + (i + 1)}
                    </Check>
                  )}
                  {l.imageId && (
                    <Image
                      source={imageSource(q.id, l.imageId)}
                      accessibilityLabel={t('Item image ') + (i + 1)}
                      style={{ height: 100, width: '100%' }}
                      resizeMode="contain"
                    />
                  )}
                  {edit && (
                    <View style={s.row}>
                      {has('FIN-018') && (
                        <Button
                          disabled={busy}
                          label={t('Upload image for item ') + (i + 1)}
                          onPress={() => attach('line', (id) => line(i, { imageId: id }))}
                        >
                          {l.imageId ? t('Replace image') : t('Add image')}
                        </Button>
                      )}
                      {has('FIN-018') && l.imageId && <RecordPhotoControl record="quote" mediaKind="line" parentId={q.id} assetId={l.imageId} name={l.name||t('Item image')} onSave={id=>line(i,{imageId:id})}/>}
                      {has('FIN-018') && l.imageId && (
                        <Button
                          variant="text"
                          disabled={busy}
                          onPress={() => line(i, { imageId: null })}
                        >
                          {t('Remove image')}
                        </Button>
                      )}
                      <Button
                        variant="text"
                        disabled={busy}
                        label={t('Remove item ') + (i + 1)}
                        onPress={() => {
                          touch('lines');
                          setLines(lines.filter((_, j) => j !== i));
                        }}
                      >
                        {t('Remove item')}
                      </Button>
                    </View>
                  )}
                  <Button variant="text" onPress={() => setOpenLine(null)}>
                    {t('Close item editor')}
                  </Button>
                </>
              )}
            </View>
          ))}
          {q.canEditCosts && q.marginMinor !== null && (
            <View style={s.between}>
              <Text style={s.strong}>{t('Internal margin')}</Text>
              <Text style={s.p}>
                {money(q.marginMinor, q.currency)}
                {q.marginBps !== null ? ' · ' + minorText(String(q.marginBps)) + '%' : ''}
              </Text>
            </View>
          )}
        </>
      )}
      {page === 'Proposal' && (
        <>
          <Heading small>{t('Proposal sections')}</Heading>
          {sections.map((sec, i) => (
            <View key={sec.id} style={s.panel}>
              <Text style={s.strong}>{sec.kind[0].toUpperCase() + sec.kind.slice(1)}</Text>
              <Input
                label={t('Section ') + (i + 1) + t(' title')}
                editable={sectionAllowed(sec.kind) && !busy}
                value={sec.title ?? ''}
                onChangeText={(v) => section(i, { title: v })}
              />
              {['intro', 'text'].includes(sec.kind) && (
                <Input
                  label={t('Section ') + (i + 1) + t(' text')}
                  editable={sectionAllowed(sec.kind) && !busy}
                  value={sec.body ?? ''}
                  multiline
                  onChangeText={(v) => section(i, { body: v })}
                />
              )}
              {sec.headerImageId && (
                <Image
                  source={imageSource(q.id, sec.headerImageId)}
                  accessibilityLabel={t('Intro image')}
                  style={{ height: 100, width: '100%' }}
                  resizeMode="contain"
                />
              )}
              {sec.kind === 'intro' && sectionAllowed(sec.kind) && (
                <Button
                  disabled={busy}
                  onPress={() => attach('intro', (id) => section(i, { headerImageId: id }))}
                >
                  {t('Upload intro image')}
                </Button>
              )}
              {sec.headerImageId && edit && <RecordPhotoControl record="quote" mediaKind="intro" parentId={q.id} assetId={sec.headerImageId} name={t('Intro image')} onSave={id=>section(i,{headerImageId:id})}/>}
              {(sec.kind === 'gallery' || sec.kind === 'attachments') && (
                <>
                  {sec.assetIds.map((id, j) => (
                    <View key={id} style={s.stack}>
                      {sec.kind === 'gallery' ? (
                        <Image
                          source={imageSource(q.id, id)}
                          accessibilityLabel={t('Gallery image ') + (j + 1)}
                          style={{ height: 110, width: '100%' }}
                          resizeMode="contain"
                        />
                      ) : (
                        <Text style={s.small}>
                          {t('Attachment ')}
                          {j + 1}
                        </Text>
                      )}
                      {sec.kind==='gallery'&&edit&&<RecordPhotoControl record="quote" mediaKind="gallery" parentId={q.id} assetId={id} name={t('Gallery image ') + (j+1)} onSave={newId=>section(i,{assetIds:sec.assetIds.map((a,n)=>n===j?newId:a)})}/>}
                      {sectionAllowed(sec.kind) && (
                        <Button
                          variant="text"
                          onPress={() =>
                            section(i, { assetIds: sec.assetIds.filter((a) => a !== id) })
                          }
                        >
                          {t('Remove ') + (j + 1)}
                        </Button>
                      )}
                    </View>
                  ))}
                  {sectionAllowed(sec.kind) && (
                    <Button
                      disabled={busy || (sec.kind === 'gallery' && sec.assetIds.length >= 10)}
                      onPress={() =>
                        attach(sec.kind === 'gallery' ? 'gallery' : 'attachment', (id) =>
                          section(i, { assetIds: [...sec.assetIds, id] })
                        )
                      }
                    >
                      {sec.kind === 'gallery' ? t('Upload gallery image') : t('Upload attachment')}
                    </Button>
                  )}
                </>
              )}
              {sec.kind==='gallery' && sectionAllowed(sec.kind) && sec.assetIds.length<10 &&
                <MobileGalleryPicker quote={q.id} selected={sec.assetIds} onSelect={asset=>section(i,{assetIds:[...sec.assetIds,asset]})}/>}
              {sectionAllowed(sec.kind) && (
                <View style={s.row}>
                  <Button
                    disabled={busy || i === 0}
                    onPress={() => {
                      const ordered = [...sections];
                      [ordered[i - 1], ordered[i]] = [sec, ordered[i - 1]];
                      setSections(ordered);
                      touch('sections');
                    }}
                  >
                    {t('Move up')}
                  </Button>
                  <Button
                    variant="text"
                    disabled={busy}
                    onPress={() => {
                      setSections(sections.filter((_, j) => j !== i));
                      touch('sections');
                    }}
                  >
                    {t('Remove section')}
                  </Button>
                </View>
              )}
            </View>
          ))}
          {edit && (
            <>
              <View style={s.row}>
                {(['intro', 'text', 'gallery', 'attachments'] as const)
                  .filter(sectionAllowed)
                  .map((k) => (
                    <Button disabled={busy} key={k} onPress={() => addSection(k)}>
                      {t('Add ') + t(k)}
                    </Button>
                  ))}
              </View>
              {has('FIN-024') && (
                <Button
                  disabled={busy}
                  onPress={() =>
                    work(async () => {
                      setChoices(await reviewChoices(q.id));
                    })
                  }
                >
                  {t('Choose Google reviews')}
                </Button>
              )}
            </>
          )}
          {q.reviews.length > 0 &&
            choices === null &&
            q.reviews.map((r) => (
              <Text style={s.p} key={r.id}>
                {r.author} · {r.rating}/5
              </Text>
            ))}
          {choices?.length === 0 && (
            <Text style={s.small}>{t('No published Google reviews available.')}</Text>
          )}
          {choices?.map((r) => (
            <Check
              key={r.id}
              disabled={busy || !edit || (!reviewIds.includes(r.id) && reviewIds.length >= 3)}
              checked={reviewIds.includes(r.id)}
              onPress={() => {
                touch('reviews');
                setReviewIds(
                  reviewIds.includes(r.id)
                    ? reviewIds.filter((id) => id !== r.id)
                    : [...reviewIds, r.id]
                );
              }}
            >
              {r.author + ' · ' + r.rating + '/5 · ' + r.text}
            </Check>
          ))}
        </>
      )}
      {page !== 'Approve' && (
        <>
          <View style={[s.between, s.line]}>
            <Text style={s.strong}>{t('Saved quote total')}</Text>
            <Text style={s.strong}>{money(q.totalMinor, q.currency)}</Text>
          </View>
          {edit && (
            <Button variant="primary" disabled={busy || !changed.length} onPress={persist}>
              {t('Save changes')}
            </Button>
          )}
        </>
      )}
    </View>
  );
}
