'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { graph, message } from '../lib/staff';
import { Alert } from './ui';
import './pipeline.css';

type Stage = { id: string; label: string; systemKey: string | null; count: number };
type Member = { id: string; name: string };
type Card = {
  id: string;
  title: string;
  clientName: string;
  clientId: string;
  requestId: string | null;
  quoteId: string | null;
  quoteRevision: number | null;
  stageId: string;
  workflowStage: string;
  ownerId: string | null;
  revision: number;
  valueMinor: string | null;
  currency: string | null;
  ageDays: number;
  outcome: string | null;
};
type Board = {
  stages: Stage[];
  members: Member[];
  items: Card[];
  nextOffset: number | null;
  configurationRevision: number;
  canConfigure: boolean;
};
type Task = { id: string; title: string; ownerId: string | null; dueAt: string | null; completed: boolean };
type Brief = Card & {
  tasks: Task[];
  events: { id: string; stage: string; source: string; occurredAt: string }[];
  recipients: Member[];
  canAssign: boolean;
  canMove: boolean;
  canManageTasks: boolean;
};
type Outcomes = {
  won: number;
  lost: number;
  winRateBps: number | null;
  totals: { currency: string; wonMinor: string; lostMinor: string }[];
  losses: { reason: string; count: number }[];
};
type Filter = {
  search?: string;
  ownerId?: string;
  unassigned?: boolean;
  from?: string;
  until?: string;
  sort?: string;
  offset?: number;
};
const fields =
  'id title clientName clientId requestId quoteId quoteRevision stageId workflowStage ownerId revision valueMinor currency ageDays outcome';
const boardQuery =
  'query Board($filter:PipelineFilter){pipelineBoard(filter:$filter){configurationRevision canConfigure stages{id label systemKey count} members{id name} items{' +
  fields +
  '} nextOffset}}';
const briefQuery =
  'query Brief($id:ID!){opportunityBrief(id:$id){' +
  fields +
  ' recipients{id name} tasks{id title ownerId dueAt completed} events{id stage source occurredAt} canAssign canMove canManageTasks}}';
