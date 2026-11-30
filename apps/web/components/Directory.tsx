'use client';
import {useWebLocale} from './WebLocale';
import Link from 'next/link';
import ListInsights from './ListInsights';
import { useEffect, useState } from 'react';
import { clientFields, type ClientRow } from '../lib/models';
import { graph, message, titleCase } from '../lib/staff';
import { useWorkspace } from './WorkspaceContext';
import { Alert, Icon, Monogram } from './ui';
const directory = `query Directory($search:String,$archived:Boolean,$limit:Int,$afterId:ID){clientDirectory(search:$search,archived:$archived,limit:$limit,afterId:$afterId){${clientFields}}}`;
export function Directory() {
  const {t}=useWebLocale();
  const { role } = useWorkspace();
  const [term, setTerm] = useState(''),
    [search, setSearch] = useState(''),
    [archived, setArchived] = useState(false),
    [cursor, setCursor] = useState<string | null>(null);
  const [rows, setRows] = useState<ClientRow[]>([]),
    [busy, setBusy] = useState(true),
    [more, setMore] = useState(false),
    [error, setError] = useState(''),
    [attempt, retry] = useState(0);
  useEffect(() => {
    const timer = setTimeout(() => {
      if (search !== term.trim()) {
        setBusy(true);
        setCursor(null);
        setSearch(term.trim());
      }
    }, 180);
    return () => clearTimeout(timer);
  }, [term, search]);
  useEffect(() => {
    let current = true;
    setBusy(true);
    setError('');
    if (!cursor) setRows([]);
    graph<{ clientDirectory: ClientRow[] }>(directory, {
      search: search || null,
      archived,
      limit: 26,
      afterId: cursor,
    })
      .then((result) => {
        if (!current) return;
        const page = result.clientDirectory;
        setMore(page.length > 25);
        setRows((old) => (cursor ? [...old, ...page.slice(0, 25)] : page.slice(0, 25)));
      })
      .catch((e) => {
        if (current) setError(message(e));
      })
      .finally(() => {
        if (current) setBusy(false);
      });
    return () => {
      current = false;
    };
  }, [search, archived, cursor, attempt]);
  function change(next: boolean) {
    if (next !== archived) {
      setCursor(null);
      setArchived(next);
      setBusy(true);
    }
  }
  return (
    <>
      <header className="pagehead">
        <h1>{t('Client directory')}</h1>
        <p className="subtitle">{t('Manage customers, leads and their service properties.')}</p>
        <div className="actions">
          <Link className="primary" href="/clients/new">
            <Icon name="plus" />
            {t('Add client')}
          </Link>
          {['owner', 'admin'].includes(role) && (
            <Link className="secondary" href="/clients/tools">
              {t('Data tools')}
            </Link>
          )}
        </div>
      </header>
      <div className="toolbar">
        <label className="search">
          <Icon name="search" />
          <input
            type="search"
            aria-label={t('Search clients')}
            placeholder={t('Search clients')}
            value={term}
            onChange={(e) => setTerm(e.target.value)}
          />
        </label>
        <div className="seg" aria-label={t('Client visibility')}>
          <button aria-pressed={!archived} onClick={() => change(false)}>
            {t('Current')}
          </button>
          <button aria-pressed={archived} onClick={() => change(true)}>
            {t('Archived')}
          </button>
        </div>
      </div>
      {!busy&&!error&&!archived&&<ListInsights kind="clients" ids={rows.map(row=>row.id)}/>}
      <Alert>{t(error)}</Alert>
      {error && (
        <button className="secondary" onClick={() => retry(attempt + 1)}>
          {t('Retry')}
        </button>
      )}
      <div className="list" aria-busy={busy}>
        <div className="table-head directory-grid">
          <span>{t('Client')}</span>
          <span>{t('Kind')}</span>
          <span>{t('Lifecycle')}</span>
          <span />
        </div>
        {rows.map((row) => (
          <Link key={row.id} className="list-row directory-grid" href={'/clients/' + row.id}>
            <div className="person">
              <Monogram name={row.displayName} />
              <strong>{row.displayName}</strong>
            </div>
            <span className="kind">{t(titleCase(row.kind))}</span>
            <span>
              <span className={'status ' + row.lifecycle}>{t(titleCase(row.lifecycle))}</span>
            </span>
            <span className="open">
              {t('Open')} <Icon name="arrow" />
            </span>
          </Link>
        ))}
        {busy && (
          <div className="empty" role="status">
            {t('Loading clients…')}
          </div>
        )}
        {!busy && !error && !rows.length && (
          <div className="empty">
            <h3>{t(search ? 'No matching clients' : archived ? 'No archived clients' : 'No clients yet')}</h3>
            <p>
              {t(search
                ? 'Try another name or contact detail.'
                : archived
                  ? 'Archived records will appear here.'
                  : 'Add a client to start a record.')}
            </p>
          </div>
        )}
      </div>
      {!busy && !error && more && (
        <button className="secondary more" onClick={() => setCursor(rows[rows.length - 1].id)}>
          {t('Load more clients')}
        </button>
      )}
    </>
  );
}
