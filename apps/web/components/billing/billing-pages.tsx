'use client';

import { useEffect, useState } from 'react';
import { graph, message } from '../../lib/staff';
import { useWebLocale } from '../WebLocale';
import { Alert } from '../ui';
import type { Home, Invoice } from './model';

export type BillingClient = Home['clients'][number];
export type BillingJob = Home['jobs'][number];
export type BillingCredit = Home['credits'][number];
export type BillingInvoice = Invoice & { clientName: string | null; hasBillingEmail?: boolean; hasEmailOnlyRecipient?: boolean };
export type BillingMeta = Pick<Home, 'today' | 'currency'>;
type ChoiceKind = 'clients' | 'jobs' | 'credits' | 'reminders' | 'visits';
type Purpose = 'create' | 'deposit' | 'statement' | 'progress' | 'ready';
type Filters = { search?: string; clientId?: string; currency?: string; id?: string };
export type ChoiceInput = Filters & { kind: ChoiceKind; purpose?: Purpose };
export type InvoiceFilters = Filters & { status?: string };
export type BillingPage<T> = BillingMeta & { items: T[]; nextCursor: string | null; totalCount?: number };
export type CardTotals = { count: number; amounts: { currency: string; amountMinor: string }[] };
export type InvoiceTotals = { totalCount: number; overdue: CardTotals; open: CardTotals; recent: CardTotals };
const choiceQuery = 'query BillingChoices($input:BillingChoiceInput!){result:financialChoices(input:$input)}';
const invoicesQuery =
  'query BillingInvoices($input:BillingInvoicePageInput!){result:financialInvoicePage(input:$input)}';
export const totalsQuery =
  'query BillingTotals($input:BillingInvoicePageInput!){result:financialInvoiceTotals(input:$input)}';
export const invoiceQuery =
  'query BillingSelection($id:ID!,$delivery:Boolean){result:financialInvoiceDetail(invoiceId:$id,delivery:$delivery)}';

export function useBillingRead<T>(
  query: string,
  variables: Record<string, unknown>,
  revision: number,
  enabled = true
) {
  const serialized = JSON.stringify(variables);
  const key = JSON.stringify([query, serialized, revision]);
  const [state, setState] = useState<{ key: string; data?: T; error?: string }>();
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    graph<{ result: T }>(query, JSON.parse(serialized), controller.signal)
      .then(({ result }) => {
        if (!controller.signal.aborted) setState({ key, data: result });
      })
      .catch((e) => {
        if (!controller.signal.aborted) setState({ key, error: message(e) });
      });
    return () => controller.abort();
  }, [query, serialized, key, enabled]);
  return enabled && state?.key === key ? state : undefined;
}

export function useSearchValue(input: string) {
  const [settled, setSettled] = useState(input);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(input), 160);
    return () => clearTimeout(timer);
  }, [input]);
  return input === '' ? '' : settled;
}

export function useBillingPage<T>(
  source: 'invoices' | 'choices',
  filters: InvoiceFilters | ChoiceInput,
  revision: number,
  enabled = true,
  first = 25
) {
  const scope = JSON.stringify(filters);
  const [position, setPosition] = useState<{ scope: string; cursors: (string | null)[] }>({
    scope,
    cursors: [null],
  });
  // A new search, customer, or status always starts with its first page.
  if (position.scope !== scope) setPosition({ scope, cursors: [null] });
  const cursors = position.scope === scope ? position.cursors : [null];
  const after = cursors[cursors.length - 1];
  const response = useBillingRead<BillingPage<T>>(
    source === 'invoices' ? invoicesQuery : choiceQuery,
    { input: { ...filters, first, after } },
    revision,
    enabled
  );
  // If rows on a later page disappear, return to the immediately preceding page.
  useEffect(() => {
    if (after && response?.data && !response.data.items.length)
      setPosition((current) =>
        current.scope === scope ? { ...current, cursors: current.cursors.slice(0, -1) } : current
      );
  }, [scope, after, response]);
  return {
    ...response,
    loading: enabled && !response,
    pageNumber: cursors.length,
    previous: () => {
      if (cursors.length > 1) setPosition({ scope, cursors: cursors.slice(0, -1) });
    },
    next: () => {
      if (response?.data?.nextCursor) setPosition({ scope, cursors: [...cursors, response.data.nextCursor] });
    },
  };
}

type Pager = {
  pageNumber: number;
  previous: () => void;
  next: () => void;
  data?: { nextCursor: string | null };
  loading: boolean;
};
export function BillingPager({ page, label }: { page: Pager; label: string }) {
  const { t } = useWebLocale();
  if (page.pageNumber === 1 && !page.data?.nextCursor) return null;
  return (
    <nav aria-label={label} className="billing-pages">
      <button type="button" disabled={page.loading || page.pageNumber === 1} onClick={page.previous}>
        {t('Previous')}
      </button>
      <span>
        {t('Page')} {page.pageNumber}
      </span>
      <button type="button" disabled={!page.data?.nextCursor} onClick={page.next}>
        {t('Next')}
      </button>
    </nav>
  );
}

