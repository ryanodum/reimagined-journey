import { t } from './locale';
import { useEffect, useRef, useState } from 'react';
import { FieldText as Text } from './FieldText';
import { Image, View } from 'react-native';
import { money, preview, reusableCommand, sign, type PublicQuote, type StaffQuote } from './quotes';
import { describe, request, imageSource, QuoteConflict } from './transport';
import { SignaturePad, type Point } from './Signature';
import { Button, Check, Heading, Input, Loading, Notice, s } from './ui';
export function Approval({
  q,
  approved, presentation=false, tenantId,
  drawing,
  reload,
}: {
  q: Pick<StaffQuote, 'id' | 'revision' | 'status' | 'signatureRequired' | 'currency' | 'selectedOptionId'> & {
    lines: Pick<StaffQuote['lines'][number], 'id' | 'optional' | 'preselected' | 'selected'>[];
    options?: { id: string; isRecommended?: boolean }[];
  };
  presentation?:boolean; tenantId?:string;
  approved: () => Promise<void>;
  drawing: (b: boolean) => void;
  reload: () => Promise<void>;
}) {
  const [ids, setIds] = useState(
      q.lines.filter((l) => l.optional && (q.status==='approved' ? l.selected : l.preselected)).map((l) => l.id)
    ),
    [proposal, setProposal] = useState<PublicQuote | null>(null),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(''),
    [method, setMethod] = useState<'typed' | 'drawn' | 'none'>(
      presentation ? 'drawn' : q.signatureRequired ? 'typed' : 'none'
    ),
    [name, setName] = useState(''),
    [strokes, setStrokes] = useState<Point[][]>([]),
    [consent, setConsent] = useState(false),
    [busy, setBusy] = useState(false);
  const [depositEmail,setDepositEmail] = useState(''), [sent,setSent] = useState(false);
  const [stale, setStale] = useState(false);
  const [tier, setTier] = useState(q.selectedOptionId ?? q.options?.find(o => o.isRecommended)?.id ?? q.options?.[0]?.id ?? null);
  const key = useRef(reusableCommand());
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let current = true;
    setLoading(true);
    setProposal(null);
    setError('');
    setConsent(false);
    preview(q.id, ids, tier)
      .then((r) => {
        if (current) {
          if (r.revision !== q.revision)
            throw new QuoteConflict('The quote changed. Reopen it to review the new revision.');
          setProposal(r);
        }
      })
      .catch((e) => {
        if (current) {
          setError(describe(e));
          if (e instanceof QuoteConflict) setStale(true);
        }
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [ids, tier, q.id, q.revision, refresh]);
  function invalidate() {
    setConsent(false);
  }
  const canSign =
    proposal &&
    ['draft', 'awaiting_response'].includes(q.status) &&
    consent &&
    (method === 'none' || (name.trim().length > 0 && (method === 'typed' || strokes.length > 0))) &&
    !stale &&
    !busy &&
    !loading;
  return (
    <View style={s.section}>
      <Heading small>{t('Approve quote')}</Heading>
      <Notice text={error} error />
      {stale && (
        <Button
          onPress={async () => {
            setBusy(true);
            try {
              await reload();
            } catch (e) {
              setError(describe(e));
            } finally {
              setBusy(false);
            }
          }}
          disabled={busy}
        >
          {t('Reload latest revision')}
        </Button>
      )}
      {loading ? (
        <Loading />
      ) : proposal ? (
        <>
          <View
            style={[s.panel, { borderTopWidth: 3, borderTopColor: proposal.brand.headerColor }]}
          >
            {proposal.brand.logoAssetId && (
              <Image
                accessibilityLabel={proposal.brand.businessName + t(' logo')}
                source={imageSource(q.id, proposal.brand.logoAssetId, true)}
                style={{ width: 110, height: 48 }}
                resizeMode="contain"
              />
            )}
            <Text style={s.strong}>{proposal.brand.businessName}</Text>
            {!!proposal.brand.publicContact && (
              <Text style={s.small}>{proposal.brand.publicContact}</Text>
            )}
          </View>
      {!!proposal.options?.length && <View style={s.row}>{proposal.options.map(o =>
        <View key={o.id} style={[s.panel,{flexGrow:1,flexBasis:180,minWidth:150}]}>
          <Button variant={tier===o.id?'primary':'secondary'} disabled={busy || tier===o.id || q.status==='approved'} onPress={() => {
            setTier(o.id); setConsent(false); setProposal(null); setStrokes([]);
          }}>{['Good','Better','Best'].includes(o.name)?t(o.name):o.name}</Button>
          {o.isRecommended && <Text style={s.strong}>{t('Most popular')}</Text>}
          {proposal.lines.filter(l=>(!l.optionId || l.optionId===o.id) && !l.optional).map(l=><Text key={l.id}>{'• '+l.name}</Text>)}
          {o.summary && <Text>{o.summary}</Text>}
          {o.totalMinor != null && <Text>{money(o.totalMinor,q.currency)}</Text>}
        </View>)}</View>}
      {q.status !== 'approved' && proposal.lines.some((l) => l.optional) && (
        <View style={s.stack}>
          <Text style={s.strong}>{t('Optional items')}</Text>
          {proposal.lines
            .filter((l) => l.optional && (!l.optionId || l.optionId === tier))
            .map((l) => (
              <Check
                key={l.id}
                disabled={busy}
                checked={ids.includes(l.id)}
                onPress={() =>
                  setIds((prev) =>
                    prev.includes(l.id) ? prev.filter((id) => id !== l.id) : [...prev, l.id]
                  )
                }
              >
                {l.name}
              </Check>
            ))}
        </View>
      )}

          <View style={s.panel}>
            <Text style={s.strong}>{t('Selected items')}</Text>
            {proposal.lines
              .filter((l) => (!l.optionId || l.optionId===tier) && (!l.optional || l.selected))
              .map((l) => (
                <View key={l.id} style={s.between}>
                  <Text style={[s.p, { flex: 1 }]}>{l.name}</Text>
                  {l.totalMinor !== null && (
                    <Text style={s.p}>{money(l.totalMinor, q.currency)}</Text>
                  )}
                </View>
              ))}
            {proposal.showTotal && proposal.subtotalMinor!=null && proposal.taxMinor!=null && <>
              <Text>{t('Subtotal')+' · '+money(proposal.subtotalMinor,q.currency)}</Text>
              {proposal.discountMinor!=null && Number(proposal.discountMinor)>0 && <Text>{t('Discount')+' · '+money(proposal.discountMinor,q.currency)}</Text>}
              <Text>{t('Tax')+' · '+money(proposal.taxMinor,q.currency)}</Text>
            </>}
            {proposal.showTotal && (
              <View style={s.between}>
                <Text style={s.strong}>{t('Total')}</Text>
                <Text style={s.strong}>{money(proposal.totalMinor, q.currency)}</Text>
              </View>
            )}
            {proposal.depositMinor !== null && (
              <View style={s.between}>
                <Text style={s.p}>{t('Deposit')}</Text>
                <Text style={s.p}>{money(proposal.depositMinor, q.currency)}</Text>
              </View>
            )}
          </View>
          {proposal.showTotal && !!proposal.installmentTerms?.length && (
            <View style={s.panel}>
              <Text style={s.strong}>{t('Payment schedule')}</Text>
              {proposal.installmentTerms.map((stage, index) => (
                <View key={index} style={s.between}>
                  <Text style={[s.p, { flex: 1 }]}>{stage.label}{stage.dueOn ? ' · ' + stage.dueOn : ''}</Text>
                  <Text style={s.p}>{stage.kind === 'fixed' ? money(stage.amountMinor ?? '0', q.currency)
                    : stage.kind === 'percentage' ? String((stage.basisPoints ?? 0) / 100) + '%'
                    : t('Remaining balance')}</Text>
                </View>
              ))}
            </View>
          )}
          {presentation && tenantId && q.status==='approved' && Number(proposal.depositMinor)>0 && <View style={s.panel}>
            <Heading small>{t('Pay your deposit')}</Heading>
            {sent ? <Text>{t('Check your email for your Client Hub link. Open the approved quote to pay your deposit.')}</Text> : <>
              <Input label={t('Customer email')} value={depositEmail} onChangeText={setDepositEmail} keyboardType="email-address" autoCapitalize="none" />
              <Button variant="primary" disabled={busy || !depositEmail.trim()} onPress={async()=>{
                setBusy(true);setError('');
                try {await request('/hub/access/request','POST',{tenantId,email:depositEmail.trim()});setSent(true);}
                catch(e){setError(describe(e));}finally{setBusy(false);}
              }}>{t('Email my deposit link')}</Button>
            </>}
          </View>}
          {proposal.clientMessage && <Text style={s.p}>{proposal.clientMessage}</Text>}
          {proposal.sections.map((sec) => (
            <View key={sec.id} style={s.stack}>
              {sec.title && <Text style={s.strong}>{sec.title}</Text>}
              {sec.body && <Text style={s.p}>{sec.body}</Text>}
              {[
                ...(sec.headerImageId ? [sec.headerImageId] : []),
                ...(sec.kind === 'gallery' ? sec.assetIds : []),
              ].map((id, i) => (
                <Image
                  key={id + i}
                  source={imageSource(q.id, id)}
                  accessibilityLabel={sec.title ?? t('Proposal image')}
                  style={{ height: 140, width: '100%', borderRadius: 6 }}
                  resizeMode="contain"
                />
              ))}
            </View>
          ))}
          {proposal.reviews.map((r) => (
            <View key={r.id} style={s.panel}>
              <Text style={s.strong}>
                {r.author} · {r.rating}/5
              </Text>
              <Text style={s.p}>{r.text}</Text>
            </View>
          ))}
          {(proposal.terms || proposal.brand.standardTerms) && (
            <View style={s.stack}>
              <Text style={s.strong}>{t('Terms')}</Text>
              <Text style={s.p}>{proposal.terms || proposal.brand.standardTerms}</Text>
            </View>
          )}
          {!!proposal.brand.footer && <Text style={s.small}>{proposal.brand.footer}</Text>}
          {['draft', 'awaiting_response'].includes(q.status) && (
            <>
              <Text style={s.strong}>{t('Signature')}</Text>
              <View style={s.row}>
                {!q.signatureRequired && (
                  <Button
                    disabled={busy}
                    variant={method === 'none' ? 'primary' : 'secondary'}
                    onPress={() => {
                      setMethod('none');
                      invalidate();
                    }}
                  >
                    {t('No signature')}
                  </Button>
                )}
                <Button
                  disabled={busy}
                  variant={method === 'typed' ? 'primary' : 'secondary'}
                  onPress={() => {
                    setMethod('typed');
                    invalidate();
                  }}
                >
                  {t('Type signature')}
                </Button>
                <Button
                  disabled={busy}
                  variant={method === 'drawn' ? 'primary' : 'secondary'}
                  onPress={() => {
                    setMethod('drawn');
                    invalidate();
                  }}
                >
                  {t('Draw signature')}
                </Button>
              </View>
              {method !== 'none' && (
                <Input
                  label={t('Full name')}
                  value={name}
                  editable={!busy}
                  onChangeText={(v) => {
                    setName(v);
                    invalidate();
                  }}
                />
              )}
              {method === 'drawn' && (
                <>
                  <SignaturePad
                    strokes={strokes}
                    update={(v) => {
                      setStrokes(v);
                      invalidate();
                    }}
                    active={drawing}
                  />
                  <Button
                    variant="text"
                    disabled={busy}
                    onPress={() => {
                      setStrokes([]);
                      invalidate();
                    }}
                  >
                    {t('Clear drawing')}
                  </Button>
                </>
              )}
              <Check checked={consent} disabled={busy} onPress={() => setConsent(!consent)}>
                {t('I approve this quote and agree to its terms.')}
              </Check>
              <Button
                variant="primary"
                disabled={!canSign}
                onPress={async () => {
                  if (!canSign) return;
                  setBusy(true);
                  setError('');
                  const signature =
                    method === 'none'
                      ? null
                      : {
                          method,
                          name: name.trim(),
                          consent: true,
                          ...(method === 'drawn' ? { strokes } : {}),
                        };
                  try {
                    await sign(q, ids, tier, signature, key.current([q.id, q.revision, ids, tier, signature]));
                    await approved();
                  } catch (e) {
                    setError(describe(e));
                    if (e instanceof QuoteConflict) {
                      setStale(true);
                      setConsent(false);
                      setStrokes([]);
                    }
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {method === 'none' ? t('Approve quote') : t('Approve and sign')}
              </Button>
            </>
          )}
        </>
      ) : (
        <Button onPress={() => setRefresh((i) => i + 1)}>{t('Retry preview')}</Button>
      )}
    </View>
  );
}
