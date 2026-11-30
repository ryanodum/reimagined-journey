'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { graph, message, titleCase } from '../../lib/staff';
import { Alert, Icon } from '../ui';
import { queueOptions, summary, type Summary } from './model';
import './jobs.css';
export function JobDirectory() {
  const [access, setAccess] = useState({ createJobs: false, imports: false, rounds: false }),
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
      'query($search:String!,$queue:String!,$offset:Int!){jobWorkspaceAccess{createJobs imports rounds}jobs(search:$search,queue:$queue,limit:26,offset:$offset){' +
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
        <h1>Jobs</h1>
        <div className="actions">
          {access.imports && (
            <Link className="secondary" href="/jobs/import">
              Import jobs
            </Link>
          )}
          {access.rounds && (
            <Link className="secondary" href="/jobs/rounds">
              Service rounds
            </Link>
          )}
          {access.createJobs && (
            <Link className="primary" href="/jobs/new">
              <Icon name="plus" />
              New job
            </Link>
          )}
        </div>
      </header>
      <div className="job-filters">
        <label>
          Search jobs
          <input
            value={search}
            placeholder="Job number, title or customer"
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(0);
            }}
          />
        </label>
        <label>
          Queue
          <select
            value={queue}
            onChange={(e) => {
              setQueue(e.target.value);
              setPage(0);
            }}
          >
            {queueOptions.map((q) => (
              <option key={q} value={q}>
                {q === 'all' ? 'All jobs' : titleCase(q)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <Alert>{error}</Alert>
      {busy ? (
        <p role="status">Loading jobs…</p>
      ) : !rows.length ? (
        <p className="job-empty">No jobs match this view.</p>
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
                <small>{titleCase(j.kind)}</small>
              </div>
              <span className="job-status">{titleCase(j.status)}</span>
              <Icon name="arrow" />
            </Link>
          ))}
        </div>
      )}
      <div className="actions">
        <button className="secondary" disabled={!page || busy} onClick={() => setPage(page - 1)}>
          Previous
        </button>
        <button className="secondary" disabled={rows.length < 26 || busy} onClick={() => setPage(page + 1)}>
          Next
        </button>
      </div>
    </section>
  );
}
