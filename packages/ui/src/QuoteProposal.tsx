'use client';

import { useEffect, useRef, useState } from 'react';
import type {
  AttachSignature,
  PublicLine,
  PublicQuote,
  QuoteActionResult,
  QuoteSection,
} from '../../contracts/src/quote-proposal';
import QuoteSignature from './QuoteSignature';
import type { SignatureStrokes } from './QuoteSignature';
import './quote-proposal.css';

type Selected = string[];
interface Approval {
  requestId: string;
  expectedRevision: number;
  selectedIds: Selected;
  selectedOptionId?:string;
  signature?: AttachSignature;
  consent: true;
}
interface ChangeRequest {
  requestId: string;
  expectedRevision: number;
  details: string;
}
export interface QuoteProposalProps {
  quote: PublicQuote;
  loadSelection: (selected: Selected, optionId?:string) => Promise<PublicQuote>;
  assetUrl: (assetId: string, attachment?: boolean) => string;
  pdfUrl?: string;
  logoUrl?: string;
  readOnly: boolean;
  selectionEnabled?: boolean;
  depositPayment?: React.ReactNode;
  approve?: (action: Approval) => Promise<QuoteActionResult>;
  requestChanges?: (action: ChangeRequest) => Promise<QuoteActionResult>;
}
function money(minor: string, currency: string) {
  const format = new Intl.NumberFormat('en-US', { style: 'currency', currency });
  const digits = format.resolvedOptions().maximumFractionDigits ?? 2;
  const unit = 10n ** BigInt(digits),
    amount = BigInt(minor);
  return format
    .formatToParts(amount / unit)
    .map((part) =>
      part.type === 'fraction' ? (amount % unit).toString().padStart(digits, '0') : part.value
    )
    .join('');
}

