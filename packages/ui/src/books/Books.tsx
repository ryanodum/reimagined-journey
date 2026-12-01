'use client';
import { useEffect, useRef, useState } from 'react';
import { money, value, type Send, type Workspace, type PaneProps } from './model';
import { BankPane, ClosePane, ReportPane } from './Panes';
import './books.css';
export default function Books({
  operator,
  read,
  send,
}: {
  operator: boolean;
  read: () => Promise<Workspace>;
  send: Send;
}) {
  const [w, setW] = useState<Workspace>(),
    [tab, setTab] = useState('Overview'),
    [focusId, setFocusId] = useState(''),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false),
    loader = useRef(read);
  loader.current = read;
  useEffect(() => {
    let active = true;
    loader
      .current()
      .then((v) => {
        if (active) setW(v);
      })
      .catch((x) => {
        if (active) setError((x as Error).message);
      });
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    if (!focusId) return;
    const panel = document.getElementById(focusId);
    const review = panel?.querySelector('details');
    if (review) review.open = true;
    panel?.focus();
  }, [tab, focusId]);
  function reviewBlocker(section: 'Overview' | 'Bank feeds', elementId: string) {
    setTab(section);
    setFocusId(elementId);
    setError('');
    setNotice('');
  }
  async function run(name: string, input: Record<string, unknown>, ok: string) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await send(name, { commandId: crypto.randomUUID(), ...input });
      setW(await loader.current());
      setNotice(ok);
    } catch (x) {
      setError((x as Error).message);
      if (name === 'months/close') {
        try {
          setW(await loader.current());
        } catch {
          /* Keep the close failure visible. */
        }
      }
    } finally {
      setBusy(false);
    }
  }
  if (!w)
    return (
      <section className="book-work">
        <h1 className="fw-title">Bookkeeping</h1>
        <p role={error ? 'alert' : 'status'}>{error || 'Loading financial records…'}</p>
      </section>
    );
  const props: PaneProps = { w, operator, send, run };
  const panels = ['Overview', 'Bank feeds', 'Monthly close', 'Reports', 'Messages'];
  return (
    <section className="book-work">
      <header>
        <div>
          <span>{operator ? 'Assigned engagement' : 'Managed bookkeeping'}</span>
          <h1 className="fw-title">{operator ? w.engagement.company : 'Bookkeeping'}</h1>
        </div>
        <div className="book-case">
          {w.engagement.state} · {w.engagement.quoteRef}
        </div>
      </header>
      <nav aria-label="Bookkeeping sections">
        {panels.map((p) => (
          <button
            key={p}
            aria-current={tab === p ? 'page' : undefined}
            onClick={() => {
              setTab(p);
              setFocusId('');
              setNotice('');
              setError('');
            }}
          >
            {p}
          </button>
        ))}
      </nav>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <fieldset disabled={busy} className="book-body">
        {tab === 'Overview' && (
          <>
            <div className="book-metrics">
              {[
                ['Revenue', w.summary.metrics.incomeMinor],
                ['Expenses', w.summary.metrics.expenseMinor],
                ['Net profit', w.summary.metrics.profitMinor],
              ].map(([name, total]) => (
                <div key={name}>
                  <span>{name} this month</span>
                  <strong className="fw-number">{money(total)}</strong>
                </div>
              ))}
            </div>
            <div className="book-columns">
              <section className="book-card fw-card">
                <h2>Monthly results</h2>
                <div className="fw-table-wrap">
                  <table className="fw-table">
                    <thead>
                      <tr>
                        <th>Month</th>
                        <th>Income</th>
                        <th>Expense</th>
                        <th>Profit</th>
                      </tr>
                    </thead>
                    <tbody>
                      {w.trend
                        .slice()
                        .reverse()
                        .map((r) => (
                          <tr key={r.month}>
                            <td>{r.month}</td>
                            <td>{money(r.incomeMinor)}</td>
                            <td>{money(r.expenseMinor)}</td>
                            <td>{money(r.profitMinor)}</td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
              </section>
              <section className="book-card fw-card">
                <h2>Client tasks</h2>
                {!w.tasks.length && <p>No open questions.</p>}
                {w.tasks.map((t) => (
                  <article key={t.id} id={'book-task-' + t.id} tabIndex={-1}>
                    <strong>{t.description}</strong>
                    <p>
                      {t.state}
                      {t.answer ? ' · ' + t.answer : ''}
                      {t.resolutionReason ? ' · ' + t.resolutionReason : ''}
                    </p>
                    {operator &&
                      t.state !== 'resolved' &&
                      t.transactionId &&
                      w.transactions.some((x) => x.id === t.transactionId) && (
                        <button
                          type="button"
                          onClick={() => reviewBlocker('Bank feeds', 'book-transaction-' + t.transactionId)}
                        >
                          Review bank transaction
                        </button>
                      )}
                    {operator && t.state !== 'resolved' && !t.transactionId && (
                      <form
                        onSubmit={(event) => {
                          event.preventDefault();
                          void run(
                            'tasks/resolve',
                            { taskId: t.id, reason: value(new FormData(event.currentTarget), 'reason') },
                            'Task resolved.'
                          );
                        }}
                      >
                        <label>
                          Resolution
                          <input name="reason" required maxLength={500} />
                        </label>
                        <button>Resolve task</button>
                      </form>
                    )}
                    {!operator && t.state === 'open' && (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          const f = new FormData(e.currentTarget);
                          void run(
                            'tasks/answer',
                            { taskId: t.id, answer: value(f, 'answer') },
                            'Answer shared with your bookkeeper.'
                          );
                        }}
                      >
                        <label>
                          Reply
                          <textarea name="answer" required />
                        </label>
                        <button>Send answer</button>
                      </form>
                    )}
                  </article>
                ))}
                <h3>Accounting connection</h3>
                <p>
                  {w.activeQuickBooksConnections
                    ? 'QuickBooks Online connected'
                    : 'No active QuickBooks Online connection'}
                </p>
                {operator && (
                  <>
                    <h3>Chart setup</h3>
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        const f = new FormData(e.currentTarget),
                          code = value(f, 'code');
                        void run(
                          'setup',
                          {
                            accounts: code
                              ? [
                                  {
                                    code,
                                    name: value(f, 'name'),
                                    kind: value(f, 'kind'),
                                    cashFlow: value(f, 'flow'),
                                  },
                                ]
                              : [],
                          },
                          'Chart of accounts saved.'
                        );
                      }}
                    >
                      <label>
                        Optional account code
                        <input name="code" pattern="[A-Z0-9_-]{1,24}" />
                      </label>
                      <label>
                        Account name
                        <input name="name" />
                      </label>
                      <label>
                        Account type
                        <select name="kind">
                          {['asset', 'liability', 'equity', 'income', 'expense'].map((x) => (
                            <option key={x}>{x}</option>
                          ))}
                        </select>
                      </label>
                      <label>
                        Cash flow classification
                        <select name="flow">
                          {['operating', 'investing', 'financing', 'cash'].map((x) => (
                            <option key={x}>{x}</option>
                          ))}
                        </select>
                      </label>
                      <button>
                        {w.engagement.state === 'ready' ? 'Save chart account' : 'Set up books'}
                      </button>
                    </form>
                  </>
                )}
              </section>
            </div>
          </>
        )}
        {tab === 'Bank feeds' && <BankPane {...props} />}{' '}
        {tab === 'Monthly close' && <ClosePane {...props} reviewBlocker={reviewBlocker} />}{' '}
        {tab === 'Reports' && <ReportPane {...props} />}
        {tab === 'Messages' && (
          <section className="book-card fw-card">
            <h2>Bookkeeper conversation</h2>
            {w.messages.map((m) => (
              <article key={m.id}>
                <strong>{m.speaker}</strong> · {m.sentAt.slice(0, 10)}
                <p>{m.body}</p>
              </article>
            ))}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                void run(
                  'messages',
                  { body: value(f, 'body'), channel: value(f, 'channel') },
                  'Message sent.'
                );
                e.currentTarget.reset();
              }}
            >
              <label>
                Message
                <textarea name="body" required maxLength={5000} />
              </label>
              <label>
                Delivery channel
                <select name="channel">
                  <option value="in_app">Conversation only</option>
                  <option value="email">Email and conversation</option>
                  {!operator && <option value="sms">Text message and conversation</option>}
                </select>
              </label>
              <button>Send message</button>
            </form>
          </section>
        )}
      </fieldset>
    </section>
  );
}
