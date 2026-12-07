'use client';
import { useEffect, useRef, useState } from 'react';
import { useWebLocale } from './WebLocale';
import { useStaffRead, useSearchValue } from '../lib/use-staff-read';
import { BillingPager, useBillingPage } from './billing/billing-pages';

type Row = { id: string; name: string };
export function RecordPicker({
  name,
  label,
  kind,
  initial = '',
  required,
  clientId,
  currency,
}: {
  name: string;
  label: string;
  kind: 'job' | 'client';
  initial?: string;
  required?: boolean;
  clientId?: string;
  currency?: string;
}) {
  const { t } = useWebLocale();
  const [search, setSearch] = useState('');
  const term = useSearchValue(search);
  const [page, setPage] = useState(0);
  const [selected, select] = useState<Row>();
  const element = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    const form = element.current?.form;
    const reset = () => {
      select(undefined);
      setSearch('');
      setPage(0);
    };
    form?.addEventListener('reset', reset);
    return () => form?.removeEventListener('reset', reset);
  }, []);
  const filteredJob = kind === 'job' && !!clientId;
  const scoped = useBillingPage<{ id: string; title: string }>(
    'choices',
    { kind: 'jobs', clientId, currency, search: term },
    0,
    filteredJob
  );
  const clients = useStaffRead<{ rows: Row[]; total: number }>(
    'query($s:String!,$o:Int!){result:staffClientDirectory(search:$s,offset:$o)}',
    { s: term, o: page * 25 },
    0,
    kind === 'client'
  );
  const jobs = useStaffRead<{ id: string; number: string; title: string }[]>(
    'query($s:String!,$o:Int!){result:jobs(search:$s,limit:26,offset:$o){id number title}}',
    { s: term, o: page * 25 },
    0,
    kind === 'job' && !filteredJob
  );
  const existing = useStaffRead<{ id: string; title: string }>(
    'query($id:ID!){result:job(id:$id){id title}}',
    { id: initial },
    0,
    !!initial && kind === 'job'
  );
  const rows: Row[] =
    kind === 'client'
      ? (clients?.data?.rows ?? [])
      : filteredJob
        ? (scoped.data?.items ?? []).map((j) => ({ id: j.id, name: j.title }))
        : (jobs?.data ?? []).slice(0, 25).map((j) => ({ id: j.id, name: j.number + ' · ' + j.title }));
  const current = selected ?? (initial ? { id: initial, name: existing?.data?.title ?? label } : undefined);
  const error = clients?.error || jobs?.error || scoped.error || existing?.error;
  return (
    <div>
      <label>
        {t('Search')} · {label}
        <input
          type="search"
          onKeyDown={e => { if (e.key === 'Enter') e.preventDefault(); }}
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(0);
          }}
        />
      </label>
      <label>
        {label}
        <select
          ref={element}
          required={required}
          name={name}
          value={current?.id ?? ''}
          onChange={(e) => select(rows.find((r) => r.id === e.target.value) ?? { id: '', name: '' })}
        >
          <option value="">{t('Choose')}</option>
          {current?.id && !rows.some((r) => r.id === current.id) && (
            <option value={current.id}>{current.name}</option>
          )}
          {rows.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
      </label>
      {filteredJob ? (
        <BillingPager page={scoped} label={label} />
      ) : (
        <>
          {page > 0 && (
            <button type="button" onClick={() => setPage(page - 1)}>
              {t('Previous')}
            </button>
          )}
          {((clients?.data?.total ?? 0) > (page + 1) * 25 || (jobs?.data?.length ?? 0) > 25) && (
            <button type="button" onClick={() => setPage(page + 1)}>
              {t('Next')}
            </button>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
