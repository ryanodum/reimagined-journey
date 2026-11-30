'use client';
import {useWebLocale} from '../WebLocale';
import Link from 'next/link';
import {ArrivalSettings} from './ArrivalSettings';
import ListInsights from '../ListInsights';
import { useEffect, useState } from 'react';
import { graph, message, titleCase } from '../../lib/staff';
import { Alert, Icon } from '../ui';
import { queueOptions, summary, type Summary } from './model';
import './jobs.css';
export function JobDirectory() {
  const {t}=useWebLocale();
  const [access, setAccess] = useState({ createJobs: false, imports: false, rounds: false,manageArrivalWindow:false }),
    [search, setSearch] = useState(''),
    [queue, setQueue] = useState('all'),
    [page, setPage] = useState(0),
    [rows, setRows] = useState<Summary[]>([]),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(true);
  useEffect(() => {
    let alive = true;
    setBusy(true);
    setError('');
    graph<{ jobs: Summary[]; jobWorkspaceAccess: typeof access }>(
      'query($search:String!,$queue:String!,$offset:Int!){jobWorkspaceAccess{createJobs imports rounds manageArrivalWindow}jobs(search:$search,queue:$queue,limit:26,offset:$offset){' +
        summary +
        '}}',
      { search, queue, offset: page * 25 },
    )
      .then((r) => {
        if (alive) {
          setRows(r.jobs);
          setAccess(r.jobWorkspaceAccess);
        }
      })
      .catch((e) => {
        if (alive) setError(message(e));
      })
      .finally(() => {
        if (alive) setBusy(false);
      });
    return () => {
      alive = false;
    };
  }, [search, queue, page]);
  return (
    <section className="jobs">
      <header className="pagehead">
        <h1>{t('Jobs')}</h1>
        <div className="actions">
          {access.imports && (
            <Link className="secondary" href="/jobs/import">
              {t('Import jobs')}
            </Link>
          )}
          {access.rounds && (
            <Link className="secondary" href="/jobs/rounds">
              {t('Service rounds')}
            </Link>
          )}
          {access.createJobs && (
            <Link className="primary" href="/jobs/new">
              <Icon name="plus" />
              {t('New job')}
            </Link>
          )}
        </div>
      </header>
      {!busy&&!error&&<ListInsights kind="jobs" ids={rows.slice(0,25).map(j=>j.id)}/>}
      {access.manageArrivalWindow&&<ArrivalSettings/>}
      <div className="job-filters">
        <label>
          {t('Search jobs')}
          <input
            value={search}
            placeholder={t('Job number, title or customer')}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(0);
            }}
          />
        </label>
        <label>
          {t('Queue')}
          <select
            value={queue}
            onChange={(e) => {
              setQueue(e.target.value);
              setPage(0);
            }}
          >
            {queueOptions.map((q) => (
              <option key={q} value={q}>
                {t(q === 'all' ? 'All jobs' : titleCase(q))}
              </option>
            ))}
          </select>
        </label>
      </div>
      <Alert>{t(error)}</Alert>
      {busy ? (
        <p role="status">{t('Loading jobs…')}</p>
      ) : !rows.length ? (
        <p className="job-empty">{t('No jobs match this view.')}</p>
      ) : (
        <div className="job-table">
          {rows.slice(0, 25).map((j) => (
            <Link key={j.id} href={'/jobs/' + j.id} className="job-row">
              <div>
                <strong>
                  #{j.number} · {j.title}
                </strong>
                <small>{j.address}</small>
              </div>
              <div>
                {j.clientName}
                <small>{t(titleCase(j.kind))}</small>
              </div>
              <span className="job-status">{t(titleCase(j.status))}</span>
              <Icon name="arrow" />
            </Link>
          ))}
        </div>
      )}
      <div className="actions">
        <button className="secondary" disabled={!page || busy} onClick={() => setPage(page - 1)}>
          {t('Previous')}
        </button>
        <button className="secondary" disabled={rows.length < 26 || busy} onClick={() => setPage(page + 1)}>
          {t('Next')}
        </button>
      </div>
    </section>
  );
}
