'use client';

import { useWebLocale } from '../WebLocale';
import { useEffect, useState } from 'react';
import { graph, message } from '../../lib/staff';
import { Alert } from '../ui';
import { addDays, dayLabel, todayIn } from '../schedule/model';
import type { RecordName } from './model';

interface DayTotal {
  memberId: string;
  day: string;
  seconds: number;
  unapproved: number;
  running: number;
}
interface Week {
  members: RecordName[];
  days: DayTotal[];
}
const hours = (seconds: number) => (seconds / 3600).toLocaleString(undefined, { maximumFractionDigits: 2 });
function monday(zone: string) {
  const today = todayIn(zone);
  return addDays(today, -((new Date(today + 'T12:00:00Z').getUTCDay() + 6) % 7));
}
export function TimeWeek({
  timezone,
  revision,
  onSelect,
  onPayroll
}: {
  timezone: string;
  revision: number;
  onSelect: (member: string, from: string, to: string) => void;
  onPayroll?: () => void;
}) {
  const { t, locale } = useWebLocale();
  const [start, setStart] = useState(() => monday(timezone));
  const [week, setWeek] = useState<Week>(),
    [error, setError] = useState('');
  const days = Array.from({ length: 7 }, (_, i) => addDays(start, i));
  useEffect(() => {
    let live = true;
    setWeek(undefined);
    setError('');
    graph<{ workforceWeek: Week }>('query($start:String!){workforceWeek(start:$start)}', { start })
      .then((r) => {
        if (live) setWeek(r.workforceWeek);
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [start, revision]);
  const counts = new Map<string, Map<string, DayTotal>>();
  for (const row of week?.days ?? []) {
    if (!counts.has(row.memberId)) counts.set(row.memberId, new Map());
    counts.get(row.memberId)!.set(row.day, row);
  }
  const pending = week?.days.reduce((n, d) => n + d.unapproved, 0) ?? 0;
  const total = week?.days.reduce((n, d) => n + d.seconds, 0) ?? 0;
  return (
    <section className="time-week" aria-label={t('Weekly team timesheets')}>
      <header>
        <h2>{t('Team timesheets')}</h2>
        <div className="period-step">
          <button
            type="button"
            aria-label={t('Previous timesheet week')}
            onClick={() => setStart(addDays(start, -7))}
          >
            ‹
          </button>
          <strong>
            {dayLabel(start, { month: 'short', day: 'numeric' }, locale)} –{' '}
            {dayLabel(days[6], { month: 'short', day: 'numeric', year: 'numeric' }, locale)}
          </strong>
          <button type="button" aria-label={t('Next timesheet week')} onClick={() => setStart(addDays(start, 7))}>
            ›
          </button>
        </div>
      </header>
      <Alert>{error}</Alert>
      {!week && !error && <p role="status">{t('Loading weekly hours…')}</p>}
      {week && (
        <>
          <div className="ops-banner">
            <span>
              {pending ? (
                <>
                  <strong>
                    {pending} {t(pending === 1 ? 'time entry needs approval.' : 'time entries need approval.')}
                  </strong>{' '}
                  {t('Open a person’s timesheet to review hours.')}
                </>
              ) : (
                <strong>{t('No time entries are waiting for approval this week.')}</strong>
              )}
            </span>
            {onPayroll && (
              <button type="button" onClick={onPayroll}>
                {t('Review payroll')}
              </button>
            )}
          </div>
          <div className="week-layout">
            <div className="wf-scroll week-table">
              <table>
                <thead>
                  <tr>
                    <th>{t('Person')}</th>
                    {days.map((d) => (
                      <th key={d}>{dayLabel(d, { weekday: 'short' }, locale)}</th>
                    ))}
                    <th>{t('Total')}</th>
                    <th>{t('Status')}</th>
                  </tr>
                </thead>
                <tbody>
                  {week.members.map((m, index) => {
                    const entries = counts.get(m.id);
                    const rows = Array.from(entries?.values() ?? []);
                    const review = rows.some((r) => r.unapproved),
                      running = rows.some((r) => r.running);
                    return (
                      <tr key={m.id}>
                        <th>
                          <button type="button" onClick={() => onSelect(m.id, start, days[6])}>
                            <span aria-hidden={true} className={'ops-avatar tone-' + (index % 4)}>
                              {m.name
                                .split(/\s+/)
                                .slice(0, 2)
                                .map((n) => n[0])
                                .join('')}
                            </span>
                            {m.name}
                          </button>
                        </th>
                        {days.map((d) => (
                          <td key={d}>{entries?.has(d) ? hours(entries.get(d)!.seconds) : '—'}</td>
                        ))}
                        <td>
                          <b>{hours(rows.reduce((s, r) => s + r.seconds, 0))} h</b>
                        </td>
                        <td>
                          <span
                            className="ops-pill"
                            data-tone={review || running ? 'attention' : rows.length ? 'done' : 'neutral'}
                          >
                            {t(running
                              ? 'On the clock'
                              : review
                                ? 'Needs review'
                                : rows.length
                                  ? 'Reviewed'
                                  : 'No entries')}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <aside className="wf-card week-summary">
              <h2>{t('Week totals')}</h2>
              <dl>
                <dt>{t('Team members')}</dt>
                <dd>{week.members.length}</dd>
                <dt>{t('Awaiting approval')}</dt>
                <dd>{pending}</dd>
                <dt>{t('Logged payable hours')}</dt>
                <dd>{hours(total)} h</dd>
              </dl>
            </aside>
          </div>
        </>
      )}
    </section>
  );
}
