'use client';
import type { CSSProperties, DragEvent } from 'react';
import {
  clock,
  dayLabel,
  kindNames,
  minutesOf,
  palette,
  timeText,
  type Item,
  type ItemKind,
  type Route
} from './model';

export type Drop = { id: string; mode: 'move' | 'resize'; day: string; minutes: number | null; memberId?: string };
type GridProps = {
  dates: string[];
  items: Item[];
  selected: ReadonlySet<string>;
  colors: Record<string, string>;
  zone: string;
  today: string;
  onOpen: (item: Item) => void;
  onToggle: (id: string) => void;
  onDrop: (action: Drop) => void;
};
export const dragFormat = 'application/x-fieldwork-schedule';
export function startDrag(e: DragEvent, id: string, mode: Drop['mode']) {
  e.stopPropagation();
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData(dragFormat, JSON.stringify({ id, mode }));
}
function dragOver(e: DragEvent) {
  if (e.dataTransfer.types.includes(dragFormat)) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
  }
}
export function readDrop(e: DragEvent) {
  const value = e.dataTransfer.getData(dragFormat);
  if (!value) return null;
  try {
    const a = JSON.parse(value);
    return typeof a.id === 'string' && (a.mode === 'move' || a.mode === 'resize')
      ? (a as Pick<Drop, 'id' | 'mode'>)
      : null;
  } catch {
    return null;
  }
}
export function ItemCard({
  item,
  grid,
  compact = false,
  resize = false
}: {
  item: Item;
  grid: Pick<GridProps, 'colors' | 'zone' | 'selected' | 'onOpen' | 'onToggle'>;
  compact?: boolean;
  resize?: boolean;
}) {
  const assigned = item.memberIds.length > 0;
  return (
    <div
      className={
        'dc-item' +
        (compact ? ' dc-item-small' : '') +
        (grid.selected.has(item.id) ? ' dc-checked' : '') +
        (item.state === 'completed' ? ' dc-done' : '')
      }
      style={
        {
          '--item-color':
            item.memberIds.map((id) => grid.colors['member:' + id]).find(Boolean) ||
            grid.colors[item.kind] ||
            palette[item.kind]
        } as CSSProperties
      }
      data-version={item.version}
      draggable={item.canEdit && item.state === 'open'}
      onDragStart={(e) => startDrag(e, item.id, 'move')}
    >
      <button
        type="button"
        className="dc-card-open"
        data-open-schedule-item={item.id} onClick={() => grid.onOpen(item)}
        aria-label={'Open ' + item.title}
      >
        {!compact && (
          <small>
            {item.startsAt ? timeText(item.startsAt, grid.zone) : kindNames[item.kind]}
            {!assigned ? ' · Unassigned' : ''}
          </small>
        )}
        <strong>{item.title}</strong>
        {!compact && item.address && <span>{item.address}</span>}
      </button>
      {item.canEdit && item.state === 'open' && (
        <input
          className="dc-mark"
          type="checkbox"
          aria-label={'Select ' + item.title}
          checked={grid.selected.has(item.id)}
          onChange={() => grid.onToggle(item.id)}
        />
      )}
      {resize && item.canEdit && item.state === 'open' && (
        <span
          className="dc-resize"
          title="Drag to change duration"
          draggable
          onDragStart={(e) => startDrag(e, item.id, 'resize')}
        />
      )}
    </div>
  );
}
type Span = { item: Item; start: number; end: number; column: number; columns: number };
function timedBlocks(items: Item[], zone: string): Span[] {
  const rows: Span[] = items
    .filter((i) => i.startsAt && i.endsAt)
    .map((item) => {
      const start = minutesOf(item.startsAt!, zone),
        end = minutesOf(item.endsAt!, zone);
      return {
        item,
        start,
        end: end <= start ? Math.min(1440, start + item.durationMinutes) : end,
        column: 0,
        columns: 1
      };
    })
    .sort((a, b) => a.start - b.start || b.end - a.end || a.item.id.localeCompare(b.item.id));
  let group: Span[] = [],
    ends: number[] = [];
  function close() {
    for (const r of group) r.columns = ends.length;
    ends = [];
    group = [];
  }
  for (const row of rows) {
    if (ends.length && Math.max(...ends) <= row.start) close();
    let col = ends.findIndex((end) => end <= row.start);
    if (col === -1) col = ends.length;
    row.column = col;
    ends[col] = row.end;
    group.push(row);
  }
  close();
  return rows;
}
export function Timeline({ grid, routes }: { grid: GridProps; routes: Route[] }) {
  const { dates, items, zone } = grid;
  const lanes = dates.map((day) => {
    const matching = items.filter((i) => i.day === day);
    return { day, timed: timedBlocks(matching, zone), allDay: matching.filter((i) => !i.startsAt) };
  });
  const spans = lanes.flatMap((l) => l.timed);
  const start = Math.floor(Math.min(8, ...spans.map((s) => s.start / 60))),
    end = Math.min(24, Math.ceil(Math.max(18, ...spans.map((s) => s.end / 60))));
  const rows = end - start,
    hours = Array.from({ length: rows }, (_, i) => start + i);
  const columns = { gridTemplateColumns: '56px repeat(' + dates.length + ', minmax(0, 1fr))' };
  const positions = new Map(routes.flatMap((r) => r.stops.map((s) => [s.itemId, s.position] as const)));
  function drop(e: DragEvent, day: string, timed: boolean) {
    const a = readDrop(e);
    if (!a) return;
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    const minute = timed
      ? Math.min(
          1439,
          Math.max(0, Math.round((start * 60 + ((e.clientY - rect.top) / rect.height) * rows * 60) / 15) * 15)
        )
      : null;
    grid.onDrop({ ...a, day, minutes: minute });
  }
  return (
    <div className="dc-grid-scroll">
      <div
        className={'dc-timeline ' + (dates.length === 1 ? 'dc-day' : 'dc-week')}
        role="region"
        aria-label={dates.length === 1 ? 'Day calendar' : 'Week calendar'}
      >
        <div className="dc-headrow" style={columns}>
          <span aria-hidden="true" />
          {lanes.map(({ day }) => (
            <div className={day === grid.today ? 'dc-today' : ''} key={day}>
              <span>{dayLabel(day, { weekday: 'short' })}</span>
              <b>{dayLabel(day, { day: 'numeric' })}</b>
            </div>
          ))}
        </div>
        <div className="dc-anyrow" style={columns}>
          <small>Anytime</small>
          {lanes.map((l) => (
            <div
              key={l.day}
              className="dc-anylane"
              aria-label={'Anytime on ' + l.day}
              onDragOver={dragOver}
              onDrop={(e) => drop(e, l.day, false)}
            >
              {l.allDay
                .sort(
                  (a, b) =>
                    (positions.get(a.id) ?? Infinity) - (positions.get(b.id) ?? Infinity) ||
                    a.title.localeCompare(b.title)
                )
                .map((i) => (
                  <ItemCard key={i.id} item={i} grid={grid} compact />
                ))}
            </div>
          ))}
        </div>
        <div className="dc-timebody" style={{ ...columns, '--hours': rows } as CSSProperties}>
          <div className="dc-clock">
            {hours.map((h) => (
              <span key={h}>
                {h % 12 || 12}
                {h < 12 ? ' am' : ' pm'}
              </span>
            ))}
          </div>
          {lanes.map((l) => (
            <div
              className="dc-timelane"
              data-day={l.day}
              key={l.day}
              aria-label={'Timed work on ' + l.day}
              onDragOver={dragOver}
              onDrop={(e) => drop(e, l.day, true)}
            >
              {l.timed.map((s) => (
                <div
                  className="dc-eventbox"
                  key={s.item.id}
                  style={{
                    top: ((s.start - start * 60) / (rows * 60)) * 100 + '%',
                    height: Math.max(2, ((s.end - s.start) / (rows * 60)) * 100) + '%',
                    left: (s.column / s.columns) * 100 + '%',
                    width: 100 / s.columns + '%'
                  }}
                >
                  <ItemCard item={s.item} grid={grid} compact={s.end - s.start < 45} resize />
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
export function MonthGrid({
  grid,
  activeMonth,
  openDay
}: {
  grid: GridProps;
  activeMonth: string;
  openDay: (day: string) => void;
}) {
  return (
    <div className="dc-grid-scroll">
      <div className="dc-month" aria-label="Month calendar">
        {grid.dates.slice(0, 7).map((d) => (
          <b key={'label' + d}>{dayLabel(d, { weekday: 'short' })}</b>
        ))}
        {grid.dates.map((day) => (
          <div
            key={day}
            className={'dc-month-day' + (day.startsWith(activeMonth) ? '' : ' dc-adjacent')}
            data-day={day}
            onDragOver={dragOver}
            onDrop={(e) => {
              const a = readDrop(e);
              if (!a) return;
              e.preventDefault();
              const item = grid.items.find((i) => i.id === a.id);
              grid.onDrop({
                ...a,
                day,
                minutes: item?.startsAt ? minutesOf(item.startsAt, grid.zone) : null
              });
            }}
          >
            <button
              className={day === grid.today ? 'dc-date dc-date-current' : 'dc-date'}
              aria-label={'Open day ' + day}
              onClick={() => openDay(day)}
            >
              {Number(day.slice(-2))}
            </button>
            {grid.items
              .filter((i) => i.day === day)
              .map((i) => (
                <ItemCard key={i.id} item={i} compact grid={grid} />
              ))}
          </div>
        ))}
      </div>
    </div>
  );
}