// Keep a chosen record visible while browsing, but independently recheck it when it leaves the page.
function usePicker<T extends { id: string }>(
  source: 'choices' | 'invoices',
  filters: ChoiceInput | InvoiceFilters,
  revision: number,
  auto: boolean,
  enabled: boolean
) {
  const scope = JSON.stringify(filters);
  const [query, setQuery] = useState({ scope, text: '' });
  const search = query.scope === scope ? query.text : '';
  const term = useSearchValue(search);
  const page = useBillingPage<T>(source, { ...filters, search: term }, revision, enabled);
  const [searchableScope, setSearchableScope] = useState('');
  useEffect(() => {
    if (page.data?.nextCursor) setSearchableScope(scope);
  }, [scope, page.data?.nextCursor]);
  const [choice, setChoice] = useState<{
    scope: string;
    id: string;
    row?: T;
    revision: number;
    initialized?: boolean;
    invalidated?: boolean;
  }>({
    scope,
    id: '',
    revision,
  });
  const id = choice.scope === scope ? choice.id : '';
  const local = page.data?.items.find((x) => x.id === id);
  const outside = enabled && !!id && !!page.data && !local;
  const choiceDetail = useBillingRead<BillingPage<T>>(
    choiceQuery,
    { input: { ...filters, id, first: 1 } },
    revision,
    outside && source === 'choices'
  );
  const invoiceDetail = useBillingRead<T | null>(
    invoiceQuery,
    { id, delivery: 'status' in filters && filters.status === 'delivery' },
    revision,
    outside && source === 'invoices'
  );
  const fetched = source === 'choices' ? choiceDetail?.data?.items.find((x) => x.id === id) : invoiceDetail?.data;
  const resolved = choiceDetail?.data !== undefined || invoiceDetail?.data !== undefined;
  const error = page.error ?? choiceDetail?.error ?? invoiceDetail?.error;
  const selected =
    enabled && !error
      ? (local ??
        fetched ??
        (!resolved && choice.scope === scope && choice.revision === revision ? choice.row : undefined))
      : undefined;
  useEffect(() => {
    if (!enabled) return;
    if (id && resolved && !fetched && !local)
      setChoice({ scope, id: '', revision, initialized: true, invalidated: true });
    else if (!id && auto && (choice.scope !== scope || !choice.initialized) && page.data?.items.length)
      setChoice({ scope, id: page.data.items[0].id, row: page.data.items[0], revision, initialized: true });
    else if (id && (local || fetched)) {
      const row = (local ?? fetched)!;
      if (choice.row !== row || choice.revision !== revision)
        setChoice({ scope, id, row, revision, initialized: true });
    }
  }, [
    scope,
    id,
    auto,
    enabled,
    page.data,
    resolved,
    fetched,
    local,
    revision,
    choice.scope,
    choice.initialized,
    choice.row,
    choice.revision,
  ]);
  const items = page.data?.items ?? [];
  return {
    page,
    selected,
    id,
    items: selected && !local ? [selected, ...items] : items,
    search,
    invalidated: choice.scope === scope && !!choice.invalidated,
    searchable: searchableScope === scope,
    setSearch: (text: string) => setQuery({ scope, text }),
    select: (value: string) =>
      setChoice({ scope, id: value, row: items.find((x) => x.id === value), revision, initialized: true }),
    error,
  };
}
export function useBillingChoice<T extends { id: string }>(
  filters: ChoiceInput,
  revision: number,
  auto = true,
  enabled = true
) {
  return usePicker<T>('choices', filters, revision, auto, enabled);
}
export function useInvoiceChoice(filters: InvoiceFilters, revision = 0, auto = false, enabled = true) {
  return usePicker<BillingInvoice>('invoices', filters, revision, auto, enabled);
}

export function BillingPicker<T extends { id: string }>({
  choice,
  label,
  format,
  name,
  required,
  blank,
}: {
  choice: ReturnType<typeof useBillingChoice<T>>;
  label: string;
  format: (item: T) => string;
  name?: string;
  required?: boolean;
  blank?: string;
}) {
  const { t } = useWebLocale();
  return (
    <div className="billing-picker">
      <label>
        {label}
        <select
          name={name}
          aria-label={label}
          value={choice.id}
          onChange={(e) => choice.select(e.target.value)}
          required={required}
        >
          {(!choice.selected || blank) && <option value="">{blank ?? t('Choose')}</option>}
          {choice.items.map((x) => (
            <option key={x.id} value={x.id}>
              {format(x)}
            </option>
          ))}
        </select>
      </label>
      {(choice.searchable || choice.search || choice.page.pageNumber > 1 || choice.page.data?.nextCursor) && (
        <label>
          {t('Search')} · {label}
          <input type="search" value={choice.search} onChange={(e) => choice.setSearch(e.target.value)} />
        </label>
      )}
      <BillingPager page={choice.page} label={label + ' · ' + t('Pages')} />
      <Alert>
        {choice.error ??
          (choice.invalidated ? t('The selected record is no longer available. Choose another.') : undefined)}
      </Alert>
    </div>
  );
}
