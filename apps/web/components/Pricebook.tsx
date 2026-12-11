'use client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { graph, message, titleCase } from '../lib/staff';
import { Alert, Feedback, Icon } from './ui';
import { decodeCsv } from '../../../packages/contracts/src/competitor-csv';
import { downloadCsv, parseCsv } from '../lib/import-csv';
import { QuoteImports } from './QuoteImports';
import { markedUpPrice, priceAssembly } from '../../../packages/domains/src/quote-pricing';
import './FormBuilder.css';
import './Pricebook.css';

type Category = {id:string;name:string;description:string|null;parentId:string|null;position:number;archivedAt:string|null};
type Kind = 'service' | 'material' | 'labor' | 'assembly';
type Item = {
  id: string;
  revision: number;
  imageAssetId: string | null;
  categoryId: string | null;
  taxable: boolean;
  name: string;
  sku: string | null;
  description: string | null;
  kind: Kind;
  currency: string;
  unitCostMinor: string | null;
  unitPriceMinor: string | null;
  markupBps: number | null;
  components: { itemId: string; quantity: string; markupBps: number }[];
};
type Draft = {
  id?: string;
  revision?: number;
  imageAssetId: string | null;
  categoryId: string | null;
  taxable: boolean;
  name: string;
  sku: string;
  description: string;
  kind: Kind;
  currency: string;
  cost: string;
  sell: string;
  markup: string;
  parts: { itemId: string; quantity: string; markup: string }[];
};
const fields =
  'id imageAssetId revision kind sku categoryId taxable name description currency unitPriceMinor unitCostMinor markupBps components {itemId quantity markupBps}';
