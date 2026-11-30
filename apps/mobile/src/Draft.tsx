import { useRef, useState } from 'react';
import { Image, Text, View } from 'react-native';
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
import { describe, imageSource, upload, type MediaKind } from './transport';
import { commandId } from './upload';
import { Button, Check, Heading, Input, Notice, s } from './ui';
export type Page = 'Details' | 'Items' | 'Proposal' | 'Approve';
type Line = QuoteLineInput & { key: string; price: string; cost: string };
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
    sectionId: l.sectionId,
    taxBps: l.taxBps,
    discountBps: l.discountBps,
  }));
}
type Change =
  | 'terms'
  | 'clientMessage'
  | 'signatureRequired'
  | 'deposit'
  | 'display'
  | 'lines'
  | 'sections'
  | 'reviews';
export function Draft({
  q,
  page,
  adopt,
  dirtyChanged,
  admin,
}: {
  admin: boolean;
  q: StaffQuote;
  page: Page;
  adopt: (q: StaffQuote, msg: string) => void;
  dirtyChanged: (v: boolean) => void;
}) {
  const [lines, setLines] = useState(() => draftLines(q)),
    [sections, setSections] = useState<QuoteSection[]>(q.sections),
    [terms, setTerms] = useState(q.terms ?? ''),
    [msg, setMsg] = useState(q.clientMessage ?? ''),
    [signature, setSignature] = useState(q.signatureRequired),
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
        setNotice('Upload complete. Save changes to include it in the quote.');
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
            throw new Error('Each item needs a name and a positive quantity.');
          const { key: _, cost, price, markupRate, taxBps, discountBps, ...rest } = l;
          return {
            ...rest,
            name: rest.name?.trim(),
            ...(q.canEditPrices ? { unitPriceMinor: fromMoney(price, q.currency), taxBps, discountBps } : {}),
            ...(q.canEditCosts ? { unitCostMinor: fromMoney(cost || '0', q.currency), markupRate } : {}),
          };
        });
      if (changed.includes('terms')) payload.terms = terms;
      if (changed.includes('clientMessage')) payload.clientMessage = msg;
      if (changed.includes('signatureRequired')) payload.signatureRequired = signature;
      if (changed.includes('deposit')) {
        payload.depositMode = mode;
        payload.depositAmountMinor = mode === 'fixed' ? fromMoney(amount, q.currency) : null;
        payload.depositBps = mode === 'percent' ? Number(fromMoney(bps)) : null;
        if (payload.depositBps !== null && payload.depositBps > 10000)
          throw new Error('Enter a deposit percentage from zero to 100.');
      }
      if (changed.includes('display')) Object.assign(payload, display);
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
      {page === 'Details' && (
        <>
          <Heading small>Quote details</Heading>
          <Input
            label="Client message"
            value={msg}
            multiline
            editable={edit && !busy}
            onChangeText={(v) => {
              setMsg(v);
              touch('clientMessage');
            }}
          />
          <Input
            label="Terms"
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
            Require signature
          </Check>
          {q.canEditPrices && (
            <>
              <Text style={s.strong}>Deposit</Text>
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
                    {v === 'none' ? 'No deposit' : v === 'fixed' ? 'Fixed amount' : 'Percentage'}
                  </Button>
                ))}
              </View>
              {mode === 'fixed' && (
                <Input
                  label="Deposit amount"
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
                  label="Deposit percent"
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
          <Text style={s.strong}>Customer pricing display</Text>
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
                  showQuantity: 'Show quantity',
                  showUnitPrice: 'Show unit price',
                  showLineTotal: 'Show line totals',
                  showTotal: 'Show total',
                }[k]
              }
            </Check>
          ))}
          {admin && has('FIN-003') && (
            <>
              <Input label="Template name" value={templateName} onChangeText={setTemplateName} />
              <Button
                disabled={busy || !!changed.length || !templateName.trim()}
                onPress={() =>
                  work(async () => {
                    const name = templateName.trim();
                    await saveTemplate(q, name, key.current([q.id, q.revision, 'save-template', name]));
                    setTemplateName('');
                    setNotice('Quote template saved.');
                    setAvailable(await templates());
                  })
                }
              >
                Save as template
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
                Browse templates
              </Button>
              {available?.length === 0 && <Text style={s.small}>No saved templates.</Text>}
              {available?.map((t) => (
                <Button
                  key={t.id}
                  disabled={busy || changed.length > 0}
                  onPress={() =>
                    work(async () =>
                      adopt(
                        await applyTemplate(q, t.id, key.current([q.id, q.revision, t.id])),
                        'Template applied.'
                      )
                    )
                  }
                >
                  {'Apply ' + t.name}
                </Button>
              ))}
            </>
          )}
        </>
      )}
      {page === 'Items' && (
        <>
          <View style={s.between}>
            <Heading small>Line items</Heading>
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
                Add item
              </Button>
            )}
          </View>
          {!lines.length && <Text style={s.small}>No line items yet.</Text>}
          {lines.map((l, i) => (
            <View key={l.key} style={[s.panel, { backgroundColor: l.optional ? '#f1f5ef' : 'white' }]}>
              {openLine !== l.key ? (
                <>
                  <View style={s.between}>
                    <View style={{ flex: 1, gap: 4 }}>
                      <Text style={s.strong}>{l.name || 'Untitled item'}</Text>
                      {l.optional && (
                        <Text style={s.small}>{l.preselected ? 'Optional · Preselected' : 'Optional'}</Text>
                      )}
                      {!!l.description && <Text style={s.p}>{l.description}</Text>}
                    </View>
                    {l.imageId && (
                      <Image
                        source={imageSource(q.id, l.imageId)}
                        accessibilityLabel={'Item image ' + (i + 1)}
                        style={{ width: 48, height: 48, borderRadius: 6 }}
                      />
                    )}
                  </View>
                  <View style={s.row}>
                    <View style={{ flex: 1 }}>
                      <Text style={s.small}>Quantity</Text>
                      <Text style={s.p}>{l.quantity}</Text>
                    </View>
                    {q.canEditPrices && (
                      <View style={{ flex: 1 }}>
                        <Text style={s.small}>Unit price</Text>
                        <Text style={s.p}>
                          {q.currency} {l.price}
                        </Text>
                      </View>
                    )}
                    {edit && (
                      <Button
                        label={'Edit item ' + (i + 1)}
                        variant="text"
                        disabled={busy}
                        onPress={() => setOpenLine(l.key)}
                      >
                        Edit
                      </Button>
                    )}
                  </View>
                </>
              ) : (
                <>
                  <Input
                    label={'Item ' + (i + 1) + ' name'}
                    editable={edit && !busy}
                    value={l.name ?? ''}
                    onChangeText={(v) => line(i, { name: v })}
                  />
                  <Input
                    label={'Description ' + (i + 1)}
                    editable={edit && !busy}
                    value={l.description ?? ''}
                    onChangeText={(v) => line(i, { description: v })}
                  />
                  <View style={s.row}>
                    <Input
                      label={'Quantity ' + (i + 1)}
                      editable={edit && !busy}
                      keyboardType="decimal-pad"
                      value={l.quantity ?? ''}
                      onChangeText={(v) => line(i, { quantity: v })}
                    />
                    {q.canEditPrices && (
                      <Input
                        label={'Unit price ' + (i + 1)}
                        editable={edit && !busy}
                        keyboardType="decimal-pad"
                        value={l.price}
                        onChangeText={(v) => line(i, { price: v, markupRate: null })}
                      />
                    )}
                  </View>
                  {q.canEditCosts && (
                    <>
                      <Input
                        label={'Internal unit cost ' + (i + 1)}
                        editable={edit && !busy}
                        keyboardType="decimal-pad"
                        value={l.cost}
                        onChangeText={(v) => line(i, { cost: v })}
                      />
                      <Input
                        label={'Markup rate ' + (i + 1)}
                        placeholder="0.25 for 25%"
                        editable={edit && !busy}
                        keyboardType="decimal-pad"
                        value={l.markupRate ?? ''}
                        onChangeText={(v) => line(i, { markupRate: v || null })}
                      />
                    </>
                  )}
                  {has('FIN-016') && (
                    <Check
                      disabled={!edit || busy}
                      checked={!!l.optional}
                      onPress={() => line(i, { optional: !l.optional, preselected: false })}
                    >
                      {'Optional item ' + (i + 1)}
                    </Check>
                  )}
                  {has('FIN-017') && l.optional && (
                    <Check
                      checked={!!l.preselected}
                      disabled={!edit || busy}
                      onPress={() => line(i, { preselected: !l.preselected })}
                    >
                      {'Preselect item ' + (i + 1)}
                    </Check>
                  )}
                  {l.imageId && (
                    <Image
                      source={imageSource(q.id, l.imageId)}
                      accessibilityLabel={'Item image ' + (i + 1)}
                      style={{ height: 100, width: '100%' }}
                      resizeMode="contain"
                    />
                  )}
                  {edit && (
                    <View style={s.row}>
                      {has('FIN-018') && (
                        <Button
                          disabled={busy}
                          label={'Upload image for item ' + (i + 1)}
                          onPress={() => attach('line', (id) => line(i, { imageId: id }))}
                        >
                          {l.imageId ? 'Replace image' : 'Add image'}
                        </Button>
                      )}
                      {has('FIN-018') && l.imageId && (
                        <Button variant="text" disabled={busy} onPress={() => line(i, { imageId: null })}>
                          Remove image
                        </Button>
                      )}
                      <Button
                        variant="text"
                        disabled={busy}
                        label={'Remove item ' + (i + 1)}
                        onPress={() => {
                          touch('lines');
                          setLines(lines.filter((_, j) => j !== i));
                        }}
                      >
                        Remove item
                      </Button>
                    </View>
                  )}
                  <Button variant="text" onPress={() => setOpenLine(null)}>
                    Close item editor
                  </Button>
                </>
              )}
            </View>
          ))}
          {q.canEditCosts && q.marginMinor !== null && (
            <View style={s.between}>
              <Text style={s.strong}>Internal margin</Text>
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
          <Heading small>Proposal sections</Heading>
          {sections.map((sec, i) => (
            <View key={sec.id} style={s.panel}>
              <Text style={s.strong}>{sec.kind[0].toUpperCase() + sec.kind.slice(1)}</Text>
              <Input
                label={'Section ' + (i + 1) + ' title'}
                editable={sectionAllowed(sec.kind) && !busy}
                value={sec.title ?? ''}
                onChangeText={(v) => section(i, { title: v })}
              />
              {['intro', 'text'].includes(sec.kind) && (
                <Input
                  label={'Section ' + (i + 1) + ' text'}
                  editable={sectionAllowed(sec.kind) && !busy}
                  value={sec.body ?? ''}
                  multiline
                  onChangeText={(v) => section(i, { body: v })}
                />
              )}
              {sec.headerImageId && (
                <Image
                  source={imageSource(q.id, sec.headerImageId)}
                  accessibilityLabel="Intro image"
                  style={{ height: 100, width: '100%' }}
                  resizeMode="contain"
                />
              )}
              {sec.kind === 'intro' && sectionAllowed(sec.kind) && (
                <Button
                  disabled={busy}
                  onPress={() => attach('intro', (id) => section(i, { headerImageId: id }))}
                >
                  Upload intro image
                </Button>
              )}
              {(sec.kind === 'gallery' || sec.kind === 'attachments') && (
                <>
                  {sec.assetIds.map((id, j) => (
                    <View key={id} style={s.stack}>
                      {sec.kind === 'gallery' ? (
                        <Image
                          source={imageSource(q.id, id)}
                          accessibilityLabel={'Gallery image ' + (j + 1)}
                          style={{ height: 110, width: '100%' }}
                          resizeMode="contain"
                        />
                      ) : (
                        <Text style={s.small}>Attachment {j + 1}</Text>
                      )}
                      {sectionAllowed(sec.kind) && (
                        <Button
                          variant="text"
                          onPress={() => section(i, { assetIds: sec.assetIds.filter((a) => a !== id) })}
                        >
                          {'Remove ' + (j + 1)}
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
                      {sec.kind === 'gallery' ? 'Upload gallery image' : 'Upload attachment'}
                    </Button>
                  )}
                </>
              )}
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
                    Move up
                  </Button>
                  <Button
                    variant="text"
                    disabled={busy}
                    onPress={() => {
                      setSections(sections.filter((_, j) => j !== i));
                      touch('sections');
                    }}
                  >
                    Remove section
                  </Button>
                </View>
              )}
            </View>
          ))}
          {edit && (
            <>
              <View style={s.row}>
                {(['intro', 'text', 'gallery', 'attachments'] as const).filter(sectionAllowed).map((k) => (
                  <Button disabled={busy} key={k} onPress={() => addSection(k)}>
                    {'Add ' + k}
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
                  Choose Google reviews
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
          {choices?.length === 0 && <Text style={s.small}>No published Google reviews available.</Text>}
          {choices?.map((r) => (
            <Check
              key={r.id}
              disabled={busy || !edit || (!reviewIds.includes(r.id) && reviewIds.length >= 3)}
              checked={reviewIds.includes(r.id)}
              onPress={() => {
                touch('reviews');
                setReviewIds(
                  reviewIds.includes(r.id) ? reviewIds.filter((id) => id !== r.id) : [...reviewIds, r.id]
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
            <Text style={s.strong}>Saved quote total</Text>
            <Text style={s.strong}>{money(q.totalMinor, q.currency)}</Text>
          </View>
          {edit && (
            <Button variant="primary" disabled={busy || !changed.length} onPress={persist}>
              Save changes
            </Button>
          )}
        </>
      )}
    </View>
  );
}
