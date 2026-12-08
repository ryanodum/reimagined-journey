'use client';
import { useEffect, useState } from 'react';
import { graph, message } from '../lib/staff';
import { money, type CatalogItem } from './quotes/model';
import { useWebLocale } from './WebLocale';

export function CatalogItemPicker({ clientId, jobId, invoice = false, currency, costs = false, disabled, onAdd }: {
  clientId?: string; invoice?: boolean; jobId?: string; currency: string; costs?: boolean; disabled?: boolean;
  onAdd: (item: CatalogItem) => void;
}) {
  const { t } = useWebLocale();
  const [open, setOpen] = useState(false), [search, setSearch] = useState(''), [category, setCategory] = useState('');
  const [items, setItems] = useState<CatalogItem[]>(), [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    setItems(undefined); setError(''); setSearch(''); setCategory('');
    if (open && (jobId || clientId)) {
      const source = jobId ? 'jobCatalogChoices(jobId:$id)' : invoice ? 'invoiceCatalogChoices(clientId:$id)' : 'quoteCatalogChoices(clientId:$id)';
      graph<{ items: CatalogItem[] }>('query($id:ID!){items:' + source +
        '{id name kind sku description categoryName imageAssetId currency unitPriceMinor taxable ' +
        (costs ? 'unitCostMinor' : '') + '}}', { id: jobId || clientId })
        .then(r => { if (live) setItems(r.items.filter(i => i.currency === currency)); })
        .catch(e => { if (live) setError(message(e)); });
    }
    return () => { live = false; };
  }, [open, jobId, clientId, invoice, currency, costs]);
  const matches = items?.filter(i => (!category || i.categoryName === category) &&
    (i.name + ' ' + (i.sku ?? '')).toLowerCase().includes(search.trim().toLowerCase()));
  return <section>
    <button type="button" disabled={disabled || !(clientId || jobId)} aria-expanded={open} onClick={() => setOpen(!open)}>{t('Choose from pricebook')}</button>
    {open && <div>
      <label>{t('Search by name or SKU')}<input type="search" value={search} onChange={e => setSearch(e.target.value)} /></label>
      <label>{t('Category')}<select value={category} onChange={e => setCategory(e.target.value)}>
        <option value="">{t('All categories')}</option>
        {[...new Set(items?.map(i => i.categoryName).filter(Boolean))].map(c => <option key={c} value={c!}>{c}</option>)}
      </select></label>
      {error && <p role="alert">{error}</p>}
      {matches?.length === 0 && <p>{t('No matching items')}</p>}
      {!!matches && matches.length>75 && <p>{t('Refine the search to see more items.')}</p>}
      <ul>{matches?.slice(0,75).map(item => <li key={item.id}><button type="button" disabled={disabled} onClick={() => onAdd(item)}>
        {item.imageAssetId && clientId && <img alt="" width="32" src={'/api/pricebook/photos/' + item.imageAssetId + '?client=' + clientId}/>}
        {item.name} {item.sku} · {money(item.unitPriceMinor, currency)}
      </button></li>)}</ul>
    </div>}
  </section>;
}
