'use client';
import type { DiscountRule } from '../../../../packages/domains/src/membership-discounts';
import { useStaffRead } from '../../lib/use-staff-read';
import { benefitsQuery, financingQuery } from './model';
import { RecordBusinessUnit } from '../BusinessUnitsPanel';
import { RecordCustomFields } from '../RecordCustomFields';
import { useWebLocale } from '../WebLocale';
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { priceQuote } from '../../../../packages/domains/src/quote-pricing';
import type {
  QuoteSection,
  QuoteReview,
  QuoteDraftInput
} from '../../../../packages/contracts/src/quote-editor';
import { useWorkspace } from '../WorkspaceContext';
import { message, graph, StaffGraphError, titleCase } from '../../lib/staff';
import { Alert, Feedback } from '../ui';
import { major, minor, money, staffFields, type StaffQuote } from './model';
import { QuoteItems, QuoteSections, toLine, wireLines, type Line } from './QuoteContent';
import { QuoteActions } from './QuoteActions';
import InstallmentEditor,{editInstallments, serializeInstallments} from './InstallmentEditor';
import QuoteLeaveDialog from './QuoteLeaveDialog';
import { reconcileDraft, describeDraftValue, type Choice } from './quote-reconciliation';
import './quotes.css';

function initial(quote: StaffQuote) {
  return {
    expiresOn: quote.expiresOn ?? '',
    terms: quote.terms ?? '',
    clientMessage: quote.clientMessage ?? '',
    signatureRequired: quote.signatureRequired,
    installmentTerms: editInstallments(quote.installmentTerms ?? [],quote.currency), depositAllowCard: quote.depositAllowCard ?? true, depositAllowAch: quote.depositAllowAch ?? false,
    depositMode: quote.depositMode,
    deposit:
      quote.depositMode === 'fixed'
        ? major(quote.depositAmountMinor, quote.currency)
        : String((quote.depositBps ?? 0) / 100),
    globalDiscountBps: quote.globalDiscountBps,globalFixed:major(quote.globalDiscountFixedMinor,quote.currency),
    showQuantity: quote.showQuantity,
    showUnitPrice: quote.showUnitPrice,
    showLineTotal: quote.showLineTotal,
    showTotal: quote.showTotal,
    salespersonId: quote.salespersonId ?? '',
    lines: quote.lines.map((l) => toLine(l, quote.currency)),
    options:(quote.options ?? []).map(({id,name,summary,position,isRecommended})=>({id,name,summary,position,isRecommended})),
    sections: quote.sections,
    reviews: quote.reviews
  };
}
type Draft = ReturnType<typeof initial>;
function payload(draft: Draft, quote: StaffQuote): QuoteDraftInput {
  return {
    expiresOn: draft.expiresOn || null,
    terms: draft.terms || null,
    clientMessage: draft.clientMessage || null,
    signatureRequired: draft.signatureRequired,
    installmentTerms: serializeInstallments(draft.installmentTerms,quote.currency), depositAllowCard: draft.depositAllowCard, depositAllowAch: draft.depositAllowAch,
    depositMode: draft.depositMode,
    depositAmountMinor: draft.depositMode === 'fixed' ? minor(draft.deposit || '0', quote.currency) : null,
    depositBps: draft.depositMode === 'percent' ? Math.round(Number(draft.deposit) * 100) : null,
    globalDiscountBps: draft.globalDiscountBps,globalDiscountFixedMinor:minor(draft.globalFixed || '0',quote.currency),
    showQuantity: draft.showQuantity,
    showUnitPrice: draft.showUnitPrice,
    showLineTotal: draft.showLineTotal,
    showTotal: draft.showTotal,
    salespersonId: draft.salespersonId || null,
    lines: wireLines(draft.lines, quote.currency, quote.canEditCosts, quote.canEditPrices),
    options:draft.options, sections: draft.sections,
    reviewIds: draft.reviews.map((r) => r.id)
  };
}
export function QuoteEditor({ id }: { id: string }) {
  const [sendOpen,setSendOpen]=useState(false);
  const { t } = useWebLocale();
  const { role } = useWorkspace(),
    admin = ['owner', 'admin'].includes(role),
    [quote, setQuote] = useState<StaffQuote | null>(null),
    [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false),
    [previewOption,setPreviewOption]=useState(''),
    [tab, setTab] = useState('Items'),
    [sellers, setSellers] = useState<{ id: string; displayName: string }[]>([]);
  const [latest,setLatest]=useState<StaffQuote|null>(null);
  const [comparing,setComparing]=useState(false),[choices,setChoices]=useState<Record<string,Choice>>({});
  const last = useRef({ fingerprint: '', id: '' });
  const read = useCallback(async () => (await graph<{ quote: StaffQuote }>(
    `query($id:ID!){quote(id:$id){${staffFields(admin)}}}`,{id})).quote,[id,admin]);
  const load = useCallback(async () => {
    const current=await read();setQuote(current);setDraft(initial(current));setLatest(null);
  }, [read]);
  useEffect(() => {
    let live=true;
    read().then(current=>{if(live){setQuote(current);setDraft(initial(current));setLatest(null);}})
      .catch(e=>{if(live)setError(message(e));});
    return ()=>{live=false;};
  }, [read]);
  const dirty = !!quote && !!draft && JSON.stringify(draft) !== JSON.stringify(initial(quote));
  const update = (patch: Partial<Draft>) => {
    setDraft((d) => d && { ...d, ...patch });
    setNotice('');
  };
  const editable = !!quote?.availableFeatures.includes('FIN-002');
  const priced = quote?.totalMinor != null;
  const benefits = useStaffRead<DiscountRule[]>(
    benefitsQuery,
    { id, lines: draft?.lines.map(({ id, catalogItemId }) => ({ id, catalogItemId })) },
    quote?.revision ?? 0,
    priced && editable,
    JSON.stringify([id, quote?.revision])
  );
  const previewTier =
    draft && quote
      ? (draft.options.find((o) => o.id === previewOption)?.id ??
        draft.options.find((o) => o.id === quote.selectedOptionId)?.id ??
        draft.options.find((o) => o.isRecommended)?.id ??
        draft.options[0]?.id)
      : undefined;
  let prices: ReturnType<typeof priceQuote> | undefined;
  if (quote && draft && priced && editable && benefits?.data)
    try {
      const p = payload(draft, quote);
      prices = priceQuote(
        (p.lines ?? []).map((l) => ({
          id: l.id!,
          optionId: l.optionId,
          quantity: l.quantity!,
          unitPriceMinor: l.unitPriceMinor ?? '0',
          unitCostMinor: l.unitCostMinor ?? '0',
          taxBps: l.taxBps ?? 0,
          componentRateUnits:
            (l.useDocumentTax ?? (l.taxBps ?? 0) === 0) ? quote.documentRateUnits : undefined,
          discountBps: l.discountBps ?? 0,
          discountFixedMinor: l.discountFixedMinor,
          isOptional: !!l.optional,
          isPreselected: !!l.preselected,
          isSelected: !l.optional || !!l.preselected,
        })),
        {
          ...p,
          memberDiscount: benefits.data,
          selectedOptionId: previewTier,
          discountOrder: quote.discountOrder,
        }
      );
    } catch {
      /* While a money field is being edited, wait for a complete amount. */
    }
  const savedOption = quote?.options?.find((option) => option.id === previewTier);
  const amount = prices?.totalMinor ?? (!dirty ? (savedOption?.totalMinor ?? quote?.totalMinor) : null);
  const financing = useStaffRead<StaffQuote['financingPreview']>(
    financingQuery,
    { id, amount },
    quote?.revision ?? 0,
    amount != null && quote?.currency === 'USD',
    undefined,
    250
  );
  if (!quote || !draft)
    return (
      <section className="quote-screen">
        <Alert>{error}</Alert>
        {!error && <p role="status">Loading quote…</p>}
      </section>
    );
  const features = quote.availableFeatures;
  const memberName = prices ? prices.memberName : !dirty ? quote.memberDiscountName : null;
  const memberAmount = prices?.memberDiscountMinor ?? quote.memberDiscountMinor;
  const financingPreview = financing?.data;
  const benefitsSummary = (
    <>
      {memberName && memberAmount && (
        <p>
          {t('Member savings')}: {memberName} −{money(memberAmount, quote.currency)}
        </p>
      )}
      {financingPreview && (
        <div>
          <strong>{t('Financing estimate')}</strong>
          {financingPreview.eligible ? (
            financingPreview.plans.map((p) => (
              <p key={p.months}>
                {money(p.monthlyMinor, quote.currency)} / {t('month')} · {p.months} {t('months')} ·{' '}
                {p.aprBps / 100}% APR
              </p>
            ))
          ) : (
            <p>
              {t('Eligible amount range')} {money(financingPreview.minMinor, quote.currency)} –{' '}
              {money(financingPreview.maxMinor, quote.currency)}
            </p>
          )}
        </div>
      )}
    </>
  );
  const comparison=latest?reconcileDraft(initial(quote),draft,initial(latest),choices):null;
  const canReapply=latest?.availableFeatures.includes('FIN-002') && latest.canEditPrices===quote.canEditPrices && latest.canEditCosts===quote.canEditCosts;
  async function save():Promise<number|null> {
    if (!quote || !draft || busy || latest) return null;
    setBusy(true);
    setError('');
    try {
      const now = payload(draft, quote),
        before = payload(initial(quote), quote);
      const changed = Object.fromEntries(
        Object.entries(now).filter(
          ([k, v]) => JSON.stringify(v) !== JSON.stringify(before[k as keyof QuoteDraftInput])
        )
      );
      const fingerprint = JSON.stringify([id, quote.revision, changed]);
      if (last.current.fingerprint !== fingerprint) last.current = { fingerprint, id: crypto.randomUUID() };
      const data = await graph<{ saveQuoteDraft: StaffQuote }>(
        `mutation($input:SaveQuoteDraftInput!){saveQuoteDraft(input:$input){${staffFields(admin)}}}`,
        { input: { quoteId: id, expectedRevision: quote.revision, requestId: last.current.id, ...changed } }
      );
      setQuote(data.saveQuoteDraft);
      setDraft(initial(data.saveQuoteDraft));
      setNotice('Quote saved.');
      return data.saveQuoteDraft.revision;
    } catch (e) {
      if(e instanceof StaffGraphError && e.code==='CONFLICT'){
        try {
          const current=await read();
          if(current.revision!==quote.revision || current.status!==quote.status){
            setLatest(current);setChoices({});setComparing(false);setNotice('');setError('');return null;
          }
        } catch(reloadError) {setError(message(reloadError));return null;}
      }
      setError(message(e));return null;
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="quote-screen">
      <QuoteLeaveDialog dirty={dirty} busy={busy} reconciling={!!latest} save={save} quoteId={id}/>
      <header className="quote-heading">
        <div>
          <Link className="quote-breadcrumb" href="/quotes">
            Quotes
          </Link>
          <span className="quote-status">
            {titleCase(quote.status)} · Revision {quote.revision}
          </span>
          <h1>
            {quote.label} {quote.number}
          </h1>
          <p>{quote.clientName}</p>
        </div>
        <div>
          {editable && <button className="primary" disabled={dirty || busy} onClick={()=>{setSendOpen(true);requestAnimationFrame(()=>document.getElementById('quote-send')?.scrollIntoView());}}>Send quote</button>}
          {editable && quote.canEditPrices && (
            <Link
              className="secondary"
              href={`/settings/taxes?kind=quote&id=${id}&version=${quote.revision}`}
            >
              Quote tax
            </Link>
          )}
          {editable && quote.canEditPrices && (
            <Link
              className="secondary"
              href={'/quotes/' + id + '/materials'}
            >
              Supplier materials
            </Link>
          )}
          <Link
            className="secondary"
            href={'/quotes/' + id + '/preview'}
          >
            Customer preview
          </Link>
          {editable && (
            <button className="primary" type="button" onClick={save} disabled={!dirty || busy || !!latest}>
              {busy ? 'Saving…' : 'Save quote'}
            </button>
          )}
        </div>
      </header>
      <Alert>{error}</Alert>
      <RecordBusinessUnit kind="quote" id={id}/>
      <RecordCustomFields entityKind="quote" entityId={id}/>
      <Feedback>{notice}</Feedback>
      {latest && comparison && <section className="quote-panel" aria-label="Quote revision review">
        <h2>{canReapply ? 'A newer quote revision is available' : 'This quote can no longer be edited with your current access'}</h2>
        <p>Your draft began at revision {quote.revision}. The saved quote is {titleCase(latest.status)} at revision {latest.revision}. Your unsaved changes are retained here.</p>
        {!comparing && <button className="secondary" type="button" onClick={()=>setComparing(true)}>Compare with latest</button>}
        {comparing && <>
          {!comparison.differences.length && <p>The saved revision already contains your changes.</p>}
          {comparison.differences.map(d=><fieldset key={d.path} className="quote-revision-field">
            <legend>{d.label}</legend>
            <p>Your draft: {describeDraftValue(d.mine)}</p><p>Saved revision: {describeDraftValue(d.saved)}</p>
            {d.conflicting && canReapply && (['mine','saved'] as const).map(choice=><label key={choice}>
              <input type="radio" name={d.path} value={choice} checked={choices[d.path]===choice}
                onChange={()=>setChoices(c=>({...c,[d.path]:choice}))}/>
              {choice==='mine'?'Use my change':'Keep saved value'}
            </label>)}
          </fieldset>)}
          <div className="quote-tools">
            {canReapply && <button className="primary" type="button" disabled={!comparison.ready} onClick={()=>{
              setQuote(latest);setDraft(comparison.merged);setLatest(null);setNotice('Changes reviewed against the latest revision.');setError('');
            }}>Apply reviewed changes</button>}
            <button className="secondary" type="button" onClick={()=>{
              setQuote(latest);setDraft(initial(latest));setLatest(null);setError('');setNotice('Saved revision restored.');
            }}>Discard my changes and view saved revision</button>
          </div>
        </>}
      </section>}
      {quote.changeRequests.length > 0 && (
        <details className="quote-panel" open={quote.status === 'changes_requested'}>
          <summary>Customer change requests</summary>
          {quote.changeRequests.map((r) => (
            <div key={r.createdAt}>
              <h3>Revision {r.revision}</h3>
              <p>{r.details}</p>
              <time dateTime={r.createdAt}>{new Date(r.createdAt).toLocaleDateString()}</time>
            </div>
          ))}
        </details>
      )}
      <div className="quote-workbench">
        <div>
          <div className="quote-tabs" role="navigation" aria-label="Quote editor">
            {['Items', 'Proposal', 'Settings'].map((k) => (
              <button
                type="button"
                key={k}
                aria-current={tab === k ? 'page' : undefined}
                onClick={() => setTab(k)}
              >
                {k}
              </button>
            ))}
          </div>
          <fieldset disabled={!editable || busy || !!latest} className="quote-edit-fields">
            <label>Valid until<input type="date" value={draft.expiresOn} onChange={e=>update({expiresOn:e.target.value})}/></label>
            {tab === 'Items' && editable && <fieldset><legend>Proposal options</legend>
              {draft.options.map((o,i)=><div key={o.id}><label>Option name<input value={o.name} onChange={e=>update({options:draft.options.map(x=>x.id===o.id?{...x,name:e.target.value}:x)})}/></label>
                <label>Summary<input value={o.summary ?? ''} onChange={e=>update({options:draft.options.map(x=>x.id===o.id?{...x,summary:e.target.value}:x)})}/></label>
                <label><input type="radio" name="recommended" checked={!!o.isRecommended} onChange={()=>update({options:draft.options.map(x=>({...x,isRecommended:x.id===o.id}))})}/>Recommended</label>
                <button type="button" onClick={()=>update({options:draft.options.filter((_,n)=>n!==i).map((x,n)=>({...x,position:n+1})),lines:draft.lines.map(l=>l.optionId===o.id?{...l,optionId:null}:l)})}>Remove option</button></div>)}
              {admin && quote.options?.map(o=>o.marginMinor!=null && <p key={o.id}>{o.name} &middot; Cost {money(o.costMinor ?? null,quote.currency)} &middot; Gross margin {money(o.marginMinor,quote.currency)} ({(o.marginBps ?? 0)/100}%)</p>)}
              {draft.options.length<10 && <button type="button" onClick={()=>update({options:[...draft.options,{id:crypto.randomUUID(),name:['Good','Better','Best'][draft.options.length] ?? 'New option',summary:'',position:draft.options.length+1,isRecommended:false}]})}>Add proposal option</button>}
              {!!draft.options.length && draft.lines.map(l=><label key={l.id}>{l.name} belongs to<select value={l.optionId ?? ''} onChange={e=>update({lines:draft.lines.map(x=>x.id===l.id?{...x,optionId:e.target.value || null,...(e.target.value?{optional:false,preselected:false}:{})}:x)})}><option value="">All proposals</option>{draft.options.map(o=><option key={o.id} value={o.id}>{o.name}</option>)}</select></label>)}
            </fieldset>}
            {tab === 'Items' && (
              <QuoteItems
                id={id}
                clientId={quote.clientId}
                currency={quote.currency}
                features={features}
                priced={priced}
                costs={quote.marginMinor != null}
                sections={draft.sections}
                savedIds={quote.lines.map((l) => l.id)}
                lines={draft.lines}
                update={(lines: Line[]) => update({ lines })}
                problem={setError}
              />
            )}
            {tab === 'Proposal' && (
              <QuoteSections
                features={features}
                id={id}
                sections={draft.sections}
                update={(sections: QuoteSection[]) =>
                  update({
                    sections,
                    lines: draft.lines.map((l) =>
                      l.sectionId && !sections.some((s) => s.id === l.sectionId)
                        ? { ...l, sectionId: null }
                        : l
                    )
                  })
                }
                reviews={draft.reviews}
                setReviews={(reviews: QuoteReview[]) => update({ reviews })}
                problem={setError}
              />
            )}
            {tab === 'Settings' && (
              <section className="quote-panel">
                <h2>Quote settings</h2>
                <label>
                  Customer message
                  <textarea
                    rows={3}
                    value={draft.clientMessage}
                    onChange={(e) => update({ clientMessage: e.target.value })}
                  />
                </label>
                <label>
                  Terms
                  <textarea
                    disabled={!features.includes('FIN-007')}
                    rows={4}
                    value={draft.terms}
                    onChange={(e) => update({ terms: e.target.value })}
                  />
                </label>
                <label className="quote-check">
                  <input
                    type="checkbox"
                    checked={draft.signatureRequired}
                    onChange={(e) => update({ signatureRequired: e.target.checked })}
                  />
                  Require a signature
                </label>
                <div className="quote-grid">
                  <label>
                    Deposit method
                    <select
                      disabled={!quote.canEditPrices}
                      value={draft.depositMode}
                      onChange={(e) =>
                        update({ depositMode: e.target.value as Draft['depositMode'], deposit: '0' })
                      }
                    >
                      <option value="none">No deposit</option>
                      <option value="percent">Percentage</option>
                      <option value="fixed">{t('Fixed amount')}</option>
                    </select>
                  </label>
                  {draft.depositMode !== 'none' && (
                    <label>
                      {draft.depositMode === 'fixed' ? 'Deposit amount' : 'Deposit (%)'}
                      <input
                        type="number"
                        min="0"
                        step=".01"
                        max={draft.depositMode === 'percent' ? 100 : undefined}
                        value={draft.deposit}
                        onChange={(e) => update({ deposit: e.target.value })}
                      />
                    </label>
                  )}
                  {draft.depositMode !== 'none' && <>
                    <label><input type="checkbox" checked={draft.depositAllowCard} disabled={!quote.canEditPrices} onChange={e=>update({depositAllowCard:e.target.checked})}/>{t('Accept cards for this deposit')}</label>
                    <label><input type="checkbox" checked={draft.depositAllowAch} disabled={!quote.canEditPrices} onChange={e=>update({depositAllowAch:e.target.checked})}/>{t('Accept US bank payment for this deposit')}</label>
                  </>}
                  <InstallmentEditor value={draft.installmentTerms} currency={quote.currency} disabled={!quote.canEditPrices} change={installmentTerms=>update({installmentTerms})}/>
                  <label>{t('Overall discount (')}{quote.currency})<input type="number" min="0" step="any" disabled={!quote.canEditPrices} value={draft.globalFixed}
                    onChange={e=>update({globalFixed:e.target.value,globalDiscountBps:0})}/></label>
                  <label>
                    Overall discount (%)
                    <input
                      disabled={!quote.canEditPrices}
                      type="number"
                      min="0"
                      max="100"
                      step=".01"
                      value={draft.globalDiscountBps / 100}
                      onChange={(e) =>
                        update({ globalDiscountBps: Math.round(Number(e.target.value) * 100),globalFixed:'' })
                      }
                    />
                  </label>
                </div>
                <h3>Customer price display</h3>
                {(['showQuantity', 'showUnitPrice', 'showLineTotal', 'showTotal'] as const).map((k, i) => (
                  <label key={k} className="quote-check">
                    <input
                      type="checkbox"
                      disabled={!features.includes('FIN-005')}
                      checked={draft[k]}
                      onChange={(e) => update({ [k]: e.target.checked })}
                    />
                    {['Quantity', 'Unit price', 'Line total', 'Grand total'][i]}
                  </label>
                ))}
                <button
                  type="button"
                  hidden={!features.includes('FIN-025')}
                  className="secondary"
                  onClick={async () => {
                    try {
                      setSellers(
                        (
                          await graph<{ quoteSellerChoices: { id: string; displayName: string }[] }>(
                            'query($quote:ID!){quoteSellerChoices(quoteId:$quote){id displayName}}',{quote:quote.id}
                          )
                        ).quoteSellerChoices
                      );
                    } catch (e) {
                      setError(message(e));
                    }
                  }}
                >
                  Choose salesperson
                </button>
                {!!sellers.length && (
                  <label>
                    Salesperson
                    <select
                      value={draft.salespersonId}
                      onChange={(e) => update({ salespersonId: e.target.value })}
                    >
                      <option value="">Unassigned</option>
                      {sellers.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.displayName}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </section>
            )}
          </fieldset>
        </div>
        <aside className="quote-aside">
          <section className="quote-customer-display" aria-label={t('Customer mobile layout')}>
            <header>
              <h2>{t('What the customer sees')}</h2>
              <small>{t('On a phone')}</small>
            </header>
            <div className="quote-phone">
              <div className="quote-phone-brand">
                {quote.brand.logoAssetId && <img src={'/api/quote-logo/' + encodeURIComponent(id)} alt="" />}
                <div>
                  <strong>{quote.brand.businessName}</strong>
                  <small>
                    {quote.label} {quote.number}
                  </small>
                </div>
              </div>
              <h3>
                {draft.sections.find((s) => s.kind === 'intro')?.title || quote.label + ' ' + quote.number}
              </h3>
              {draft.expiresOn && <p>Valid until {draft.expiresOn}</p>}
              {!!draft.options.length && <label>Preview proposal <select value={previewTier} onChange={e=>setPreviewOption(e.target.value)}>
                {draft.options.map(o=><option key={o.id} value={o.id}>{o.name}</option>)}</select></label>}
              {draft.clientMessage && <p>{draft.clientMessage}</p>}
              <ul>
                {draft.lines.filter(l=>!l.optionId || l.optionId===previewTier).map((l) => {
                  const linePrice =
                    prices?.lines.find((p) => p.id === l.id)?.totalMinor ??
                    (!editable ? quote.lines.find((p) => p.id === l.id)?.totalMinor : null);
                  return (
                    <li key={l.id}>
                      <span>
                        <strong>{l.name || t('Untitled item')}</strong>
                        {l.optional && <small>{t(l.preselected ? 'Optional · Preselected' : 'Optional')}</small>}
                        {draft.showQuantity && <small>{t('Qty')} {l.quantity}</small>}
                      </span>
                      {priced && draft.showLineTotal && linePrice != null && (
                        <b>{money(linePrice, quote.currency)}</b>
                      )}
                    </li>
                  );
                })}
              </ul>
              {priced && draft.showTotal && (
                <div className="quote-preview-total">
                  <strong>{t('Total')}</strong>
                  <b>
                    {prices
                      ? money(prices.totalMinor, quote.currency)
                      : !editable
                        ? money(quote.options?.find(o=>o.id===previewTier)?.totalMinor ?? quote.totalMinor, quote.currency)
                        : '—'}
                  </b>
                </div>
              )}
              {draft.showTotal && benefitsSummary}
              {draft.terms && <p className="quote-preview-terms">{draft.terms}</p>}
            </div>
          </section>
          {priced && (
            <section className="quote-panel summary">
              <h2>{t('Quote summary')}</h2>
              <dl>
                {prices && (
                  <>
                    <dt>Subtotal</dt>
                    <dd>{money(prices.subtotalMinor, quote.currency)}</dd>
                    <dt>Discount</dt>
                    <dd>{money(prices.discountMinor, quote.currency)}</dd>
                    <dt>Tax</dt>
                    <dd>{money(prices.taxMinor, quote.currency)}</dd>
                  </>
                )}
                <dt>{t('Total')}</dt>
                <dd>
                  <strong>{money(amount ?? null, quote.currency)}</strong>
                </dd>
                <dt>Deposit</dt>
                <dd>{money(prices?.depositMinor ?? (!dirty ? savedOption?.depositMinor ?? quote.depositMinor : null), quote.currency)}</dd>
                {quote.marginMinor != null && (
                  <>
                    <dt>Internal profit</dt>
                    <dd>{money(prices?.profitMinor ?? quote.marginMinor, quote.currency)}</dd>
                    <dt>Margin</dt>
                    <dd>
                      {(prices?.marginBps ?? quote.marginBps) != null
                        ? String((prices?.marginBps ?? quote.marginBps)! / 100) + '%'
                        : '—'}
                    </dd>
                  </>
                )}
              </dl>
              {benefitsSummary}
              <Alert>{benefits?.error || financing?.error}</Alert>
            </section>
          )}
          <QuoteActions sendOpen={sendOpen} setSendOpen={setSendOpen} quote={quote} dirty={dirty} reload={load} notify={setNotice} problem={setError} />
        </aside>
      </div>
    </section>
  );
}
