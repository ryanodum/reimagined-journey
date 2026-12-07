'use client';
import { useWebLocale } from '../WebLocale';
import { useState } from 'react';
import Link from 'next/link';
import type {
  QuoteLineInput,
  QuoteSection,
  QuoteReview
} from '../../../../packages/contracts/src/quote-editor';
import { markedUpPrice } from '../../../../packages/domains/src/quote-pricing';
import { graph, message } from '../../lib/staff';
import { ClientGalleryPicker } from './ClientGalleryPicker';
import { assetUrl, major, minor, uploadAsset, type CatalogItem } from './model';

export type Line = QuoteLineInput & {
  id: string;
  name: string;
  quantity: string;
  price: string;
  catalogPhoto?:string|null; cost: string; fixedDiscount?:string;
};
export function toLine(
  line: {
    id: string;
    name: string;
    quantity: string;
    unitPriceMinor?: string | null;
    unitCostMinor?: string | null; discountFixedMinor?: string|null;
  },
  currency: string
): Line {
  return { ...line,fixedDiscount:major(line.discountFixedMinor,currency), price: major(line.unitPriceMinor, currency), cost: major(line.unitCostMinor, currency) };
}
export function wireLines(lines: Line[], currency: string, costs: boolean, prices: boolean): QuoteLineInput[] {
  return lines.map((l) => ({
    id: l.id, optionId:l.optionId,
    name: l.name,
    description: l.description,
    quantity: l.quantity,
    catalogItemId: l.catalogItemId,
    ...(prices ? {
      ...(l.price !== '' ? { unitPriceMinor: minor(l.price, currency) } : {}),
      taxBps: l.taxBps,
      useDocumentTax: l.useDocumentTax,
      discountFixedMinor: minor(l.fixedDiscount || '0',currency),discountBps: l.discountBps
    } : {}),
    ...(costs && l.cost !== '' ? { unitCostMinor: minor(l.cost, currency), markupRate: l.markupRate } : {}),
    optional: !!l.optional,
    preselected: !!l.optional && !!l.preselected,
    imageId: l.imageId,
    sectionId: l.sectionId
  }));
}
function Upload({
  label,
  id,
  kind,
  accept,
  onChange,
  problem
}: {
  label: string;
  id: string;
  kind: string;
  accept: string;
  onChange: (a: string) => void;
  problem: (m: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <label className="quote-upload">
      {busy ? 'Uploading…' : label}
      <input
        type="file"
        disabled={busy}
        accept={accept}
        onChange={async (e) => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = '';
          if (!file) return;
          setBusy(true);
          problem('');
          try {
            onChange(await uploadAsset(id, kind, file));
          } catch (err) {
            problem(message(err));
          } finally {
            setBusy(false);
          }
        }}
      />
    </label>
  );
}
const images = 'image/jpeg,image/png,image/webp';
export function QuoteItems({
  features,
  lines,
  update,
  id,
  clientId,
  currency,
  costs,
  priced,
  savedIds,
  sections,
  problem
}: {
  features: string[];
  sections: QuoteSection[];
  savedIds: string[];
  lines: Line[];
  update: (rows: Line[]) => void;
  id: string;
  clientId: string;
  currency: string;
  costs: boolean;
  priced: boolean;
  problem: (m: string) => void;
}) {
  const [search,setSearch]=useState(''),[category,setCategory]=useState('');
  const [catalogMessage, setCatalogMessage] = useState('');
  const [catalog, setCatalog] = useState<CatalogItem[] | null>(null);
  const {t}=useWebLocale();
  const matches=(catalog ?? []).filter(c=>(!category || category===c.categoryName) && (c.name+' '+(c.sku ?? '')).toLowerCase().includes(search.toLowerCase()));
  function change(i: number, patch: Partial<Line>) {
    update(lines.map((l, n) => (n === i ? { ...l, ...patch } : l)));
  }
  function add(item?: CatalogItem) {
    update([
      ...lines,
      {
        id: crypto.randomUUID(),
        name: item?.name ?? '',
        description: item?.description ?? '',
        quantity: '1',
        price: item ? major(item.unitPriceMinor, currency) : '0.00',
        cost: item ? major(item.unitCostMinor, currency) : '0.00',
        optional: false,
        preselected: false,
        catalogPhoto:item?.imageAssetId,
        imageId:item?.imageAssetId ?? null,
        catalogItemId: item?.id ?? null,
        useDocumentTax: item?.taxable ?? true,
        taxBps: 0,
        discountBps: 0
      }
    ]);
  }
  return (
    <section className="quote-panel">
      <h2>Line items</h2>
      {catalogMessage && <p role="status">{catalogMessage}</p>}
      {lines.map((l, i) => (
        <div key={l.id} className="quote-line">
          <div className="quote-line-basics">
          <label>
            Item name
            <input
              required
              maxLength={250}
              value={l.name}
              onChange={(e) => change(i, { name: e.target.value })}
            />
          </label>
            <label>
              Quantity
              <input
                type="number"
                step="0.000001"
                min="0.000001"
                required
                value={l.quantity}
                onChange={(e) => change(i, { quantity: e.target.value })}
              />
            </label>
            {priced && (
              <label>
                Unit price ({currency})
                <input
                  type="text"
                  inputMode="decimal"
                  value={l.price}
                  onChange={(e) => change(i, { price: e.target.value, markupRate: null })}
                />
              </label>
            )}
            <button className="quote-remove" type="button" aria-label="Remove item" title="Remove item" onClick={() => update(lines.filter((_, n) => n !== i))}>×</button>
          </div>
          {sections.some((s) => s.kind === 'items') && (
            <label>
              Items section
              <select
                value={l.sectionId ?? ''}
                onChange={(e) => change(i, { sectionId: e.target.value || null })}
              >
                <option value="">Ungrouped items</option>
                {sections
                  .filter((s) => s.kind === 'items')
                  .map((s, idx) => (
                    <option key={s.id} value={s.id}>
                      {s.title || 'Items section ' + (idx + 1)}
                    </option>
                  ))}
              </select>
            </label>
          )}
          <div className="quote-tools">
            <label>
              <input
                type="checkbox"
                disabled={!features.includes('FIN-017')}
                checked={!!l.optional}
                onChange={(e) => change(i, { optional: e.target.checked, preselected: false })}
              />
              Optional item
            </label>
            {l.optional && (
              <label>
                <input
                  type="checkbox"
                  checked={!!l.preselected}
                  onChange={(e) => change(i, { preselected: e.target.checked })}
                />
                Preselect for customer
              </label>
            )}
          </div>
          <details className="quote-line-details" open={!savedIds.includes(l.id)}>
            <summary>Item details</summary>
          <label>
            Description
            <textarea
              rows={2}
              value={l.description ?? ''}
              onChange={(e) => change(i, { description: e.target.value })}
            />
          </label>
          <div className="quote-grid">
            {costs && (
              <>
                <label>
                  Unit cost ({currency})
                  <input
                    inputMode="decimal"
                    value={l.cost}
                    onChange={(e) => change(i, { cost: e.target.value })}
                  />
                </label>
                <label>
                  Markup (%)
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={l.markupRate != null ? Number(l.markupRate) * 100 : ''}
                    onChange={(e) => {
                      if (e.target.value === '') {
                        change(i, { markupRate: null });
                        return;
                      }
                      const rate = Number(e.target.value);
                      try {
                        change(i, {
                          markupRate: String(rate / 100),
                          price: major(
                            markedUpPrice(minor(l.cost || '0', currency), Math.round(rate * 100)),
                            currency
                          )
                        });
                      } catch (err) {
                        problem(message(err));
                      }
                    }}
                  />
                </label>
              </>
            )}
            {priced && (
              <>
                <label>
                  Discount (%)
                  <input
                    type="number"
                    min="0"
                    max="100"
                    step=".01"
                    value={(l.discountBps ?? 0) / 100}
                    onChange={(e) => change(i, { discountBps: Math.round(Number(e.target.value) * 100), fixedDiscount:'' })}
                  />
                </label>
                <label>{t('Line discount (')}{currency})<input type="number" min="0" step="any" value={l.fixedDiscount ?? ''}
                  onChange={e=>change(i,{fixedDiscount:e.target.value,discountBps:0})}/></label>
                <label><input type="checkbox" checked={l.useDocumentTax ?? (l.taxBps ?? 0) === 0}
                  onChange={e=>change(i,{useDocumentTax:e.target.checked})}/>Use document tax</label>
                <label>
                  Tax (%)
                  <input
                    type="number"
                    min="0"
                    max="100"
                    step=".01"
                    disabled={l.useDocumentTax ?? (l.taxBps ?? 0) === 0}
                    value={(l.taxBps ?? 0) / 100}
                    onChange={(e) => change(i, { taxBps: Math.round(Number(e.target.value) * 100) })}
                  />
                </label>
              </>
            )}
          </div>
          {l.imageId && (
            <div className="quote-tools">
              <img className="asset-thumb" alt={'Image for ' + l.name} src={l.catalogPhoto===l.imageId ? '/api/pricebook/photos/'+l.imageId+'?client='+clientId : assetUrl(id, l.imageId)} />
              <button type="button" onClick={() => change(i, { imageId: null })}>
                Remove image
              </button>
            </div>
          )}
          {features.includes('FIN-020') && costs && savedIds.includes(l.id) && !l.catalogItemId && (
            <button
              type="button"
              onClick={async () => {
                try {
                  const d = await graph<{ saveQuoteItemToCatalog: { name: string } }>(
                    'mutation($input:SaveQuoteCatalogInput!){saveQuoteItemToCatalog(input:$input){id name}}',
                    { input: { commandId: crypto.randomUUID(), quoteId: id, lineId: l.id } }
                  );
                  setCatalogMessage(d.saveQuoteItemToCatalog.name + ' saved to pricebook.');
                } catch (e) {
                  problem(message(e));
                }
              }}
            >
              Save line to pricebook
            </button>
          )}
          {features.includes('FIN-018') && (
            <Upload
              id={id}
              label="Line image"
              kind="line"
              accept={images}
              problem={problem}
              onChange={(a) => change(i, { imageId: a })}
            />
          )}
          </details>
        </div>
      ))}
      <div className="quote-tools">
        <button
          className="secondary"
          type="button"
          disabled={lines.length >= 100 || !priced}
          onClick={() => add()}
        >
          Add custom item
        </button>
        <button
          type="button"
          className="secondary"
          onClick={async () => {
            try {
              const d = await graph<{ quoteCatalogChoices: CatalogItem[] }>(
                'query($client:ID!){quoteCatalogChoices(clientId:$client){id name kind sku categoryName imageAssetId description taxable unitPriceMinor currency ' +
                  (costs ? 'unitCostMinor' : '') +
                  '}}',
                { client: clientId }
              );
              setCatalog(d.quoteCatalogChoices.filter((c) => c.currency === currency));
            } catch (e) {
              problem(message(e));
            }
          }}
        >
          Choose from pricebook
        </button>
      </div>
      {catalog && (
        <>
          <label>Search pricebook<input type="search" value={search} onChange={e=>setSearch(e.target.value)}/></label>
          <label>Category<select value={category} onChange={e=>setCategory(e.target.value)}>
            <option value="">All categories</option>{Array.from(new Set(catalog.map(c=>c.categoryName).filter(Boolean))).map(c=><option key={c} value={c!}>{c}</option>)}
          </select></label>
          <label>Pricebook item<select value="" onChange={e=>{const item=catalog.find(c=>c.id===e.target.value);if(item){add(item);setCatalog(null);}}}>
            <option value="">Select an item</option>{matches.map(c=><option key={c.id} value={c.id}>{c.name} · {c.kind}</option>)}</select></label>
          {matches.filter(c=>c.imageAssetId).map(c=>
            <button key={c.id} type="button" onClick={()=>{add(c);setCatalog(null);}}>
              {c.imageAssetId && <img alt="" width="44" src={'/api/pricebook/photos/'+c.imageAssetId+'?client='+clientId}/>} {c.name} · {c.categoryName ?? c.kind}
            </button>)}
          {!catalog.length && <Link href="/pricebook">Create a pricebook item</Link>}
        </>
      )}
    </section>
  );
}
export function QuoteSections({
  features,
  id,
  sections,
  update,
  reviews,
  setReviews,
  problem
}: {
  features: string[];
  id: string;
  sections: QuoteSection[];
  update: (s: QuoteSection[]) => void;
  reviews: QuoteReview[];
  setReviews: (s: QuoteReview[]) => void;
  problem: (m: string) => void;
}) {
  const [choices, setChoices] = useState<QuoteReview[] | null>(null);
  function patch(i: number, p: Partial<QuoteSection>) {
    update(sections.map((s, n) => (n === i ? { ...s, ...p } : s)));
  }
  function move(i: number, dir: number) {
    const copy = sections.slice();
    [copy[i], copy[i + dir]] = [copy[i + dir], copy[i]];
    update(copy);
  }
  return (
    <section className="quote-panel">
      <h2>Proposal sections</h2>
      {sections.map((s, i) => (
        <div className="quote-line" key={s.id}>
          <div className="quote-tools spread">
            <strong>{s.kind === 'intro' ? 'Introduction' : s.kind[0].toUpperCase() + s.kind.slice(1)}</strong>
            <div>
              <button type="button" disabled={i === 0} onClick={() => move(i, -1)}>
                Move up
              </button>{' '}
              <button type="button" disabled={i === sections.length - 1} onClick={() => move(i, 1)}>
                Move down
              </button>{' '}
              <button type="button" onClick={() => update(sections.filter((_, n) => n !== i))}>
                Remove section
              </button>
            </div>
          </div>
          <label>
            Section title
            <input value={s.title ?? ''} onChange={(e) => patch(i, { title: e.target.value })} />
          </label>
          {['text', 'intro'].includes(s.kind) && (
            <label>
              Section text
              <textarea rows={4} value={s.body ?? ''} onChange={(e) => patch(i, { body: e.target.value })} />
            </label>
          )}
          {s.headerImageId && (
            <img
              alt={s.title ?? 'Introduction image'}
              className="asset-thumb"
              src={assetUrl(id, s.headerImageId)}
            />
          )}
          {s.kind === 'intro' && (
            <Upload
              id={id}
              label="Introduction image"
              kind="intro"
              accept={images}
              problem={problem}
              onChange={(a) => patch(i, { headerImageId: a })}
            />
          )}
          {['gallery', 'attachments'].includes(s.kind) && (
            <>
              <div className="quote-gallery">
                {s.assetIds.map((a, idx) => (
                  <div key={a}>
                    {s.kind === 'gallery' ? (
                      <img alt={'Gallery image ' + (idx + 1)} src={assetUrl(id, a)} className="asset-thumb" />
                    ) : (
                      <a href={assetUrl(id, a)}>Attachment {idx + 1}</a>
                    )}
                    <button
                      type="button"
                      disabled={idx === 0}
                      onClick={() => {
                        const list = s.assetIds.slice();
                        [list[idx], list[idx - 1]] = [list[idx - 1], list[idx]];
                        patch(i, { assetIds: list });
                      }}
                    >
                      Move earlier
                    </button>
                    <button
                      type="button"
                      onClick={() => patch(i, { assetIds: s.assetIds.filter((v) => v !== a) })}
                    >
                      Remove
                    </button>
                  </div>
                ))}
              </div>
              {s.kind==='gallery' && s.assetIds.length<10 && <ClientGalleryPicker quote={id} selected={s.assetIds} onSelect={asset=>patch(i,{assetIds:[...s.assetIds,asset]})}/>}
              {!(s.kind === 'gallery' && s.assetIds.length >= 10) && (
                <Upload
                  id={id}
                  label={s.kind === 'gallery' ? 'Add gallery image' : 'Add attachment'}
                  kind={s.kind === 'gallery' ? 'gallery' : 'attachment'}
                  accept={s.kind === 'gallery' ? images : images + ',application/pdf'}
                  problem={problem}
                  onChange={(a) => patch(i, { assetIds: [...s.assetIds, a] })}
                />
              )}
            </>
          )}
        </div>
      ))}
      <label>
        Add section
        <select
          value=""
          onChange={(e) => {
            const kind = e.target.value as QuoteSection['kind'];
            if (kind)
              update([
                ...sections,
                { id: crypto.randomUUID(), kind, title: null, body: null, headerImageId: null, assetIds: [] }
              ]);
          }}
        >
          <option value="">Choose a section type</option>
          {['intro', 'text', 'items', 'gallery', 'reviews', 'attachments']
            .filter(
              (k) =>
                k === 'items' ||
                features.includes(
                  (
                    {
                      text: 'FIN-021',
                      intro: 'FIN-022',
                      gallery: 'FIN-023',
                      reviews: 'FIN-024',
                      attachments: 'FIN-023'
                    } as Record<string, string>
                  )[k]
                )
            )
            .map((k) => (
              <option value={k} key={k}>
                {k === 'intro' ? 'Introduction' : k[0].toUpperCase() + k.slice(1)}
              </option>
            ))}
        </select>
      </label>
      {(features.includes('FIN-024') || reviews.length > 0) && <h3>Google reviews</h3>}
      {reviews.map((r) => (
        <div key={r.id} className="quote-tools">
          <span>
            {r.author} · {r.rating}/5
          </span>
          <button type="button" onClick={() => setReviews(reviews.filter((v) => v.id !== r.id))}>
            Remove review
          </button>
        </div>
      ))}
      <button
        type="button"
        hidden={!features.includes('FIN-024')}
        className="secondary"
        onClick={async () => {
          try {
            const data = await graph<{ quoteReviewChoices: QuoteReview[] }>(
              'query($id:ID!){quoteReviewChoices(quoteId:$id){id author rating text publishedAt}}',
              { id }
            );
            setChoices(data.quoteReviewChoices);
          } catch (e) {
            problem(message(e));
          }
        }}
      >
        Choose reviews
      </button>
      {choices && (
        <label>
          Available review
          <select
            value=""
            disabled={reviews.length >= 3}
            onChange={(e) => {
              const review = choices.find((r) => r.id === e.target.value);
              if (review) setReviews([...reviews, review]);
            }}
          >
            <option value="">{choices.length ? 'Select a review' : 'No connected reviews available'}</option>
            {choices
              .filter((r) => !reviews.some((a) => a.id === r.id))
              .map((r) => (
                <option key={r.id} value={r.id}>
                  {r.author} · {r.rating}/5 · {r.text.slice(0, 60)}
                </option>
              ))}
          </select>
        </label>
      )}
    </section>
  );
}