function money(value: string | null, currency: string | null) {
  if (value == null || !currency) return '—';
  const digits =
    new Intl.NumberFormat(undefined, { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits ?? 2;
  const amount = BigInt(value),
    base = 10n ** BigInt(digits);
  const parts = new Intl.NumberFormat(undefined, { style: 'currency', currency }).formatToParts(
    amount / base,
  );
  return parts
    .map((p) => (p.type === 'fraction' ? (amount % base).toString().padStart(digits, '0') : p.value))
    .join('');
}
function formField(data: FormData, key: string) {
  return String(data.get(key) ?? '').trim();
}
const periodEnd = (day: string) =>
  new Date(new Date(day + 'T00:00:00Z').valueOf() + 86400000).toISOString().slice(0, 10);
function Members({ values }: { values: Member[] }) {
  return (
    <>
      {values.map((m) => (
        <option key={m.id} value={m.id}>
          {m.name}
        </option>
      ))}
    </>
  );
}
function parseFilter(data: FormData): Filter {
  const seller = formField(data, 'owner'),
    from = formField(data, 'from'),
    to = formField(data, 'to');
  return {
    search: formField(data, 'q') || undefined,
    ownerId: seller && seller !== 'none' ? seller : undefined,
    unassigned: seller === 'none' || undefined,
    from: from || undefined,
    until: to ? periodEnd(to) : undefined,
    sort: formField(data, 'sort') || 'activity',
  };
}
export function Pipeline({
  initialId,
  view = 'board',
}: {
  initialId?: string;
  view?: 'board' | 'settings' | 'outcomes';
}) {
  const [board, setBoard] = useState<Board | null>(null),
    [filter, setFilter] = useState<Filter>({}),
    [status, setStatus] = useState(''),
    [error, setError] = useState('');
  const [detail, setDetail] = useState<Brief | null>(null),
    [selected, setSelected] = useState(initialId ?? ''),
    [dest, setDest] = useState('');
  const [report, setReport] = useState<Outcomes | null>(null),
    [busy, setBusy] = useState(false),
    [refresh, setRefresh] = useState(0);
  const receipt = useRef<{ signature: string; key: string } | null>(null),
    loadGeneration = useRef(0);
  const [editTask, setEditTask] = useState<Task | null>(null);
  const [stages, setStages] = useState<{ id?: string; label: string }[]>([]);
  const [chosenStage, setChosenStage] = useState('');
  const reload = useCallback(() => setRefresh((x) => x + 1), []);
  useEffect(() => {
    let active = true;
    loadGeneration.current++;
    graph<{ pipelineBoard: Board }>(boardQuery, { filter })
      .then((r) => {
        if (active) {
          setBoard(r.pipelineBoard);
          setStages(r.pipelineBoard.stages.filter((s) => !s.systemKey));
        }
      })
      .catch((e) => {
        if (active) {
          setError(message(e));
          setBoard(null);
        }
      });
    return () => {
      active = false;
    };
  }, [filter, refresh]);
  useEffect(() => {
    let active = true;
    if (!selected) {
      setDetail(null);
      return;
    }
    graph<{ opportunityBrief: Brief }>(briefQuery, { id: selected })
      .then((r) => {
        if (active) {
          setDetail(r.opportunityBrief);
          setChosenStage(r.opportunityBrief.stageId);
          setEditTask(null);
        }
      })
      .catch((e) => {
        if (active) setError(message(e));
      });
    return () => {
      active = false;
    };
  }, [selected, refresh]);
  useEffect(() => {
    let active = true;
    if (view === 'outcomes')
      graph<{ pipelineOutcomes: Outcomes }>(
        'query Outcomes($filter:PipelineFilter){pipelineOutcomes(filter:$filter){won lost winRateBps totals{currency wonMinor lostMinor} losses{reason count}}}',
        { filter },
      )
        .then((r) => {
          if (active) setReport(r.pipelineOutcomes);
        })
        .catch((e) => {
          if (active) setError(message(e));
        });
    return () => {
      active = false;
    };
  }, [view, filter, refresh]);
  async function commit(name: string, type: string, input: object) {
    setBusy(true);
    setError('');
    setStatus('');
    const signature = JSON.stringify([name, input]);
    if (receipt.current?.signature !== signature) receipt.current = { signature, key: crypto.randomUUID() };
    try {
      await graph('mutation Change($input:' + type + '!){' + name + '(input:$input){id revision}}', {
        input: { ...input, commandId: receipt.current.key },
      });
      receipt.current = null;
      setDest('');
      setEditTask(null);
      setStatus('Changes saved.');
      reload();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function more() {
    if (!board || board.nextOffset == null) return;
    const generation = loadGeneration.current;
    setBusy(true);
    try {
      const r = await graph<{ filterOpportunities: { items: Card[]; nextOffset: number | null } }>(
        'query More($f:PipelineFilter!){filterOpportunities(filter:$f){items{' + fields + '} nextOffset}}',
        { f: { ...filter, offset: board.nextOffset } },
      );
      if (generation === loadGeneration.current)
        setBoard((b) =>
          b
            ? {
                ...b,
                items: [...b.items, ...r.filterOpportunities.items],
                nextOffset: r.filterOpportunities.nextOffset,
              }
            : b,
        );
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  function show(id: string, stage = '') {
    if (selected !== id) setDetail(null);
    setError('');
    setStatus('');
    setSelected(id);
    setDest(stage);
    setEditTask(null);
  }
  function saveTask(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!detail) return;
    const data = new FormData(e.currentTarget),
      due = formField(data, 'due');
    void commit('updateOpportunityTask', 'UpdateOpportunityTaskInput', {
      opportunityId: detail.id,
      expectedRevision: detail.revision,
      taskId: editTask?.id ?? null,
      title: formField(data, 'title'),
      ownerId: formField(data, 'owner') || null,
      dueAt: due ? new Date(due + 'T12:00:00Z').toISOString() : null,
      completed: data.has('completed'),
    });
  }
  const targetStage = board?.stages.find((s) => s.id === (dest || chosenStage));
  return (
    <section className="sales-pipeline">
      <header className="pipeline-head">
        <div>
          <h1>
            {view === 'settings'
              ? 'Pipeline stages'
              : view === 'outcomes'
                ? 'Pipeline outcomes'
                : 'Sales pipeline'}
          </h1>
        </div>
        <nav aria-label="Pipeline views">
          <Link href="/pipeline">Board</Link>
          <Link href="/pipeline/outcomes">Outcomes</Link>
          {board?.canConfigure && <Link href="/pipeline/stages">Stages</Link>}
        </nav>
      </header>
      <Alert>{error}</Alert>
      {status && <p role="status">{status}</p>}
      {view !== 'settings' && (
        <form
          className="pipeline-filter"
          onSubmit={(e) => {
            e.preventDefault();
            setFilter(parseFilter(new FormData(e.currentTarget)));
            setError('');
          }}
        >
          <label>
            Search
            <input name="q" type="search" placeholder="Customer or opportunity" />
          </label>
          <label>
            Salesperson
            <select name="owner">
              <option value="">Everyone</option>
              <option value="none">Unassigned</option>
              <Members values={board?.members ?? []} />
            </select>
          </label>
          <label>
            From
            <input type="date" name="from" />
          </label>
          <label>
            Through
            <input type="date" name="to" />
          </label>
          {view === 'board' && (
            <label>
              Sort
              <select name="sort">
                <option value="activity">Latest activity</option>
                <option value="oldest">Oldest activity</option>
                <option value="value">Highest value</option>
              </select>
            </label>
          )}
          <button className="secondary">Apply filters</button>
        </form>
      )}
      {!board && !error && <p role="status">Loading pipeline…</p>}
      {view === 'board' && board && (
        <>
          <div className="stage-board" aria-label="Opportunity stages">
            {board.stages.map((stage) => {
              const cards = board.items.filter((c) => c.stageId === stage.id);
              return (
                <section
                  key={stage.id}
                  className="stage-column"
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    const id = e.dataTransfer.getData('text/plain');
                    if (board.items.some((c) => c.id === id)) show(id, stage.id);
                  }}
                >
                  <h2>
                    {stage.label} <span>{stage.count}</span>
                  </h2>
                  {cards.map((card) => (
                    <button
                      type="button"
                      className="opportunity-card"
                      draggable={!card.outcome}
                      key={card.id}
                      onDragStart={(e) => e.dataTransfer.setData('text/plain', card.id)}
                      onClick={() => show(card.id)}
                    >
                      <strong>{card.title}</strong>
                      <span>{card.clientName}</span>
                      <b>{money(card.valueMinor, card.currency)}</b>
                      <small>
                        {board.members.find((m) => m.id === card.ownerId)?.name ?? 'Unassigned'} ·{' '}
                        {card.ageDays === 0 ? 'Active today' : card.ageDays + ' days since activity'}
                      </small>
                    </button>
                  ))}
                  {!cards.length && (
                    <p className="stage-empty">
                      {stage.count ? 'Load more to view opportunities' : 'No opportunities'}
                    </p>
                  )}
                </section>
              );
            })}
          </div>
          {board.nextOffset != null && (
            <button className="secondary" disabled={busy} onClick={() => void more()}>
              Load more opportunities
            </button>
          )}
        </>
      )}
      {view === 'settings' &&
        board &&
        (board.canConfigure ? (
          <section className="panel form">
            <h2>Fixed stages</h2>
            <p>
              {board.stages
                .filter((s) => s.systemKey)
                .map((s) => s.label)
                .join(' · ')}
            </p>
            <h2>Custom stages</h2>
            {stages.map((s, i) => (
              <div className="stage-edit" key={s.id ?? 'new-' + i}>
                <label>
                  Stage {i + 1}
                  <input
                    value={s.label}
                    maxLength={80}
                    onChange={(e) =>
                      setStages((prev) => prev.map((x, j) => (i === j ? { ...x, label: e.target.value } : x)))
                    }
                  />
                </label>
                {i > 0 && (
                  <button
                    type="button"
                    className="secondary"
                    onClick={() =>
                      setStages((list) => {
                        const copy = [...list];
                        [copy[i], copy[i - 1]] = [copy[i - 1], copy[i]];
                        return copy;
                      })
                    }
                  >
                    Move up
                  </button>
                )}
                {!s.id && (
                  <button type="button" onClick={() => setStages((list) => list.filter((_, j) => i !== j))}>
                    Remove
                  </button>
                )}
              </div>
            ))}
            <div className="actions">
              <button
                className="secondary"
                disabled={stages.length >= 25 || busy}
                onClick={() => setStages([...stages, { label: '' }])}
              >
                Add stage
              </button>
              <button
                className="primary"
                disabled={busy}
                onClick={() =>
                  void commit('configurePipelineStages', 'ConfigurePipelineStagesInput', {
                    expectedRevision: board.configurationRevision,
                    stages: stages.map(({ id, label }) => ({ id, label })),
                  })
                }
              >
                Save stage order
              </button>
            </div>
          </section>
        ) : (
          <p>Your role cannot change pipeline stages.</p>
        ))}
      {view === 'outcomes' && report && (
        <section className="panel form">
          <div className="outcome-counts">
            <p>
              <strong>{report.won}</strong> Won
            </p>
            <p>
              <strong>{report.lost}</strong> Lost
            </p>
            <p>
              <strong>{report.winRateBps == null ? '—' : report.winRateBps / 100 + '%'}</strong> Win rate
            </p>
          </div>
          {report.totals.length > 0 && (
            <table>
              <thead>
                <tr>
                  <th>Currency</th>
                  <th>Won value</th>
                  <th>Lost value</th>
                </tr>
              </thead>
              <tbody>
                {report.totals.map((t) => (
                  <tr key={t.currency}>
                    <td>{t.currency}</td>
                    <td>{money(t.wonMinor, t.currency)}</td>
                    <td>{money(t.lostMinor, t.currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <h2>Loss reasons</h2>
          {report.losses.length ? (
            <ul>
              {report.losses.map((l) => (
                <li key={l.reason}>
                  {l.reason} · {l.count}
                </li>
              ))}
            </ul>
          ) : (
            <p>No recorded losses in these filters.</p>
          )}
        </section>
      )}
      {selected && detail && board && (
        <section className="panel form opportunity-brief" aria-label="Opportunity brief">
          <div className="pipeline-head">
            <div>
              <h2>{detail.title}</h2>
              <Link href={'/clients/' + detail.clientId}>{detail.clientName}</Link>
            </div>
            <button
              className="secondary"
              onClick={() => {
                setSelected('');
                setDest('');
                setDetail(null);
              }}
            >
              Close brief
            </button>
          </div>
          {detail.requestId && <Link href={'/requests/' + detail.requestId}>View request</Link>}
          {detail.quoteId && <Link href={'/quotes/' + detail.quoteId}>View quote</Link>}
          {detail.canAssign && (
            <form
              className="pipeline-inline"
              onSubmit={(e) => {
                e.preventDefault();
                void commit('assignOpportunityOwner', 'AssignOpportunityOwnerInput', {
                  opportunityId: detail.id,
                  expectedRevision: detail.revision,
                  ownerId: formField(new FormData(e.currentTarget), 'owner') || null,
                });
              }}
            >
              <label>
                Opportunity owner
                <select name="owner" key={detail.id + detail.revision} defaultValue={detail.ownerId ?? ''}>
                  <option value="">Unassigned</option>
                  <Members values={board.members} />
                </select>
              </label>
              <button className="secondary" disabled={busy}>
                Assign owner
              </button>
            </form>
          )}
          {!detail.outcome && detail.canMove && (
            <form
              className="form"
              onSubmit={(e) => {
                e.preventDefault();
                const data = new FormData(e.currentTarget);
                void commit('moveOpportunity', 'MoveOpportunityInput', {
                  opportunityId: detail.id,
                  expectedRevision: detail.revision,
                  stageId: dest || chosenStage,
                  quoteRevision: detail.quoteRevision,
                  ...(targetStage?.systemKey === 'sent'
                    ? { contactId: formField(data, 'recipient'), channel: formField(data, 'channel') }
                    : {}),
                  ...(targetStage?.systemKey === 'lost' ? { lossReason: formField(data, 'reason') } : {}),
                  ...(targetStage?.systemKey === 'won'
                    ? { customerApprovalConfirmed: data.has('approved') }
                    : {}),
                });
              }}
            >
              <label>
                Move to stage
                <select
                  value={dest || chosenStage}
                  onChange={(e) => {
                    setDest('');
                    setChosenStage(e.target.value);
                  }}
                >
                  {board.stages.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label}
                    </option>
                  ))}
                </select>
              </label>
              {targetStage?.systemKey === 'sent' && targetStage.id !== detail.stageId && (
                <div className="cols">
                  <label>
                    Recipient
                    <select name="recipient" required>
                      <option value="">Select contact</option>
                      <Members values={detail.recipients} />
                    </select>
                  </label>
                  <label>
                    Delivery channel
                    <select name="channel">
                      <option value="email">Email</option>
                      <option value="sms">Text message</option>
                    </select>
                  </label>
                </div>
              )}
              {targetStage?.systemKey === 'lost' && (
                <label>
                  Loss reason
                  <select name="reason" required>
                    <option value="">Choose a reason</option>
                    {['price', 'competitor', 'postponement', 'no_response', 'scope_mismatch', 'other'].map(
                      (r) => (
                        <option key={r} value={r}>
                          {r.replaceAll('_', ' ')}
                        </option>
                      ),
                    )}
                  </select>
                </label>
              )}
              {targetStage?.systemKey === 'won' && (
                <label className="check">
                  <input required name="approved" type="checkbox" />
                  The customer approved this quote.
                </label>
              )}
              <button className="secondary" disabled={busy || detail.stageId === (dest || chosenStage)}>
                Move opportunity
              </button>
            </form>
          )}
          <h3>Follow-up tasks</h3>
          {detail.tasks.length ? (
            <ul>
              {detail.tasks.map((task) => (
                <li key={task.id}>
                  <strong>{task.title}</strong> · {task.completed ? 'Completed' : 'Open'}
                  {task.dueAt && ' · ' + task.dueAt.slice(0, 10)}
                  {task.ownerId &&
                    ' · ' + (board.members.find((m) => m.id === task.ownerId)?.name ?? 'Inactive member')}
                  {detail.canManageTasks && (
                    <button className="text-button" onClick={() => setEditTask(task)}>
                      Edit task
                    </button>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p>No follow-up tasks yet.</p>
          )}
          {detail.canManageTasks && (
            <form key={(editTask?.id ?? 'new') + detail.revision} className="form" onSubmit={saveTask}>
              <label>
                Task title
                <input name="title" required maxLength={200} defaultValue={editTask?.title ?? ''} />
              </label>
              <div className="cols">
                <label>
                  Task owner
                  <select name="owner" defaultValue={editTask?.ownerId ?? ''}>
                    <option value="">Unassigned</option>
                    <Members values={board.members} />
                  </select>
                </label>
                <label>
                  Due date
                  <input name="due" type="date" defaultValue={editTask?.dueAt?.slice(0, 10) ?? ''} />
                </label>
              </div>
              <label className="check">
                <input type="checkbox" name="completed" defaultChecked={editTask?.completed ?? false} />
                Completed
              </label>
              <div className="actions">
                <button className="secondary" disabled={busy}>
                  {editTask ? 'Save task' : 'Add task'}
                </button>
                {editTask && (
                  <button type="button" className="secondary" onClick={() => setEditTask(null)}>
                    Cancel edit
                  </button>
                )}
                {editTask && (
                  <button
                    type="button"
                    disabled={busy}
                    className="text-button"
                    onClick={() =>
                      void commit('updateOpportunityTask', 'UpdateOpportunityTaskInput', {
                        opportunityId: detail.id,
                        expectedRevision: detail.revision,
                        taskId: editTask.id,
                        title: editTask.title,
                        completed: editTask.completed,
                        remove: true,
                      })
                    }
                  >
                    Delete task
                  </button>
                )}
              </div>
            </form>
          )}
          <h3>Stage history</h3>
          <ol>
            {detail.events.map((ev) => (
              <li key={ev.id}>
                {ev.stage} · {new Date(ev.occurredAt).toLocaleDateString()}
              </li>
            ))}
          </ol>
        </section>
      )}
    </section>
  );
}