function digits(currency: string) {
  if (!/^[A-Z]{3}$/.test(currency)) throw Error('Enter a three-letter currency.');
  return (
    new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2
  );
}
function major(value: string | null, currency: string) {
  if (value === null) return '';
  const d = digits(currency),
    m = BigInt(value),
    base = 10n ** BigInt(d);
  return (m / base).toString() + (d ? '.' + (m % base).toString().padStart(d, '0') : '');
}
function minorText(value: string, precision: number) {
  const re = new RegExp('^\\d{1,19}' + (precision ? '(?:\\.\\d{1,' + precision + '})?' : '') + '$');
  if (!re.test(value))
    throw Error('Enter a positive amount or zero using up to ' + precision + ' decimal places.');
  const [a, b = ''] = value.split('.');
  return (BigInt(a) * 10n ** BigInt(precision) + BigInt(b.padEnd(precision, '0') || '0')).toString();
}
function percent(value: string) {
  const n = Number(minorText(value, 2));
  if (!Number.isSafeInteger(n) || n > 10000000) throw Error('The markup is outside the supported range.');
  return n;
}
const pct = (n: number | null) => (n === null ? '' : major(String(n), 'USD'));
const blank = (currency: string): Draft => ({
  imageAssetId: null,
  categoryId: null,
  taxable: true,
  name: '',
  sku: '',
  description: '',
  kind: 'service',
  currency,
  cost: '0',
  sell: '',
  markup: '',
  parts: [],
});
function edit(i: Item): Draft {
  return {
    id: i.id,
    revision: i.revision,
    imageAssetId: i.imageAssetId,
    categoryId: i.categoryId,
    taxable: i.taxable,
    name: i.name,
    sku: i.sku ?? '',
    description: i.description ?? '',
    kind: i.kind,
    currency: i.currency,
    cost: major(i.unitCostMinor, i.currency),
    sell: i.markupBps === null ? major(i.unitPriceMinor, i.currency) : '',
    markup: pct(i.markupBps),
    parts: i.components.map((c) => ({ itemId: c.itemId, quantity: c.quantity, markup: pct(c.markupBps) })),
  };
}
function input(d: Draft) {
  const base = {
    id: d.id,
    expectedRevision: d.revision,
    kind: d.kind,
    imageAssetId: d.imageAssetId,
    categoryId: d.categoryId,
    taxable: d.taxable,
    name: d.name,
    sku: d.sku || null,
    description: d.description || null,
    currency: d.currency,
    markupBps: d.markup ? percent(d.markup) : null,
  };
  return d.kind === 'assembly'
    ? {
        ...base,
        components: d.parts.map((p) => ({
          itemId: p.itemId,
          quantity: p.quantity,
          markupBps: p.markup ? percent(p.markup) : null
        }))
      }
    : {
        ...base,
        unitCostMinor: minorText(d.cost || '0', digits(d.currency)),
        unitPriceMinor: d.markup ? undefined : minorText(d.sell || d.cost || '0', digits(d.currency))
      };
}
function preview(d: Draft, items: Item[]) {
  try {
    if (d.kind !== 'assembly') {
      if (!d.markup) return null;
      return (
        major(markedUpPrice(minorText(d.cost || '0', digits(d.currency)), percent(d.markup)), d.currency) +
        ' ' +
        d.currency
      );
    }
    const parts = d.parts.map((p) => {
      const part = items.find((i) => i.id === p.itemId);
      if (!part || part.unitCostMinor === null || (part.kind !== 'material' && part.kind !== 'labor'))
        throw Error();
      return {
        kind: part.kind,
        name: part.name,
        quantity: p.quantity,
        unitCostMinor: part.unitCostMinor,
        markupBps: percent(p.markup || d.markup || '0')
      };
    });
    const result = priceAssembly(parts);
    return (
      major(result.unitPriceMinor, d.currency) +
      ' ' +
      d.currency +
      ' · Cost ' +
      major(result.unitCostMinor, d.currency) +
      ' ' +
      d.currency
    );
  } catch {
    return null;
  }
}
type Access = {
  currency: string;
  catalog: boolean;
  services: boolean;
  assemblies: boolean;
  imports: boolean;
};
function CategoryEditor({ categories, saved }: { categories: Category[]; saved: () => Promise<void> }) {
  const [id, setId] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const retry = useRef<{ hash: string; id: string } | null>(null);
  const current = categories.find((c) => c.id === id);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const archive = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'archive';
    const action = archive ? 'archiveCatalogCategory' : 'saveCatalogCategory';
    const type = archive ? 'ArchiveCatalogCategoryInput' : 'SaveCatalogCategoryInput';
    const input = archive
      ? { id }
      : {
          id: id || undefined,
          name: data.get('name'),
          description: data.get('description'),
          parentId: data.get('parentId') || null,
          position: Number(data.get('position')),
        };
    setError('');
    setBusy(true);
    try {
      const hash = JSON.stringify([action, input]);
      if (retry.current?.hash !== hash) retry.current = { hash, id: crypto.randomUUID() };
      await graph('mutation($input:' + type + '!){' + action + '(input:$input){id}}', {
        input: { ...input, commandId: retry.current.id },
      });
      retry.current = null;
      setId('');
      form.reset();
      await saved();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="builder-panel">
      <summary>Manage categories</summary>
      <label>
        Catalog category
        <select
          value={id}
          onChange={(e) => {
            setId(e.target.value);
            setError('');
          }}
        >
          <option value="">New category</option>
          {categories
            .filter((c) => !c.archivedAt)
            .map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
        </select>
      </label>
      <form key={id} onSubmit={submit}>
        <fieldset disabled={busy}>
          <label>
            Name
            <input name="name" required maxLength={500} defaultValue={current?.name} />
          </label>
          <label>
            Parent category
            <select name="parentId" defaultValue={current?.parentId || ''}>
              <option value="">Top level</option>
              {categories
                .filter((c) => !c.archivedAt && c.id !== id)
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
            </select>
          </label>
          <label>
            Description
            <textarea name="description" defaultValue={current?.description ?? ''} />
          </label>
          <label>
            Position
            <input name="position" type="number" min={0} required defaultValue={current?.position ?? 0} />
          </label>
          <button className="primary">Save category</button>{' '}
          {id && (
            <button className="secondary" value="archive" formNoValidate>
              Archive category
            </button>
          )}
          <Alert>{error}</Alert>
        </fieldset>
      </form>
    </details>
  );
}
const catalogColumns = ['name', 'sku', 'kind', 'currency', 'unitPrice', 'unitCost', 'taxable', 'description'];
function CatalogImport({ currency, reload }: { currency: string; reload: () => Promise<void> }) {
  const [table, setTable] = useState<string[][]>([]),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const intent = useRef(''),
    version = useRef(0);
  const [header = [], ...data] = table;
  const [csv, setCsv] = useState(''),
    [report, setReport] = useState('');
  return (
    <details className="builder-panel">
      <summary>Import pricebook CSV</summary>
      <p>
        Jobber CSV, Housecall Pro CSV and Excel / Spreadsheet CSV are detected automatically. Matching SKUs
        update existing items. Items without a SKU match by name.
      </p>
      <button
        type="button"
        onClick={() =>
          downloadCsv('pricebook-template.csv', [
            catalogColumns,
            ['Inspection', 'INS', 'service', currency, '75', '0', 'true', '']
          ])
        }
      >
        Download template CSV
      </button>
      <label>
        Pricebook CSV
        <input
          type="file"
          accept=".csv,text/csv"
          disabled={busy}
          onChange={async (e) => {
            const file = e.target.files?.[0],
              current = ++version.current;
            setTable([]);
            setCsv('');
            setReport('');
            setError('');
            setNotice('');
            if (!file) return;
            try {
              if (file.size > 3000000) throw Error('Choose a CSV smaller than 3 MB.');
              const source = decodeCsv(new Uint8Array(await file.arrayBuffer()));
              const parsed = parseCsv(source);
              if (parsed.length > 5001) throw Error('Import up to 5,000 catalog items.');
              if (current === version.current) {
                intent.current = crypto.randomUUID();
                setTable(parsed);
                setCsv(source);
              }
            } catch (ex) {
              if (current === version.current) setError(message(ex));
            }
          }}
        />
      </label>
      {header.length > 0 && (
        <table>
          <thead>
            <tr>
              {header.map((h) => (
                <th key={h}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.slice(0, 10).map((row, i) => (
              <tr key={i}>
                {row.map((v, n) => (
                  <td key={n}>{v}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <Alert>{error}</Alert>
      <Feedback>{notice}</Feedback>
      <button
        disabled={busy || !csv}
        onClick={async () => {
          setBusy(true);
          setError('');
          try {
            const { importCatalogCsv: result } = await graph<{
              importCatalogCsv: {
                createdCount: number;
                updatedCount: number;
                skippedCount: number;
                errorReportCsv: string | null;
              };
            }>(
              'mutation($i:CatalogImportInput!){importCatalogCsv(input:$i){createdCount updatedCount skippedCount errorReportCsv}}',
              { i: { commandId: intent.current, csv } }
            );
            setTable([]);
            setCsv('');
            setReport(result.errorReportCsv || '');
            setNotice(
              result.createdCount +
                ' created, ' +
                result.updatedCount +
                ' updated, ' +
                result.skippedCount +
                ' skipped.'
            );
            await reload();
          } catch (ex) {
            setError(message(ex));
          } finally {
            setBusy(false);
          }
        }}
      >
        Import {data.length} items
      </button>
      {report && (
        <a download="pricebook-errors.csv" href={'data:text/csv;charset=utf-8,' + encodeURIComponent(report)}>
          Download error report
        </a>
      )}
    </details>
  );
}

export function Pricebook() {
  const [access, setAccess] = useState<Access | null>(null);
  const [tab, setTab] = useState<'catalog' | 'imports'>('catalog'),
    [items, setItems] = useState<Item[]>([]),
    [categories, setCategories] = useState<Category[]>([]),
    [draft, setDraft] = useState<Draft | null>(null),
    [category, setCategory] = useState(''),
    [term, setTerm] = useState('');
  const [busy, setBusy] = useState(true),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [currency, setCurrency] = useState('USD');
  const cmd = useRef<{ hash: string; id: string } | null>(null);
  const load = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      const { pricebookCapabilities: caps } = await graph<{ pricebookCapabilities: Access }>(
        '{pricebookCapabilities{currency catalog services assemblies imports}}'
      );
      setAccess(caps);
      setCurrency(caps.currency);
      if (caps.catalog) {
        const v = await graph<{ pricebookCatalog: Item[];listCatalogCategories:Category[] }>('{pricebookCatalog{' + fields + '} listCatalogCategories(includeArchived:true){id name description parentId position archivedAt}}');
        setCategories(v.listCatalogCategories);
        setItems(v.pricebookCatalog);
      } else if (caps.imports) setTab('imports');
      else setError('Your account does not have access to the Pricebook.');
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  function update(fields: Partial<Draft>) {
    setDraft((d) => (d ? { ...d, ...fields } : d));
    setError('');
    setNotice('');
  }
  async function save(e: FormEvent) {
    e.preventDefault();
    if (!draft) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const data = input(draft),
        hash = JSON.stringify(data);
      if (cmd.current?.hash !== hash) cmd.current = { hash, id: crypto.randomUUID() };
      const saved = await graph<{ savePricebookItem: Item }>(
        'mutation($input:SavePricebookItemInput!){savePricebookItem(input:$input){' + fields + '}}',
        { input: { ...data, commandId: cmd.current.id } }
      );
      setDraft(null);
      cmd.current = null;
      await load();
      setNotice(saved.savePricebookItem.name + ' saved.');
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }
  function selectTab(next: 'catalog' | 'imports') {
    if (next === tab || (draft && !window.confirm('Discard this unsaved item?'))) return;
    setDraft(null);
    setTab(next);
    setError('');
    setNotice('');
  }
  return (
    <section className="builder pricebook">
      <div className="builder-heading">
        <div>
          <h1>Pricebook</h1>
        </div>
        <Link href="/quotes" className="text-button">
          Quotes <Icon name="arrow" />
        </Link>
      </div>
      <nav aria-label="Pricebook views" className="builder-tabs">
        <button
          aria-current={tab === 'catalog' ? 'page' : undefined}
          disabled={!access?.catalog}
          onClick={() => selectTab('catalog')}
        >
          Products &amp; services
        </button>
        <button
          aria-current={tab === 'imports' ? 'page' : undefined}
          disabled={!access?.imports}
          onClick={() => selectTab('imports')}
        >
          Quote imports
        </button>
      </nav>
      {tab === 'imports' ? (
        <QuoteImports />
      ) : (
        <>
          <Alert>{error}</Alert>
          <Feedback>{notice}</Feedback>
          {!draft && (access?.services || access?.assemblies) && <CatalogImport currency={currency} reload={load}/>}
          {draft ? (
            <form className="builder-panel" onSubmit={save}>
              <fieldset disabled={busy}>
                <div className="builder-section-title">
                  <h2>{draft.id ? 'Edit item' : 'New item'}</h2>
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => {
                      setDraft(null);
                      setError('');
                    }}
                  >
                    Cancel
                  </button>
                </div>
                <div className="builder-columns">
                  <label>
                    Item name
                    <input
                      required
                      autoFocus
                      maxLength={500}
                      value={draft.name}
                      onChange={(e) => update({ name: e.target.value })}
                    />
                  </label>
                  <label>
                    Type
                    <select
                      aria-label="Type"
                      disabled={!!draft.id}
                      value={draft.kind}
                      onChange={(e) => update({ kind: e.target.value as Kind })}
                    >
                      {(['service', 'material', 'labor', 'assembly'] as const)
                        .filter((k) => (k === 'service' ? access?.services : access?.assemblies))
                        .map((k) => (
                          <option key={k} value={k}>
                            {titleCase(k)}
                          </option>
                        ))}
                    </select>
                  </label>
                  <label>
                    SKU
                    <input
                      maxLength={150}
                      value={draft.sku}
                      onChange={(e) => update({ sku: e.target.value })}
                    />
                  </label>
                  <label>
                    Currency
                    <input
                      required
                      disabled={!!draft.id}
                      maxLength={3}
                      minLength={3}
                      pattern="[A-Z]{3}"
                      value={draft.currency}
                      onChange={(e) => update({ currency: e.target.value.toUpperCase() })}
                    />
                  </label>
                </div>
                <div className="builder-columns">
                  <label>
                    Category
                    <select
                      value={draft.categoryId ?? ''}
                      onChange={(e) => update({ categoryId: e.target.value || null })}
                    >
                      <option value="">Uncategorized</option>
                      {categories
                        .filter((c) => !c.archivedAt || c.id === draft.categoryId)
                        .map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                            {c.archivedAt ? ' (archived)' : ''}
                          </option>
                        ))}
                    </select>
                  </label>
                  <label className="builder-check">
                    <input
                      type="checkbox"
                      checked={draft.taxable}
                      onChange={(e) => update({ taxable: e.target.checked })}
                    />
                    Taxable
                  </label>
                </div>
                <label>
                  Description
                  <textarea
                    value={draft.description}
                    onChange={(e) => update({ description: e.target.value })}
                  />
                </label>
                <div className="builder-columns">
                  {draft.kind !== 'assembly' && (
                    <label>
                      Unit cost ({draft.currency})
                      <input
                        required
                        inputMode="decimal"
                        value={draft.cost}
                        onChange={(e) => update({ cost: e.target.value })}
                      />
                    </label>
                  )}
                  <label>
                    {draft.kind === 'assembly' ? 'Default markup (%)' : 'Markup (%)'}
                    <input
                      inputMode="decimal"
                      value={draft.markup}
                      onChange={(e) => update({ markup: e.target.value })}
                    />
                  </label>
                  {draft.kind !== 'assembly' && !draft.markup && (
                    <label>
                      Selling price ({draft.currency})
                      <input
                        inputMode="decimal"
                        placeholder={draft.cost}
                        value={draft.sell}
                        onChange={(e) => update({ sell: e.target.value })}
                      />
                    </label>
                  )}
                </div>
                {draft.kind === 'assembly' && (
                  <>
                    <h3>Materials and labor</h3>
                    {draft.parts.map((p, index) => {
                      const change = (v: Partial<typeof p>) =>
                        update({ parts: draft.parts.map((x, j) => (j === index ? { ...x, ...v } : x)) });
                      const componentName = items.find((item) => item.id === p.itemId)?.name;
                      const rowName = componentName
                        ? `Component ${index + 1}: ${componentName}`
                        : `Component ${index + 1}`;
                      return (
                        <div className="pricebook-part" key={index} role="group" aria-label={rowName}>
                          <label>
                            Component
                            <select
                              required
                              aria-label="Component"
                              value={p.itemId}
                              onChange={(e) => change({ itemId: e.target.value })}
                            >
                              <option value="">Choose item</option>
                              {items
                                .filter(
                                  (x) =>
                                    x.currency === draft.currency &&
                                    (x.kind === 'labor' || x.kind === 'material'),
                                )
                                .map((x) => (
                                  <option key={x.id} value={x.id}>
                                    {x.name}
                                  </option>
                                ))}
                            </select>
                          </label>
                          <label>
                            Quantity
                            <input
                              required
                              inputMode="decimal"
                              value={p.quantity}
                              onChange={(e) => change({ quantity: e.target.value })}
                            />
                          </label>
                          <label>
                            Markup override (%)
                            <input
                              inputMode="decimal"
                              placeholder={draft.markup || '0'}
                              value={p.markup}
                              onChange={(e) => change({ markup: e.target.value })}
                            />
                          </label>
                          <button
                            className="text-button"
                            type="button"
                            aria-label={
                              componentName
                                ? `Remove ${componentName} (component ${index + 1})`
                                : `Remove component ${index + 1}`
                            }
                            onClick={() => update({ parts: draft.parts.filter((_, j) => j !== index) })}
                          >
                            Remove
                          </button>
                        </div>
                      );
                    })}
                    <button
                      className="secondary"
                      type="button"
                      disabled={draft.parts.length >= 100}
                      onClick={() =>
                        update({ parts: [...draft.parts, { itemId: '', quantity: '1', markup: '' }] })
                      }
                    >
                      Add component
                    </button>
                  </>
                )}
                <label>
                  Item photo
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      setBusy(true);
                      try {
                        const r = await fetch('/api/pricebook/photos/upload', {
                          method: 'POST',
                          body: file,
                          headers: { 'content-type': file.type },
                        });
                        if (!r.ok)
                          throw new Error('Photo upload failed. Choose a JPEG, PNG or WebP under 8 MB.');
                        update({ imageAssetId: (await r.json()).assetId });
                      } catch (err) {
                        setError(message(err));
                      } finally {
                        setBusy(false);
                      }
                    }}
                  />
                </label>
                {draft.imageAssetId && (
                  <>
                    <img width="96" alt="Item photo" src={'/api/pricebook/photos/' + draft.imageAssetId} />
                    <button type="button" onClick={() => update({ imageAssetId: null })}>
                      Remove photo
                    </button>
                  </>
                )}
                {preview(draft, items) && (
                  <p role="status">
                    Selling price <strong>{preview(draft, items)}</strong>
                  </p>
                )}
                <div className="builder-tools">
                  <button
                    className="primary"
                    type="submit"
                    disabled={draft.kind === 'assembly' && !draft.parts.length}
                  >
                    Save item
                  </button>
                </div>
              </fieldset>
            </form>
          ) : (
            <>
              {access?.assemblies && <CategoryEditor categories={categories} saved={load} />}
              <div className="pricebook-filter">
                <label>
                  Category
                  <select value={category} onChange={(e) => setCategory(e.target.value)}>
                    <option value="">All categories</option>
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Search catalog
                  <input
                    type="search"
                    value={term}
                    onChange={(e) => setTerm(e.target.value)}
                    placeholder="Item name or SKU"
                  />
                </label>
                <button
                  disabled={busy || (!access?.services && !access?.assemblies)}
                  className="primary"
                  onClick={() => {
                    setDraft({ ...blank(currency), kind: access?.services ? 'service' : 'material' });
                    setNotice('');
                    setError('');
                  }}
                >
                  <Icon name="plus" />
                  New item
                </button>
              </div>
              {busy ? (
                <p role="status">Loading catalog…</p>
              ) : (
                <div className="list">
                  {items
                    .filter(
                      (i) =>
                        (!category || category === i.categoryId) &&
                        (i.name + ' ' + (i.sku ?? '')).toLowerCase().includes(term.toLowerCase()),
                    )
                    .map((i) => (
                      <button
                        key={i.id}
                        className="builder-list-row pricebook-line"
                        disabled={i.kind === 'service' ? !access?.services : !access?.assemblies}
                        onClick={() => {
                          setDraft(edit(i));
                          setNotice('');
                        }}
                      >
                        <strong>
                          {i.imageAssetId && (
                            <img
                              width="48"
                              height="48"
                              alt=""
                              src={'/api/pricebook/photos/' + i.imageAssetId}
                            />
                          )}{' '}
                          {i.name}
                          <small>{i.sku || titleCase(i.kind)}</small>
                        </strong>
                        <span>
                          {categories.find((c) => c.id === i.categoryId)?.name || titleCase(i.kind)}
                          <small>{i.taxable ? 'Taxable' : 'Tax exempt'}</small>
                        </span>
                        <span>
                          {i.unitPriceMinor !== null
                            ? major(i.unitPriceMinor, i.currency) + ' ' + i.currency
                            : '—'}
                        </span>
                      </button>
                    ))}
                  {!items.length && !error && (
                    <div className="builder-empty">
                      <h2>Your catalog is empty</h2>
                      <p>Add items to reuse their prices in quotes.</p>
                    </div>
                  )}
                  {items.length > 0 &&
                    !items.some((i) =>
                      (i.name + ' ' + (i.sku ?? '')).toLowerCase().includes(term.toLowerCase()),
                    ) && <p className="builder-empty">No matching items.</p>}
                </div>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