export default function QuoteProposal({
  quote: initial,
  loadSelection,
  assetUrl,
  pdfUrl,
  logoUrl,
  readOnly,
  selectionEnabled = true,
  depositPayment,
  approve,
  requestChanges,
}: QuoteProposalProps) {
  const [quote, setQuote] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [pendingSelection, setPendingSelection] = useState<Set<string> | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [panel, setPanel] = useState<'none' | 'approval' | 'changes'>('none');
  const [signatureMode, setSignatureMode] = useState<'typed' | 'drawn'>('typed');
  const [signer, setSigner] = useState('');
  const [strokes, setStrokes] = useState<SignatureStrokes>([]);
  const [consent, setConsent] = useState(false);
  const [details, setDetails] = useState('');
  const response = useRef<HTMLFormElement>(null);
  const noticeNode = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (panel !== 'none') {
      const first = response.current?.querySelector<HTMLElement>(
        'input:not([type=checkbox]), textarea, h3'
      );
      first?.focus();
    }
  }, [panel]);
  useEffect(() => {
    if (notice) noticeNode.current?.focus();
  }, [notice]);
  const running = useRef(false);
  const retry = useRef<{ payload: string; id: string } | null>(null);
  const selected = quote.lines.filter((l) => l.optional && l.selected).map((l) => l.id);
  const reason = (quote as PublicQuote & {actionabilityReason?:string|null}).actionabilityReason;
  const actionable = quote.status === 'awaiting_response' && !reason;
  const canChoose = selectionEnabled && (actionable || (readOnly && quote.status === 'draft'));
  async function run(operation: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await operation();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The quote could not be updated.');
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  function idFor(payload: unknown) {
    const key = JSON.stringify(payload);
    if (retry.current?.payload !== key) retry.current = { payload: key, id: crypto.randomUUID() };
    return retry.current.id;
  }
  async function select(id: string, on: boolean) {
    const ids = on ? [...selected, id] : selected.filter((value) => value !== id);
    setPendingSelection(new Set(ids));
    try {
      const refreshed = await loadSelection(ids,quote.selectedOptionId ?? undefined);
      if (refreshed.revision !== quote.revision)
        throw new Error('A revised quote is available. Reopen it before choosing options.');
      setQuote(refreshed);
      setConsent(false);
    } finally {
      setPendingSelection(null);
    }
  }
  function finish(result: QuoteActionResult, message: string) {
    setQuote((q) => ({
      ...q,
      status: result.status,
      totalMinor: result.totalMinor,
      depositMinor: result.depositMinor,
    }));
    setPanel('none');
    setNotice(message);
    retry.current = null;
  }
  async function sign() {
    if (!approve || readOnly || !consent) return;
    if (quote.signatureRequired && !signer.trim()) throw new Error('Enter your full name.');
    if (quote.signatureRequired && signatureMode === 'drawn' && !strokes.some((s) => s.length > 1))
      throw new Error('Draw your signature, or choose to type it.');
    const signature = quote.signatureRequired
      ? {
          method: signatureMode,
          name: signer.trim(),
          consent: true as const,
          ...(signatureMode === 'drawn' ? { strokes } : {}),
        }
      : undefined;
    const payload = {
      expectedRevision: quote.revision,
      selectedIds: selected, ...(quote.selectedOptionId ? {selectedOptionId:quote.selectedOptionId}:{}),
      consent: true as const,
      ...(signature ? { signature } : {}),
    };
    finish(
      await approve({ ...payload, requestId: idFor(['approve', payload]) }),
      'Your approval has been sent.'
    );
  }
  function row(line: PublicLine) {
    if(line.optionId && line.optionId!==quote.selectedOptionId) return null;
    return (
      <li key={line.id} className={'qp-item' + (line.optional ? ' qp-optional' : '')}>
        {line.imageId && <img src={assetUrl(line.imageId)} alt={line.name} loading="lazy" />}
        <div className="qp-item-copy">
          {line.optional ? (
            <label className="qp-choice">
              <input
                type="checkbox"
                checked={pendingSelection ? pendingSelection.has(line.id) : line.selected}
                disabled={busy || !canChoose}
                onChange={(e) => void run(() => select(line.id, e.target.checked))}
              />
              <strong>{line.name}</strong>
            </label>
          ) : (
            <strong>{line.name}</strong>
          )}
          {line.optional && <small>{line.preselected ? 'Recommended option' : 'Optional item'}</small>}
          {line.description && <p>{line.description}</p>}
          {(line.quantity !== null || line.unitPriceMinor !== null) && (
            <small>
              {line.quantity !== null ? 'Quantity ' + line.quantity : ''}
              {line.unitPriceMinor !== null
                ? (line.quantity !== null ? ' · ' : '') +
                  money(line.unitPriceMinor, quote.currency) +
                  ' each'
                : ''}
            </small>
          )}
        </div>
        {line.totalMinor !== null && <b>{money(line.totalMinor, quote.currency)}</b>}
      </li>
    );
  }
  function reviews() {
    return (
      <div className="qp-reviews">
        {quote.reviews.map((r) => (
          <figure key={r.id}>
            <blockquote>{r.text}</blockquote>
            <figcaption>
              {r.author} · {r.rating} out of 5
            </figcaption>
          </figure>
        ))}
      </div>
    );
  }
  function section(s: QuoteSection) {
    const items = quote.lines.filter((l) => l.sectionId === s.id);
    return (
      <section key={s.id} className="qp-section">
        {s.headerImageId && (
          <img
            className="qp-cover"
            src={assetUrl(s.headerImageId)}
            alt={s.title ?? 'Project introduction'}
          />
        )}
        {s.title && <h3>{s.title}</h3>}
        {s.body && <p className="qp-prose">{s.body}</p>}
        {items.length > 0 && <ul className="qp-items">{items.map(row)}</ul>}
        {s.kind === 'gallery' && (
          <div className="qp-gallery">
            {s.assetIds.map((asset, i) => (
              <a key={asset} href={assetUrl(asset)} target="_blank" rel="noopener">
                <img
                  src={assetUrl(asset)}
                  alt={(s.title ?? 'Project photo') + ' ' + (i + 1)}
                  loading="lazy"
                />
              </a>
            ))}
          </div>
        )}
        {s.kind === 'attachments' && (
          <ul>
            {s.assetIds.map((asset, i) => (
              <li key={asset}>
                <a href={assetUrl(asset, true)}>Download attachment {i + 1}</a>
              </li>
            ))}
          </ul>
        )}
        {s.kind === 'reviews' && reviews()}
      </section>
    );
  }
  const outsideSections = quote.lines.filter((l) => !quote.sections.some((s) => s.id === l.sectionId));
  return (
    <article
      className={'quote-proposal' + (panel === 'none' ? '' : ' qp-responding')}
      aria-label={quote.label + ' ' + quote.number}
    >
      <header
        className="qp-header"
        style={{
          borderTopColor: /^#[a-f0-9]{6}$/i.test(quote.brand.headerColor)
            ? quote.brand.headerColor
            : undefined,
        }}
      >
        <div>
          {logoUrl && quote.brand.logoAssetId && (
            <img className="qp-logo" alt={quote.brand.businessName + ' logo'} src={logoUrl} />
          )}
          <p>{quote.brand.businessName}</p>
          {reason && <p role="status">{reason}</p>}
          {quote.expiresOn && <p>Valid until {new Intl.DateTimeFormat('en-US',{dateStyle:'long',timeZone:'UTC'}).format(new Date(quote.expiresOn.slice(0,10)+'T12:00:00Z'))}</p>}
          <h2>
            {quote.label} {quote.number}
          </h2>
        </div>
        <div>
          <span>{quote.status==='awaiting_response' ? 'Ready for your review' : quote.status[0].toUpperCase()+quote.status.slice(1).replaceAll('_',' ')}</span>
          <small>Revision {quote.revision}</small>
        </div>
      </header>
      {quote.clientMessage && <p className="qp-prose">{quote.clientMessage}</p>}
      {quote.sections.map(section)}
      {!!quote.options?.length && <fieldset><legend>Choose your proposal</legend><div className="qp-gallery">{quote.options.map(o=>
        <label key={o.id} style={{border:'1px solid currentColor',borderRadius:10,padding:'1rem',display:'block'}}><input type="radio" name={'proposal-'+quote.id} checked={o.id===quote.selectedOptionId} disabled={busy || !(actionable || (readOnly && quote.status==='draft'))}
          onChange={()=>void run(async()=>{setQuote(await loadSelection(selected,o.id));setConsent(false);})}/>
          <strong>{o.name}</strong>{o.isRecommended && <small style={{display:'inline-block',marginLeft:8,background:'#e6f1eb',color:'#195539',padding:'2px 8px',borderRadius:12}}>Recommended</small>}<p>{o.summary}</p>
          {quote.lines.filter(l=>l.optionId===o.id).map(l=><p key={l.id}>{l.name}</p>)}
          {o.subtotalMinor!==null && <p>Subtotal {money(o.subtotalMinor,quote.currency)}</p>}
          {o.discountMinor!==null && BigInt(o.discountMinor)>0n && <p>Discount {money(o.discountMinor,quote.currency)}</p>}
          {o.taxMinor!==null && <p>Tax {money(o.taxMinor,quote.currency)}</p>}
          {o.totalMinor!==null && <p><strong>Total {money(o.totalMinor,quote.currency)}</strong></p>}</label>)}</div></fieldset>}
      {quote.memberDiscountName && quote.memberDiscountMinor && <p>{quote.memberDiscountName} member savings {money(quote.memberDiscountMinor,quote.currency)}</p>}
      {quote.financingPreview?.eligible && <section><h3>Estimated financing payments</h3>{quote.financingPreview.plans.map(p=><p key={p.months}>{money(p.monthlyMinor,quote.currency)}/month for {p.months} months at {p.aprBps/100}% APR</p>)}</section>}
      {outsideSections.length > 0 && <ul className="qp-items">{outsideSections.map(row)}</ul>}
      {quote.reviews.length > 0 && !quote.sections.some((s) => s.kind === 'reviews') && (
        <section className="qp-section">
          <h3>Customer reviews</h3>
          {reviews()}
        </section>
      )}
      {quote.showTotal && !!quote.installmentTerms?.length && <section><h3>Payment schedule</h3>
        <ol>{quote.installmentTerms.map((stage,index)=><li key={index}>{stage.label} · {stage.kind==='fixed' ? money(stage.amountMinor ?? '0',quote.currency) : stage.kind==='percentage' ? String((stage.basisPoints ?? 0)/100)+'%' : 'Remaining balance'}{stage.dueOn ? ' · '+stage.dueOn : ''}</li>)}</ol>
      </section>}
      {(quote.totalMinor !== null || (quote.depositMode !== 'none' && quote.depositMinor !== null)) && (
        <dl className="qp-totals" aria-live="polite" aria-busy={pendingSelection !== null}>
          {quote.totalMinor !== null && (
            <div>
              <dt>Total</dt>
              <dd>{money(quote.totalMinor, quote.currency)}</dd>
            </div>
          )}
          {quote.depositMode !== 'none' && quote.depositMinor !== null && (
            <div>
              <dt>Deposit requested</dt>
              <dd>{money(quote.depositMinor, quote.currency)}</dd>
            </div>
          )}
        </dl>
      )}
      {(quote.terms || quote.brand.standardTerms) && (
        <details className="qp-terms">
          <summary>Terms and conditions</summary>
          <p>{quote.terms ?? quote.brand.standardTerms}</p>
        </details>
      )}
      {quote.brand.footer && <p className="qp-footer">{quote.brand.footer}</p>}
      {pdfUrl && (
        <a href={pdfUrl} target="_blank" rel="noopener">
          Open printable PDF
        </a>
      )}
      {error && (
        <p role="alert" className="qp-error">
          {error}
        </p>
      )}
      {notice && (
        <p ref={noticeNode} tabIndex={-1} role="status" className="qp-notice">
          {notice}
        </p>
      )}
      {depositPayment}
      {actionable && !readOnly && panel === 'none' && (
        <div className="qp-actions">
          {approve && (
            <button className="qp-primary" disabled={busy} onClick={() => setPanel('approval')}>
              Approve {quote.label.toLowerCase()}
            </button>
          )}
          {requestChanges && (
            <button disabled={busy} onClick={() => setPanel('changes')}>
              Request changes
            </button>
          )}
        </div>
      )}
      {actionable && !readOnly && panel === 'approval' && (
        <form
          ref={response}
          className="qp-response"
          onSubmit={(e) => {
            e.preventDefault();
            void run(sign);
          }}
        >
          <h3 tabIndex={-1}>Confirm approval</h3>
          {quote.totalMinor !== null && (
            <p>
              {quote.label} {quote.number} · {money(quote.totalMinor, quote.currency)}
            </p>
          )}
          {quote.signatureRequired && (
            <>
              <label>
                Full name
                <input
                  autoComplete="name"
                  required
                  maxLength={160}
                  value={signer}
                  onChange={(e) => setSigner(e.target.value)}
                />
              </label>
              <label>
                Signature method
                <select
                  value={signatureMode}
                  onChange={(e) => setSignatureMode(e.target.value as 'typed' | 'drawn')}
                >
                  <option value="typed">Type my signature</option>
                  <option value="drawn">Draw my signature</option>
                </select>
              </label>
              {signatureMode === 'drawn' ? (
                <QuoteSignature strokes={strokes} onChange={setStrokes} disabled={busy} />
              ) : (
                !!signer && <p className="qp-typed">{signer}</p>
              )}
            </>
          )}
          <label className="qp-choice">
            <input
              type="checkbox"
              required
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
            />
            I approve this {quote.label.toLowerCase()} and agree to its terms.
          </label>
          <div className="qp-actions">
            <button className="qp-primary" disabled={busy || !consent}>
              Confirm approval
            </button>
            <button type="button" disabled={busy} onClick={() => setPanel('none')}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {actionable && !readOnly && panel === 'changes' && (
        <form
          ref={response}
          className="qp-response"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              if (!requestChanges) return;
              const payload = { expectedRevision: quote.revision, details: details.trim() };
              finish(
                await requestChanges({ ...payload, requestId: idFor(['changes', payload]) }),
                'Your change request has been sent.'
              );
            });
          }}
        >
          <label>
            Requested changes
            <textarea
              required
              maxLength={5000}
              rows={4}
              value={details}
              onChange={(e) => setDetails(e.target.value)}
            />
          </label>
          <div className="qp-actions">
            <button className="qp-primary" disabled={busy || !details.trim()}>
              Send change request
            </button>
            <button type="button" disabled={busy} onClick={() => setPanel('none')}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </article>
  );
}
