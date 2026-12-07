'use client';
import Link from 'next/link';
import { formatMinor } from '../lib/format-minor';
import { useEffect, useState } from 'react';
import { graph, message, titleCase } from '../lib/staff';
import { WarrantyDirectory } from './EquipmentPanel';
import ListInsights from './ListInsights';
import { useWebLocale } from './WebLocale';
import { useOffice } from './workspace/OfficeContext';
import { useWorkspace } from './WorkspaceContext';
import { Alert, Icon, Monogram } from './ui';

type View = 'all' | 'booked' | 'owed' | 'leads' | 'archived';
type Row = {
  id: string;
  name: string;
  kind: string;
  lifecycle: string;
  address: string | null;
  city: string | null;
  day: string | null;
  balances: { currency: string; minor: string }[];
};
type Page = {
  tags: string[];
  rows: Row[];
  total: number;
  allCount: number;
  bookedCount: number;
  owedCount: number;
  leadCount: number;
  canVisit: boolean;
  canBill: boolean;
  currency: string;
};
const query =
  'query Clients($search:String,$view:String,$offset:Int,$tag:String){staffClientDirectory(search:$search,view:$view,offset:$offset,tag:$tag)}';
export function Directory({ memberships = false }: { memberships?: boolean } = {}) {
  const { t, locale } = useWebLocale();
  const { role } = useWorkspace();
  const { card } = useOffice();
  const [tag, setTag] = useState(''),
    [label, setLabel] = useState(''),
    [selected, select] = useState<string[]>([]);
  async function tagSelection(remove: boolean) {
    setBusy(true);
    try {
      await graph('mutation($i:BulkTagClientsInput!){bulkTagClients(input:$i)}', {
        i: {
          requestId: crypto.randomUUID(),
          clientIds: selected,
          add: remove ? [] : [label.trim()],
          remove: remove ? [label.trim()] : [],
        },
      });
      select([]);
      setLabel('');
      retry((n) => n + 1);
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  }
  const [term, setTerm] = useState(''),
    [search, setSearch] = useState('');
  const [view, setView] = useState<View>('all'),
    [offset, setOffset] = useState(0);
  const [page, setPage] = useState<Page & { tag: string; search: string; view: View; offset: number }>(),
    [busy, setBusy] = useState(true);
  const [error, setError] = useState(''),
    [attempt, retry] = useState(0);
  useEffect(() => {
    const timer = setTimeout(() => {
      setSearch(term.trim());
      setOffset(0);
    }, 180);
    return () => clearTimeout(timer);
  }, [term]);
  useEffect(() => {
    let active = true;
    setBusy(true);
    setError('');
    graph<{ staffClientDirectory: Page }>(query, { search, view, offset, tag })
      .then((data) => {
        if (active) setPage({ ...data.staffClientDirectory, tag, search, view, offset });
      })
      .catch((e) => {
        if (active) {
          setError(message(e));
          setPage(undefined);
        }
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [search, view, offset, tag, attempt]);
  const pageMatchesFilters =
    page?.search === term.trim() && page.view === view && page.tag === tag && page.offset === offset;
  const filters: { id: View; label: string; count?: number }[] = [
    { id: 'all', label: 'All' },
    ...(page?.canVisit ? [{ id: 'booked' as const, label: 'Work booked', count: page.bookedCount }] : []),
    ...(page?.canBill ? [{ id: 'owed' as const, label: 'Owes money', count: page.owedCount }] : []),
    { id: 'leads', label: 'New leads', count: page?.leadCount },
    { id: 'archived', label: 'Archived' },
  ];
  return (
    <section className="office-directory">
      <header className="office-heading">
        <h1 aria-label={t('Client directory')}>
          {t(memberships ? 'Memberships by client' : 'Clients')}{' '}
          {page && !busy && <small>{page.total.toLocaleString(locale)}</small>}
        </h1>
        <div className="actions">
          {['owner', 'admin'].includes(role) && (
            <Link className="fw-button fw-button--secondary" href="/clients/tools">
              {t('Data tools')}
            </Link>
          )}
          {card?.actions.includes('clients') && (
            <Link className="fw-button" href="/clients/new">
              <Icon name="plus" />
              {t('Add client')}
            </Link>
          )}
        </div>
      </header>
      <div className="directory-tools">
        <label className="search">
          <Icon name="search" />
          <input
            type="search"
            aria-label={t('Search clients')}
            placeholder={t('Name, street, phone or email')}
            value={term}
            onChange={(e) => setTerm(e.target.value)}
          />
        </label>
        <div className="office-filters" aria-label={t('Client visibility')}>
          {filters.map((f) => (
            <button
              type="button"
              key={f.id}
              aria-pressed={f.id === view}
              onClick={() => {
                setView(f.id);
                setOffset(0);
              }}
            >
              {t(f.label)}
              {view !== 'archived' && f.count !== undefined && <small>{f.count}</small>}
            </button>
          ))}
        </div>
      </div>
      <WarrantyDirectory />
      <label>
        Filter by tag{' '}
        <select
          value={tag}
          onChange={(e) => {
            setTag(e.target.value);
            setOffset(0);
            select([]);
          }}
        >
          <option value="">All tags</option>
          {Array.from(new Set([tag, ...(page?.tags ?? [])]))
            .filter(Boolean)
            .map((t) => (
              <option key={t}>{t}</option>
            ))}
        </select>
      </label>
      {selected.length > 0 && (
        <fieldset disabled={busy}>
          <legend>Bulk add or remove tags · {selected.length} selected</legend>
          <input aria-label="Tag name" value={label} onChange={(e) => setLabel(e.target.value)} />
          <button disabled={!label.trim()} onClick={() => tagSelection(false)}>
            Add tag
          </button>
          <button disabled={!label.trim()} onClick={() => tagSelection(true)}>
            Remove tag
          </button>
        </fieldset>
      )}
      <Alert>{t(error)}</Alert>
      {error && (
        <button className="secondary" onClick={() => retry((n) => n + 1)}>
          {t('Retry')}
        </button>
      )}
      <div className="fw-table-wrap client-table-wrap" aria-busy={busy}>
        <table className="fw-table client-table">
          <thead>
            <tr>
              <th>Select</th>
              <th>{t('Client')}</th>
              <th>{t('Property')}</th>
              {page?.canVisit && <th>{t('Next visit')}</th>}
              {page?.canBill && <th className="numeric">{t('Balance')}</th>}
            </tr>
          </thead>
          <tbody>
            {!busy &&
              page?.rows.map((row) => (
                <tr className="client-row" key={row.id}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={'Select ' + row.name}
                      checked={selected.includes(row.id)}
                      onChange={(e) =>
                        select(
                          e.target.checked ? [...selected, row.id] : selected.filter((id) => id !== row.id),
                        )
                      }
                    />
                  </td>
                  <th scope="row">
                    <Link
                      className="client-record-link"
                      href={'/clients/' + row.id + (memberships ? '#memberships' : '')}
                    >
                      <Monogram name={row.name} />
                      <span>
                        <strong>{row.name}</strong>{' '}
                        {row.lifecycle === 'lead' && <span className="lead-tag">{t('Lead')}</span>}
                        <small>{t(titleCase(row.kind))}</small>
                      </span>
                    </Link>
                  </th>
                  <td>
                    {row.address ?? '—'}
                    {row.city && <small>{row.city}</small>}
                  </td>
                  {page.canVisit && (
                    <td>
                      {row.day ? (
                        <time dateTime={row.day}>
                          {new Date(row.day + 'T12:00:00Z').toLocaleDateString(locale, {
                            month: 'short',
                            day: 'numeric',
                            timeZone: 'UTC',
                          })}
                        </time>
                      ) : (
                        '—'
                      )}
                    </td>
                  )}
                  {page.canBill && (
                    <td className="numeric">
                      {(row.balances.length ? row.balances : [{ currency: page.currency, minor: '0' }]).map(
                        (b) => (
                          <span key={b.currency} className={BigInt(b.minor) > 0n ? 'balance-due' : ''}>
                            {formatMinor(b.minor, b.currency, locale)}
                          </span>
                        ),
                      )}
                    </td>
                  )}
                </tr>
              ))}
          </tbody>
        </table>
        {busy && (
          <p className="empty" role="status">
            {t('Loading clients…')}
          </p>
        )}
        {!busy && !error && !page?.rows.length && (
          <div className="empty">
            <h3>
              {t(
                search || (view !== 'all' && view !== 'archived')
                  ? 'No matching clients'
                  : view === 'archived'
                    ? 'No archived clients'
                    : 'No clients yet',
              )}
            </h3>
            <p>
              {t(
                search
                  ? 'Try another name or contact detail.'
                  : view === 'all'
                    ? 'Add a client to start a record.'
                    : view === 'archived'
                      ? 'Archived records will appear here.'
                      : 'Choose another filter.',
              )}
            </p>
          </div>
        )}
      </div>
      {page && !busy && (
        <footer className="directory-foot">
          <span>
            {page.total ? offset + 1 + '–' + (offset + page.rows.length) + ' / ' + page.total : '0'} ·{' '}
            {t(page.canVisit ? 'Sorted by next visit' : 'Sorted by name')}
          </span>
          <div className="actions">
            <button
              className="secondary"
              disabled={!offset}
              onClick={() => setOffset((n) => Math.max(0, n - 25))}
            >
              {t('Previous')}
            </button>
            <button
              className="secondary"
              disabled={offset + 25 >= page.total}
              onClick={() => setOffset((n) => n + 25)}
            >
              {t('Next')}
            </button>
          </div>
        </footer>
      )}
      {!busy && !error && view !== 'archived' && page && pageMatchesFilters && (
        <ListInsights kind="clients" ids={page.rows.map((r) => r.id)} />
      )}
    </section>
  );
}
