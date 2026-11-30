'use client';
import { useWebLocale } from '../WebLocale';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { graph, message, titleCase } from '../../lib/staff';
import { Alert, Feedback } from '../ui';
import { summary, today, type Summary } from './model';
import './jobs.css';
export function ServiceRounds({ selected }: { selected?: string }) {
  const { t } = useWebLocale();
  const [rows, setRows] = useState<Summary[]>([]),
    [offset, setOffset] = useState(0),
    [search, setSearch] = useState(''),
    [ids, setIds] = useState<Set<string>>(new Set(selected ? [selected] : [])),
    [error, setError] = useState(''),
    [feedback, setFeedback] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    graph<{ jobs: Summary[] }>(
      'query($off:Int!,$s:String!){jobs(offset:$off,limit:51,search:$s){' + summary + '}}',
      { off: offset, s: search }
    )
      .then((r) => {
        if (live) setRows(r.jobs);
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [search, offset]);
  return (
    <section className="jobs">
      <Link href="/jobs">{t('← Jobs')}</Link>
      <header className="pagehead">
        <h1>{t('Service rounds')}</h1>
      </header>
      <Alert>{error}</Alert>
      <Feedback>{feedback}</Feedback>
      <form
        className="job-card job-form"
        onSubmit={async (e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          setBusy(true);
          setError('');
          setFeedback('');
          try {
            const r = await graph<{ dispatchServiceRound: { visitIds: string[] } }>(
              'mutation($i:ServiceRoundInput!){dispatchServiceRound(input:$i){visitIds}}',
              {
                i: {
                  requestId: crypto.randomUUID(),
                  name: f.get('name'),
                  jobIds: [...ids],
                  visit: {
                    day: f.get('date'),
                    localTime: f.get('time') || null,
                    durationMinutes: Number(f.get('duration'))
                  }
                }
              }
            );
            setFeedback(
              r.dispatchServiceRound.visitIds.length +
                (r.dispatchServiceRound.visitIds.length === 1
                  ? ' visit dispatched.'
                  : ' visits dispatched.')
            );
            setIds(new Set());
          } catch (ex) {
            setError(message(ex));
          } finally {
            setBusy(false);
          }
        }}
      >
        <label>
          {t('Round name')}
          <input name="name" required placeholder={t('Snow removal')} />
        </label>
        <div className="job-fields">
          <label>
            {t('Service date')}
            <input type="date" name="date" defaultValue={today()} required />
          </label>
          <label>
            {t('Start time')}
            <input type="time" name="time" />
          </label>
          <label>
            {t('Duration (minutes)')}
            <input type="number" name="duration" defaultValue="60" min="1" max="1440" required />
          </label>
        </div>
        <fieldset>
          <legend>
            {t('Contracts (')}
            {ids.size}
            {t(' selected)')}
          </legend>
          <label>
            {t('Search contracts')}
            <input
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setOffset(0);
              }}
            />
          </label>
          {rows
            .slice(0, 50)
            .filter((j) => j.kind !== 'one_off' && !['closed', 'archived'].includes(j.status))
            .map((j) => (
              <label key={j.id} className="inline-choice">
                <input
                  type="checkbox"
                  checked={ids.has(j.id)}
                  onChange={(e) => {
                    const copy = new Set(ids);
                    if (e.target.checked) copy.add(j.id);
                    else copy.delete(j.id);
                    setIds(copy);
                  }}
                />
                #{j.number} {j.title} · {j.clientName} · {t(titleCase(j.kind))}
              </label>
            ))}
          <div className="actions">
            <button
              type="button"
              className="secondary"
              disabled={offset === 0}
              onClick={() => setOffset(offset - 50)}
            >
              {t('Previous')}
            </button>
            <button
              type="button"
              className="secondary"
              disabled={rows.length < 51}
              onClick={() => setOffset(offset + 50)}
            >
              {t('Next')}
            </button>
          </div>
        </fieldset>
        <button className="primary" disabled={busy || !ids.size}>
          {t('Dispatch selected jobs')}
        </button>
      </form>
    </section>
  );
}
