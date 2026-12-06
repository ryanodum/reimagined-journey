'use client';

import { useWebLocale } from '../WebLocale';
import { useState, type CSSProperties, type DragEvent } from 'react';
import { dragFormat, readDrop, startDrag, type Drop } from './CalendarGrid';
import { dayLabel, minutesOf, timeText, type Item, type Resource } from './model';

interface Props {
  day: string;
  zone: string;
  items: Item[];
  members: Resource[];
  colors: Record<string, string>;
  open: (item: Item) => void;
  drop: (action: Drop) => void;
}
function positionItems(items: Item[], zone: string) {
  const ends: number[] = [];
  return items
    .filter((i) => i.startsAt)
    .map((item) => {
      const from = minutesOf(item.startsAt!, zone);
      const to = Math.min(1440, from + Math.max(1, item.durationMinutes));
      let row = ends.findIndex((end) => end <= from);
      if (row === -1) row = ends.length;
      ends[row] = to;
      return { item, from, to, row };
    });
}
function initials(name: string) {
  return name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((n) => n[0])
    .join('');
}
function hourLabel(hour: number, locale: string) {
  return new Intl.DateTimeFormat(locale, {timeZone: 'UTC', hour: 'numeric'}).format(new Date(Date.UTC(2000, 0, 1, hour)));
}
export function TeamBoard({ day, zone, members, items, colors, open, drop }: Props) {
  const { t, locale } = useWebLocale();
  const [expanded, setExpanded] = useState<string | null>(null);
  const scheduled = items
    .filter((i) => i.day === day)
    .sort((a, b) => (a.startsAt || 'z').localeCompare(b.startsAt || 'z') || a.title.localeCompare(b.title));
  const staff = members.map((m) => ({ ...m, work: scheduled.filter((i) => i.memberIds.includes(m.id)) }));
  const unknown = scheduled.filter((i) => !i.memberIds.some((id) => members.some((m) => m.id === id)));
  if (unknown.length) staff.push({ id: '', name: t('Other visible work'), work: unknown });
  const timed = positionItems(scheduled, zone);
  const start = Math.floor(Math.min(7 * 60, ...timed.map((i) => i.from)) / 60);
  const end = Math.min(24, Math.ceil(Math.max(17 * 60, ...timed.map((i) => i.to)) / 60));
  const span = (end - start) * 60;
  function place(e: DragEvent, memberId: string, anytime: boolean) {
    const dragged = readDrop(e);
    if (!dragged) return;
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    const minute = Math.min(
      1439,
      Math.max(0, Math.round((start * 60 + ((e.clientX - rect.left) / rect.width) * span) / 15) * 15)
    );
    drop({ ...dragged, day, minutes: anytime ? null : minute, ...(memberId ? { memberId } : {}) });
  }
  return (
    <section className="team-board" aria-label={t('Team schedule')}>
      <div className="team-grid" role="region" aria-label={t('Daily team timeline')}>
        <div className="team-lane team-axis">
          <strong>{t('Team')}</strong>
          <div style={{ gridTemplateColumns: 'repeat(' + (end - start) + ', minmax(0, 1fr))' }}>
            {Array.from({ length: end - start }, (_, n) => (
              <span key={n}>{hourLabel(start + n, locale)}</span>
            ))}
          </div>
        </div>
        {staff.map((m, index) => {
          const positioned = positionItems(m.work, zone);
          const anytime = m.work.filter((i) => !i.startsAt);
          const depth = Math.max(1, ...positioned.map((i) => i.row + 1));
          return (
            <div className="team-lane" key={m.id}>
              <div className="team-person">
                <span className={'ops-avatar tone-' + (index % 4)}>{initials(m.name)}</span>
                <span>
                  <strong>{m.name}</strong>
                  <small>{m.work.length} {t('scheduled')}</small>
                </span>
              </div>
              <div>
                <div
                  className="team-hours"
                  style={{
                    height: Math.max(48, depth * 42 + 6),
                    backgroundSize: 100 / (end - start) + '% 100%'
                  }}
                  onDragOver={(e) => {
                    if (e.dataTransfer.types.includes(dragFormat)) e.preventDefault();
                  }}
                  onDrop={(e) => place(e, m.id, false)}
                >
                  {positioned.map(({ item, from, to, row }) => (
                    <button
                      key={item.id}
                      className={'team-visit ' + (item.state === 'completed' ? 'is-done' : '')}
                      aria-label={t('Open appointment') + ' ' + item.title}
                      style={
                        {
                          left: ((from - start * 60) / span) * 100 + '%',
                          width: ((to - from) / span) * 100 + '%',
                          top: 4 + row * 42,
                          '--visit-accent': colors['member:' + m.id] || colors[item.kind]
                        } as CSSProperties
                      }
                      draggable={item.canEdit && item.state === 'open'}
                      onDragStart={(e) => startDrag(e, item.id, 'move')}
                      data-open-schedule-item={item.id} onClick={() => open(item)}
                    >
                      <small>
                        {item.state === 'completed' ? '✓ ' : ''}
                        {timeText(item.startsAt!, zone, locale)}
                      </small>
                      <b>{item.title}</b>
                    </button>
                  ))}
                </div>
                {!!anytime.length && (
                  <div
                    className="team-anytime"
                    onDragOver={(e) => {
                      if (e.dataTransfer.types.includes(dragFormat)) e.preventDefault();
                    }}
                    onDrop={(e) => place(e, m.id, true)}
                  >
                    {anytime.map((i) => (
                      <button
                        key={i.id}
                        data-open-schedule-item={i.id} onClick={() => open(i)}
                        draggable={i.canEdit && i.state === 'open'}
                        onDragStart={(e) => startDrag(e, i.id, 'move')}
                      >
                        {t('Anytime')} · {i.title}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          );
        })}
        {!staff.length && (
          <p className="team-empty">{t('No team members or appointments are visible for this day.')}</p>
        )}
      </div>
      <div
        className="team-compact"
        aria-label={t('Team routes') + ' · ' + dayLabel(day, { month: 'short', day: 'numeric' }, locale)}
      >
        {staff.map((m, index) => {
          const active = expanded === m.id || (expanded === null && index === 0);
          const done = m.work.filter((i) => i.state === 'completed').length;
          return (
            <article className={'team-route' + (active ? ' is-expanded' : '')} key={m.id}>
              <button
                className="team-route-head"
                aria-expanded={active}
                onClick={() => setExpanded(active ? '__closed__' : m.id)}
              >
                <span className={'ops-avatar tone-' + (index % 4)}>{initials(m.name)}</span>
                <span>
                  <strong>{m.name}</strong>
                  <small>
                    {done} / {m.work.length} {t('completed')}
                  </small>
                </span>
                <span className="team-disclosure" aria-hidden="true">
                  {active ? '−' : '+'}
                </span>
              </button>
              {active && (
                <div className="team-stops">
                  {m.work.length ? (
                    m.work.map((i) => (
                      <button key={i.id} data-open-schedule-item={i.id} onClick={() => open(i)}>
                        <i data-done={i.state === 'completed'} aria-hidden="true" />
                        <small>{i.startsAt ? timeText(i.startsAt, zone, locale) : t('Anytime')}</small>
                        <span>
                          <strong>{i.title}</strong>
                          {i.address && <small>{i.address}</small>}
                        </span>
                      </button>
                    ))
                  ) : (
                    <p>{t('No appointments scheduled.')}</p>
                  )}
                </div>
              )}
            </article>
          );
        })}
        {!staff.length && <p>{t('No team members or appointments are visible for this day.')}</p>}
      </div>
    </section>
  );
}
