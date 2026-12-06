'use client';
import { useState } from 'react';
import { money, cents, value, download, type PaneProps, type Report } from './model';
interface PlaidUi {
  create(input: {
    token: string;
    onSuccess: (token: string, meta: { link_session_id: string }) => void;
    onExit: () => void;
  }): { open(): void; destroy(): void };
}
async function launchPlaid(token: string): Promise<{ publicToken: string; linkSessionId: string }> {
  const global = window as Window & { Plaid?: PlaidUi };
  if (!global.Plaid)
    await new Promise<void>((ok, fail) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.plaid.com/link/v2/stable/link-initialize.js';
      s.onload = () => ok();
      s.onerror = () => fail(Error('Plaid Link is unavailable.'));
      document.head.appendChild(s);
    });
  if (!global.Plaid) throw Error('Plaid Link is unavailable.');
  return new Promise((ok, fail) => {
    const h = global.Plaid!.create({
      token,
      onSuccess: (publicToken, m) => {
        h.destroy();
        ok({ publicToken, linkSessionId: m.link_session_id });
      },
      onExit: () => {
        h.destroy();
        fail(Error('Bank connection cancelled.'));
      },
    });
    h.open();
  });
}
export function BankPane({ w, operator, run, send }: PaneProps) {
  const [link, setLink] = useState<{ id: string; linkToken: string; mode: string }>(),
    [error, setError] = useState('');
  const finish = async (token: string, session: string) => {
    if (!link) return;
    await run(
      'bank/exchange',
      { challengeId: link.id, publicToken: token, linkSessionId: session },
      'Read-only bank accounts connected.'
    );
    setLink(undefined);
  };
  return (
    <>
      <section className="book-card fw-card">
        <h2>Connected accounts</h2>
        {error && <p role="alert">{error}</p>}
        {w.feeds.map((f) => (
          <article key={f.id}>
            <strong>{f.name}</strong> · {money(f.balanceMinor)}
            {f.disconnectedAt ? ' · Disconnected' : ''}
            {!operator && !f.disconnectedAt && (
              <div className="book-fields">
                <button onClick={() => run('bank/sync', { itemId: f.itemId }, 'Bank feed refreshed.')}>
                  Refresh {f.name}
                </button>
                <details>
                  <summary>Disconnect institution</summary>
                  <button
                    onClick={() =>
                      run('bank/disconnect', { itemId: f.itemId }, 'Bank connection disconnected.')
                    }
                  >
                    Confirm disconnect
                  </button>
                </details>
              </div>
            )}
          </article>
        ))}
        {!operator && (
          <>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setError('');
                const f = new FormData(e.currentTarget);
                try {
                  setLink(
                    (await send('bank/link', {
                      commandId: crypto.randomUUID(),
                      mode: value(f, 'mode'),
                    })) as typeof link
                  );
                } catch (x) {
                  setError((x as Error).message);
                }
              }}
            >
              <label>
                Bank connection
                <select name="mode">
                  <option value="production">Plaid read-only connection</option>
                  {w.simulationAvailable && <option value="simulator">Local financial institution</option>}
                </select>
              </label>
              <button>Connect institution</button>
            </form>
            {link && (
              <aside>
                <p>
                  {link.mode === 'simulator'
                    ? 'Local institution · Allow read-only access to checking and card balances and transactions?'
                    : 'Continue with your institution to authorize read-only bank access.'}
                </p>
                <button
                  onClick={async () => {
                    try {
                      if (link.mode === 'simulator')
                        await finish('local-consent-' + link.linkToken, link.linkToken);
                      else {
                        const v = await launchPlaid(link.linkToken);
                        await finish(v.publicToken, v.linkSessionId);
                      }
                    } catch (x) {
                      setError((x as Error).message);
                    }
                  }}
                >
                  {link.mode === 'simulator' ? 'Allow read-only connection' : 'Open Plaid Link'}
                </button>{' '}
                <button onClick={() => setLink(undefined)}>Cancel</button>
              </aside>
            )}
          </>
        )}
      </section>
      {!operator && w.feeds.some((f) => f.mode === 'simulator') && (
        <details className="book-card fw-card">
          <summary>Local bank transaction</summary>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget),
                feed = w.feeds.find((x) => x.id === value(f, 'feed'))!;
              let amount: string;
              try {
                amount = cents(value(f, 'amount'));
              } catch (x) {
                setError((x as Error).message);
                return;
              }
              void run(
                'bank/simulate',
                {
                  itemId: feed.itemId,
                  feedId: feed.id,
                  kind: value(f, 'kind'),
                  ref: value(f, 'ref'),
                  date: value(f, 'day'),
                  memo: value(f, 'memo'),
                  amountMinor: amount,
                },
                'Local institution updated. Refresh the feed to import changes.'
              );
            }}
          >
            <div className="book-fields">
              <label>
                Account
                <select name="feed">
                  {w.feeds
                    .filter((x) => x.mode === 'simulator' && !x.disconnectedAt)
                    .map((x) => (
                      <option key={x.id} value={x.id}>
                        {x.name}
                      </option>
                    ))}
                </select>
              </label>
              <label>
                Change
                <select name="kind">
                  {['added', 'modified', 'removed', 'error', 'recover'].map((x) => (
                    <option key={x}>{x}</option>
                  ))}
                </select>
              </label>
              <label>
                Transaction reference
                <input name="ref" required />
              </label>
              <label>
                Date
                <input name="day" type="date" defaultValue={w.engagement.today} required />
              </label>
              <label>
                Signed amount in USD
                <input name="amount" type="number" step=".01" required />
              </label>
              <label>
                Bank description
                <input required name="memo" />
              </label>
            </div>
            <button>Save local bank event</button>
          </form>
        </details>
      )}
      <section className="book-card fw-card">
        <h2>Transactions</h2>
        {!w.transactions.length && <p>No transactions have been imported.</p>}
        {w.transactions.map((x) => (
          <article key={x.id} id={'book-transaction-' + x.id} tabIndex={-1}>
            <strong>{x.memo}</strong> · {money(x.amountMinor)} · {x.date}
            <p>
              {x.automaticallyCategorized ? 'Posted automatically' : x.state}
              {x.approvedAccount && (x.state === 'posted' || x.state === 'matched')
                ? ' · ' + w.accounts.find((a) => a.id === x.approvedAccount)?.name
                : x.suggestedAccount && ' · Suggested ' + w.accounts.find((a) => a.id === x.suggestedAccount)?.name}
              {x.needsAmendment &&
                (x.removed
                  ? ' · Removed by the institution'
                  : ' · Bank correction' +
                    (x.sourceAmountMinor ? ' · ' + money(x.sourceAmountMinor) : '') +
                    (x.sourceDate ? ' · ' + x.sourceDate : ''))}
            </p>
            {operator &&
              !x.needsAmendment &&
              (x.payoutMatches ?? []).map((p) => (
                <form
                  key={p.entryId}
                  onSubmit={(event) => {
                    event.preventDefault();
                    const fields = new FormData(event.currentTarget);
                    void run(
                      'transactions/categorize',
                      {
                        transactionId: x.id,
                        accountId: p.accountId,
                        match: { entryId: p.entryId, sequence: p.sequence },
                        amendOn: value(fields, 'date') || undefined,
                      },
                      'Processor payout matched to the bank deposit.',
                    );
                  }}
                >
                  {w.periods.some(
                    (period) => period.state === 'closed' && period.from <= x.date && x.date <= period.to,
                  ) && (
                    <label>
                      Adjustment date
                      <input name="date" type="date" required defaultValue={w.engagement.today} />
                    </label>
                  )}
                  <button>
                    {x.automaticallyCategorized ? 'Correct category and match payout' : 'Match payout'}{' '}
                    {p.reference} · {p.arrival} · {money(x.amountMinor)}
                  </button>
                </form>
              ))}
            {operator && (!['posted', 'matched'].includes(x.state) || x.needsAmendment || x.automaticallyCategorized) && (
              <details>
                <summary>Review transaction</summary>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const f = new FormData(e.currentTarget);
                    void run(
                      'transactions/categorize',
                      {
                        transactionId: x.id,
                        accountId: value(f, 'account'),
                        amendOn: value(f, 'date') || undefined,
                        removalNote: value(f, 'removalNote') || undefined,
                        match: value(f, 'entry')
                          ? { entryId: value(f, 'entry'), sequence: Number(value(f, 'sequence')) }
                          : undefined,
                      },
                      'Transaction reconciled with the ledger.'
                    );
                  }}
                >
                  <label>
                    {x.automaticallyCategorized && !x.needsAmendment ? 'Payout counter-account' : 'Category'}
                    <select
                      name="account"
                      defaultValue={x.automaticallyCategorized && !x.needsAmendment ? '' : (x.approvedAccount ?? x.suggestedAccount ?? '')}
                      required
                    >
                      <option value="">Choose an account</option>
                      {w.accounts.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name} · {a.code}
                        </option>
                      ))}
                    </select>
                  </label>
                  {(x.needsAmendment ||
                    w.periods.some(
                      (period) => period.state === 'closed' && period.from <= x.date && x.date <= period.to
                    )) && (
                    <label>
                      Adjustment date
                      <input type="date" name="date" required defaultValue={w.engagement.today} />
                    </label>
                  )}
                  {x.removed && x.state === 'matched' && (
                    <label>
                      Reason for releasing the bank match
                      <input name="removalNote" required maxLength={500} />
                    </label>
                  )}
                  {!x.removed && (
                    <details open={x.automaticallyCategorized || (x.state === 'matched' && x.needsAmendment) || undefined}>
                      <summary>
                        {x.state === 'matched'
                          ? 'Match the corrected journal line'
                          : x.automaticallyCategorized && !x.needsAmendment
                            ? 'Reclassify against a confirmed processor payout'
                            : 'Match an existing ledger entry'}
                      </summary>
                      <label>
                        Journal ID
                        <input name="entry" required={x.state === 'matched' || (x.automaticallyCategorized && !x.needsAmendment)} />
                      </label>
                      <label>
                        Line number
                        <input name="sequence" type="number" min="1" required={x.state === 'matched' || (x.automaticallyCategorized && !x.needsAmendment)} />
                      </label>
                    </details>
                  )}
                  <button>
                    {x.removed && x.state === 'matched'
                      ? 'Release removed bank match'
                      : 'Confirm category or match'}
                  </button>
                </form>
                {!x.automaticallyCategorized && !x.needsAmendment && x.state !== 'escalated' && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      const f = new FormData(e.currentTarget);
                      void run(
                        'transactions/escalate',
                        { transactionId: x.id, question: value(f, 'question') },
                        'Question sent to the subscriber.'
                      );
                    }}
                  >
                    <label>
                      Question for customer
                      <input name="question" required />
                    </label>
                    <button>Request clarification</button>
                  </form>
                )}
              </details>
            )}
          </article>
        ))}
      </section>
      {operator && w.ocr.length > 0 && (
        <section className="book-card fw-card">
          <h2>Expense documents</h2>
          {w.ocr.map((f) => (
            <p key={f.id}>
              {f.supplier ?? 'Awaiting supplier'} · {f.reference ?? 'No invoice reference'} ·{' '}
              {f.totalMinor ? money(f.totalMinor) : 'Amount pending'} · {f.state}{' '}
              <a href={`/api/books/cases/${w.engagement.id}/expense-documents/${f.id}/source`}>
                Download source
              </a>
            </p>
          ))}
        </section>
      )}
    </>
  );
}
export function ClosePane({
  w,
  operator,
  run,
  reviewBlocker,
}: PaneProps & {
  reviewBlocker: (section: 'Overview' | 'Bank feeds', elementId: string) => void;
}) {
  const [error, setError] = useState('');
  return (
    <div className="book-columns">
      <section className="book-card fw-card">
        <h2>Monthly close</h2>
        {error && <p role="alert">{error}</p>}
        {operator && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run(
                'months/open',
                { month: value(new FormData(e.currentTarget), 'month') },
                'Bookkeeping month opened.'
              );
            }}
          >
            <label>
              Month to open
              <input name="month" type="month" required defaultValue={w.engagement.today.slice(0, 7)} />
            </label>
            <button>Open month</button>
          </form>
        )}
        {w.periods.map((p) => {
          const balances = w.reconciliations.filter((b) => b.periodId === p.id);
          const transactions = w.transactions.filter(
            (x) =>
              x.date >= p.from &&
              x.date <= p.to &&
              (x.needsAmendment || !['posted', 'matched'].includes(x.state))
          );
          const tasks = w.tasks.filter((t) => t.periodId === p.id && t.state !== 'resolved');
          return (
            <article key={p.id}>
              <strong>{p.from.slice(0, 7)}</strong> · {p.state} · Review due {p.dueAt?.slice(0, 10)}
              {balances.length > 0 && (
                <table className="fw-table" aria-label={'Account reconciliations for ' + p.from.slice(0, 7)}>
                  <thead>
                    <tr>
                      <th>Account</th>
                      <th>Saved statement balance</th>
                      <th>Ledger balance</th>
                      <th>Review status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {balances.map((b) => (
                      <tr key={b.feedId}>
                        <td>{b.name}</td>
                        <td>{b.statementMinor === null ? '—' : money(b.statementMinor)}</td>
                        <td>{money(b.ledgerMinor)}</td>
                        <td>
                          {b.status === 'pending'
                            ? 'Awaiting review'
                            : b.status === 'stale'
                              ? 'Balance changed'
                              : 'Reconciled'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {operator && p.state !== 'closed' && (transactions.length > 0 || tasks.length > 0) && (
                <section aria-label={'Items blocking close for ' + p.from.slice(0, 7)}>
                  <h3>Items to resolve</h3>
                  <ul>
                    {transactions.map((x) => (
                      <li key={x.id}>
                        <button
                          type="button"
                          onClick={() => reviewBlocker('Bank feeds', 'book-transaction-' + x.id)}
                        >
                          Review {x.memo}
                        </button>
                      </li>
                    ))}
                    {tasks.map((t) => (
                      <li key={t.id}>
                        <button type="button" onClick={() => reviewBlocker('Overview', 'book-task-' + t.id)}>
                          {t.description} ({t.state})
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {operator && p.state !== 'closed' && (
                <details>
                  <summary>Reconcile and close</summary>
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      const f = new FormData(e.currentTarget);
                      try {
                        void run(
                          'months/reconcile',
                          {
                            periodId: p.id,
                            feedId: value(f, 'feed'),
                            statementMinor: cents(value(f, 'closing')),
                          },
                          'Statement balance reconciled.'
                        );
                      } catch (x) {
                        setError((x as Error).message);
                      }
                    }}
                  >
                    <label>
                      Bank account
                      <select name="feed" required>
                        {w.feeds
                          .filter((f) => !f.disconnectedAt)
                          .map((f) => (
                            <option key={f.id} value={f.id}>
                              {f.name}
                            </option>
                          ))}
                      </select>
                    </label>
                    <label>
                      Signed statement closing balance
                      <input type="number" step=".01" name="closing" required />
                    </label>
                    <button>Reconcile statement</button>
                  </form>
                  <details>
                    <summary>Close reconciled month</summary>
                    <button
                      onClick={() =>
                        run('months/close', { periodId: p.id }, 'Period closed and posted entries locked.')
                      }
                    >
                      Confirm close
                    </button>
                  </details>
                </details>
              )}
            </article>
          );
        })}
      </section>
      <section className="book-card fw-card">
        <h2>Catch-up agreements</h2>
        {operator && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              void run(
                'catch-up',
                {
                  action: 'quote',
                  firstMonth: value(f, 'month'),
                  months: Number(value(f, 'count')),
                  quoteRef: value(f, 'quote'),
                },
                'Catch-up agreement proposed.'
              );
            }}
          >
            <label>
              First historical month
              <input type="month" name="month" required />
            </label>
            <label>
              Months to reconstruct
              <input type="number" name="count" min="1" max="24" required />
            </label>
            <label>
              Pricing agreement reference
              <input name="quote" required />
            </label>
            <button>Propose catch-up terms</button>
          </form>
        )}
        {w.catchups.map((h) => (
          <article key={h.id}>
            <strong>{h.quoteRef}</strong>
            <p>
              {h.months} months from {h.firstMonth} · {h.state}
            </p>
            {!operator && h.state === 'quoted' && (
              <button
                onClick={() =>
                  run(
                    'catch-up',
                    { id: h.id, action: 'approve', quoteRef: h.quoteRef },
                    'Separate catch-up agreement approved.'
                  )
                }
              >
                Approve agreement
              </button>
            )}
            {operator && ['approved', 'working'].includes(h.state) && (
              <button
                onClick={() =>
                  run(
                    'catch-up',
                    { id: h.id, action: h.state === 'approved' ? 'start' : 'complete' },
                    'Catch-up agreement updated.'
                  )
                }
              >
                {h.state === 'approved' ? 'Start catch-up' : 'Complete catch-up'}
              </button>
            )}
          </article>
        ))}
      </section>
    </div>
  );
}
export function ReportPane({ w, send }: PaneProps) {
  const [report, setReport] = useState<Report>(w.summary),
    [period, setPeriod] = useState('month'),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  return (
    <section className="book-card fw-card">
      <h2>Financial statements</h2>
      {error && <p role="alert">{error}</p>}
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget),
            mode = ((e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement)?.value ?? 'view';
          setError('');
          setBusy(true);
          try {
            const input = {
              kind: value(f, 'kind'),
              period: mode === 'tax' ? 'year' : period,
              anchor: value(f, 'anchor') || w.engagement.today,
              from: value(f, 'from') || undefined,
              to: value(f, 'to') || undefined,
              grouping: value(f, 'grouping'),
            };
            if (mode === 'view') setReport((await send('reports/view', input)) as Report);
            else
              download(
                (await send('reports/export', {
                  commandId: crypto.randomUUID(),
                  report: input,
                  format: mode === 'csv' ? 'csv' : 'pdf',
                  taxPacket: mode === 'tax',
                })) as Parameters<typeof download>[0]
              );
          } catch (x) {
            setError((x as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="book-fields">
          <label>
            Statement
            <select name="kind" defaultValue="profit_loss">
              {['profit_loss', 'balance_sheet', 'cash_flow', 'trial_balance', 'income', 'expense'].map((x) => (
                <option key={x} value={x}>
                  {x.replaceAll('_', ' ')}
                </option>
              ))}
            </select>
          </label>
          <label>
            Period
            <select value={period} onChange={(e) => setPeriod(e.target.value)}>
              {['month', 'quarter', 'year', 'custom'].map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </label>
          {period === 'custom' ? (
            <>
              <label>
                From
                <input name="from" type="date" required />
              </label>
              <label>
                Through
                <input name="to" type="date" required />
              </label>
            </>
          ) : (
            <label>
              Reporting date
              <input name="anchor" type="date" defaultValue={w.engagement.today} required />
            </label>
          )}
          <label>
            Group accounts
            <select name="grouping">
              <option value="account">Individual accounts</option>
              <option value="kind">Collapse by account type</option>
            </select>
          </label>
        </div>
        <div className="book-fields">
          {[
            ['view', 'View statement'],
            ['pdf', 'Download PDF'],
            ['csv', 'Download CSV'],
            ['tax', 'Annual tax packet'],
          ].map(([v, label]) => (
            <button key={v} value={v} disabled={busy}>
              {label}
            </button>
          ))}
        </div>
      </form>
      <h3>
        {report.kind.replaceAll('_', ' ')} · {report.from} to {report.to}
      </h3>
      <div className="fw-table-wrap"><table className="fw-table">
        <thead>
          <tr>
            <th>Account</th>
            {report.kind === 'trial_balance' ? (
              <>
                <th>Debit</th>
                <th>Credit</th>
              </>
            ) : (
              <th>Amount</th>
            )}
          </tr>
        </thead>
        <tbody>
          {report.lines.map((l, n) => (
            <tr key={n}>
              <td>{l.label}</td>
              {l.debitMinor !== undefined ? (
                <>
                  <td>{money(l.debitMinor)}</td>
                  <td>{money(l.creditMinor!)}</td>
                </>
              ) : (
                <td>{money(l.amountMinor)}</td>
              )}
            </tr>
          ))}
        </tbody>
      </table></div>
      {Object.entries(report.metrics).map(([k, v]) => (
        <p key={k}>
          {k.replace(/Minor$/, '').replace(/[A-Z]/g, (c) => ' ' + c.toLowerCase())} · {money(v)}
        </p>
      ))}
    </section>
  );
}
