'use client';
import { useEffect, useRef, useState, type ComponentProps, type DragEvent } from 'react';
import { graph, message } from '../../lib/staff';
import { ItemCard } from './CalendarGrid';
import { itemFields, dispatchCommand, type Item } from './model';
import { Alert } from '../ui';
import './dispatch-backlog.css';

type BacklogRow = {
  item: Item;
  clientName: string | null;
  valueMinor: string | null;
  currency: string | null;
  createdAt: string;
};
type Page = { items: BacklogRow[]; totalCount: number; nextCursor: string | null; canSortByValue: boolean };
type Props = {
  grid: ComponentProps<typeof ItemCard>['grid'];
  refreshKey: number;
  memberId: string | null;
  crewId: string | null;
  workKinds?: readonly string[];
  visibleMembers?: readonly string[];
  onItems: (items: Item[]) => void;
};
const query =
  'query($i:DispatchBacklogInput!){backlogPage(input:$i){totalCount nextCursor canSortByValue items{clientName valueMinor currency createdAt item{' +
  itemFields +
  '}}}}';
const dragType = 'application/x-fieldwork-backlog-order';
function money(minor: string, currency: string) {
  const format = new Intl.NumberFormat(undefined, { style: 'currency', currency }),
    places = format.resolvedOptions().maximumFractionDigits ?? 2;
  return format.format(Number(minor) / 10 ** places);
}
export function DispatchBacklog({
  grid,
  refreshKey,
  memberId,
  crewId,
  workKinds,
  visibleMembers,
  onItems
}: Props) {
  const [sort, setSort] = useState('date'),
    [shown, setShown] = useState(true),
    [page, setPage] = useState<Page | null>(null);
  const [error, setError] = useState(''),
    [loading, setLoading] = useState(false),
    [reload, setReload] = useState(0),
    [notice, setNotice] = useState('');
  const request = useRef(0),
    lastKey = useRef<{ body: string; id: string } | null>(null);
  const kindsKey = workKinds?.join(',') ?? '*',
    workersKey = visibleMembers?.join(',') ?? '';
  function input(after: string | null) {
    return {
      sort,
      limit: 12,
      after,
      memberId,
      crewId,
      workKinds: kindsKey === '*' ? null : kindsKey.split(',').filter(Boolean),
      visibleMembers: workersKey.split(',').filter(Boolean)
    };
  }
  useEffect(() => {
    let live = true;
    request.current++;
    setPage(null);
    onItems([]);
    setError('');
    setLoading(true);
    graph<{ backlogPage: Page }>(query, { i: input(null) })
      .then(({ backlogPage: newPage }) => {
        if (live) {
          setPage(newPage);
          onItems(newPage.items.map((r) => r.item));
        }
      })
      .catch((e) => {
        if (live) setError(message(e));
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
      request.current++;
    };
  }, [sort, memberId, crewId, kindsKey, workersKey, refreshKey, reload, onItems]);
  async function more() {
    if (!page?.nextCursor || loading) return;
    const generation = request.current;
    setLoading(true);
    setError('');
    try {
      const { backlogPage: next } = await graph<{ backlogPage: Page }>(query, { i: input(page.nextCursor) });
      if (generation !== request.current) return;
      const items = [...new Map([...page.items, ...next.items].map((row) => [row.item.id, row])).values()];
      setPage({ ...next, items });
      onItems(items.map((r) => r.item));
    } catch (e) {
      if (generation === request.current) setError(message(e));
    } finally {
      if (generation === request.current) setLoading(false);
    }
  }
  async function move(item: Item, anchor: Item, placement: 'before' | 'after') {
    if (loading || !item.canEdit || !anchor.canEdit || item.id === anchor.id) return;
    setError('');
    setNotice('');
    setLoading(true);
    const body = {
        itemId: item.id,
        expectedVersion: item.version,
        anchorId: anchor.id,
        anchorVersion: anchor.version,
        placement
      },
      encoded = JSON.stringify(body);
    if (lastKey.current?.body !== encoded) lastKey.current = { body: encoded, id: crypto.randomUUID() };
    try {
      await dispatchCommand(
        'reorderBacklog',
        'DispatchRankInput',
        { ...body, commandId: lastKey.current.id },
        'id version'
      );
      lastKey.current = null;
      setNotice('Backlog order saved.');
      setReload((v) => v + 1);
    } catch (e) {
      setError(message(e));
      setLoading(false);
    }
  }
  function drop(e: DragEvent, anchor: Item) {
    if (!e.dataTransfer.types.includes(dragType)) return;
    e.preventDefault();
    const id = e.dataTransfer.getData(dragType),
      source = page?.items.find((r) => r.item.id === id);
    if (source) void move(source.item, anchor, 'before');
  }
  return (
    <section aria-label="Dispatch backlog" className="dc-backlog">
      <header>
        <h2>Dispatch backlog</h2>
        <button className="dc-link" aria-expanded={shown} onClick={() => setShown(!shown)}>
          {shown ? 'Hide' : 'Show'}
        </button>
      </header>
      {shown && (
        <>
          <div className="db-controls">
            <label>
              Sort backlog
              <select
                aria-label="Sort backlog"
                value={sort}
                onChange={(e) => {
                  setNotice('');
                  setSort(e.target.value);
                }}
              >
                <option value="date">Date</option>
                <option value="client">Client name</option>
                {page?.canSortByValue || sort === 'value' ? (
                  <option value="value">Highest value</option>
                ) : null}
                <option value="manual">Manual order</option>
              </select>
            </label>
            {page && (
              <span>
                {page.totalCount} {page.totalCount === 1 ? 'item' : 'items'}
              </span>
            )}
          </div>
          <Alert>{error}</Alert>
          {error && (
            <button className="dc-link" onClick={() => setReload((v) => v + 1)}>
              Reload backlog
            </button>
          )}
          {notice && <p role="status">{notice}</p>}
          {loading && !page && <p role="status">Loading backlog…</p>}
          {page && !page.items.length && <p>All visible work has a date and an assignment.</p>}
          <ol aria-label="Backlog work" className="db-rows">
            {page?.items.map(({ item, clientName, valueMinor, currency, createdAt }, i) => (
              <li
                key={item.id}
                onDragOver={(e) => {
                  if (sort === 'manual' && e.dataTransfer.types.includes(dragType)) e.preventDefault();
                }}
                onDrop={(e) => drop(e, item)}
              >
                <ItemCard item={item} grid={grid} />
                <div className="db-meta">
                  {clientName && <span>{clientName}</span>}
                  <time dateTime={item.day ?? createdAt}>{item.day ?? createdAt.slice(0, 10)}</time>
                  {valueMinor !== null && currency && <span>{money(valueMinor, currency)}</span>}
                </div>
                {sort === 'manual' && item.canEdit && (
                  <div className="db-order">
                    <span
                      draggable
                      role="img"
                      aria-label={'Drag to reorder ' + item.title}
                      onDragStart={(e) => {
                        e.dataTransfer.effectAllowed = 'move';
                        e.dataTransfer.setData(dragType, item.id);
                      }}
                    >
                      ⠿
                    </span>
                    <button
                      type="button"
                      disabled={loading || i === 0 || !page.items[i - 1].item.canEdit}
                      aria-label={'Move ' + item.title + ' up'}
                      onClick={() => move(item, page.items[i - 1].item, 'before')}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      disabled={loading || i === page.items.length - 1 || !page.items[i + 1].item.canEdit}
                      aria-label={'Move ' + item.title + ' down'}
                      onClick={() => move(item, page.items[i + 1].item, 'after')}
                    >
                      ↓
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ol>
          {page?.nextCursor && (
            <button className="secondary" type="button" disabled={loading} onClick={more}>
              Load more work
            </button>
          )}
        </>
      )}
    </section>
  );
}
