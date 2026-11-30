'use client';
import { useCallback, useEffect, useState } from 'react';
import { graph, message } from '../../lib/staff';
import { Alert, Feedback } from '../ui';
import '../workforce/workforce.css';
import ProgressBilling from './ProgressBilling';
import StatementExport from './StatementExport';
import InvoiceHistory from './InvoiceHistory';
import InvoiceBatches from './InvoiceBatches';
import { amount, minor, mutate, val, type Home, type Run, type Statement } from './model';
export default function Billing() {
  const [home, setHome] = useState<Home>(),
    [section, setSection] = useState('Invoices'),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [ok, setOk] = useState(''),
    [rev, setRev] = useState(0);
  const reload = useCallback(
    async () => setHome((await graph<{ financialWorkspace: Home }>('{financialWorkspace}')).financialWorkspace),
    []
  );
  useEffect(() => {
    reload().catch((e) => setError(message(e)));
  }, [reload]);
  const run: Run = async (fn, m) => {
    setBusy(true);
    setError('');
    setOk('');
    try {
      await fn();
      await reload();
      setRev((v) => v + 1);
      setOk(m);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="wf-page">
      <header>
        <h1>Billing</h1>
        <p>Invoices, progress schedules and customer statements</p>
      </header>
      <Alert>{error}</Alert>
      <Feedback>{ok}</Feedback>
      {!home && !error && <p role="status">Loading billing…</p>}
      {home && (
        <>
          <nav className="wf-tabs" aria-label="Billing sections">
            <a href="/financial-services">Financial services</a>
            <a href="/invoice-content">Invoice attachments</a>
            {['Invoices', 'Progress billing', 'Statements', 'Batches'].map((s) => (
              <button key={s} aria-current={section === s ? 'page' : undefined} onClick={() => setSection(s)}>
                {s}
              </button>
            ))}
          </nav>
          <fieldset className="wf-body" disabled={busy}>
            {section === 'Batches' ? (
              <InvoiceBatches h={home} />
            ) : section === 'Invoices' ? (
              <Invoices h={home} run={run} />
            ) : section === 'Progress billing' ? (
              <ProgressBilling h={home} run={run} revision={rev} />
            ) : (
              <Statements h={home} revision={rev} />
            )}
          </fieldset>
        </>
      )}
    </section>
  );
}
function Invoices({ h, run }: { h: Home; run: Run }) {
  const [source, setSource] = useState('manual'),
    [client, setClient] = useState(h.clients.find((x) => x.canCreate)?.id ?? ''),
    [job, setJob] = useState(''),
    [selected, setSelected] = useState(''),
    [search, setSearch] = useState(''),
    [filter, setFilter] = useState('all');
  const [lines, setLines] = useState([{ description: '', quantity: '1', price: '', taxable: false }]);
  const invoice = h.invoices.find((i) => i.id === selected);
  return (
    <>
      <section className="wf-card">
        <h2>Issued invoices</h2>
        <div className="wf-fields">
          <label>
            Find invoice
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Invoice number or customer"
            />
          </label>
          <label>
            Status
            <select value={filter} onChange={(e) => setFilter(e.target.value)}>
              {['all', 'issued', 'past due', 'paid', 'written_off', 'void'].map((x) => (
                <option value={x} key={x}>
                  {x.replace('_', ' ')}
                </option>
              ))}
            </select>
          </label>
        </div>
        {h.invoices.length ? (
          <div className="wf-scroll">
            <table>
              <thead>
                <tr>
                  <th>Invoice</th>
                  <th>Customer</th>
                  <th>Amount</th>
                  <th>Outstanding</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {h.invoices
                  .filter(
                    (i) =>
                      (filter === 'all' || (filter === 'past due' ? i.pastDue : i.state === filter)) &&
                      (i.number + ' ' + (h.clients.find((c) => c.id === i.clientId)?.name ?? ''))
                        .toLowerCase()
                        .includes(search.toLowerCase())
                  )
                  .map((i) => (
                    <tr key={i.id}>
                      <td>
                        <button onClick={() => setSelected(i.id)}>{i.number}</button>
                      </td>
                      <td>{h.clients.find((c) => c.id === i.clientId)?.name}</td>
                      <td>{amount(i.totalMinor, i.currency)}</td>
                      <td>{amount(i.outstandingMinor, i.currency)}</td>
                      <td>
                        {i.state}
                        {i.isProgress ? ' · Progress' : ''}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p>No issued invoices are visible.</p>
        )}
      </section>
      {invoice && <InvoiceHistory invoice={invoice} today={h.today} run={run} />}
      {invoice?.state === 'issued' && invoice.canRecord && (
        <form
          className="wf-card"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            void run(
              () =>
                mutate('recordFinancialPayment', 'FinancialRecordPayment', {
                  invoiceId: invoice.id,
                  amountMinor: minor(val(f, 'amount'), invoice.currency),
                  tipMinor: val(f, 'tip') ? minor(val(f, 'tip'), invoice.currency) : '0',
                  method: val(f, 'method'),
                  receivedOn: val(f, 'day'),
                  reference: val(f, 'reference'),
                }),
              'Payment recorded.'
            );
          }}
        >
          <h2>Record a received payment · {invoice.number}</h2>
          <div className="wf-fields">
            <label>
              Amount received
              <input required type="number" step="any" min="0" name="amount" />
            </label>
            <label>
              Tip
              <input type="number" step="any" min="0" name="tip" />
            </label>
            <label>
              Payment method
              <select name="method">
                <option value="cash">Cash</option>
                <option value="check">Check</option>
                <option value="bank_transfer">Bank transfer</option>
                <option value="other">Other</option>
              </select>
            </label>
            <label>
              Received on
              <input name="day" type="date" required defaultValue={h.today} />
            </label>
            <label>
              Reference
              <input name="reference" />
            </label>
          </div>
          <button>Record payment</button>
        </form>
      )}
      {invoice?.state === 'issued' &&
        invoice.canCredit &&
        h.credits.some((c) => c.clientId === invoice.clientId && c.currency === invoice.currency) && (
          <form
            className="wf-card"
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              void run(
                () =>
                  mutate('applyFinancialCredit', 'FinancialCredit', {
                    invoiceId: invoice.id,
                    creditId: val(f, 'credit'),
                    amountMinor: minor(val(f, 'amount'), invoice.currency),
                    appliedOn: val(f, 'day'),
                  }),
                'Customer credit applied.'
              );
            }}
          >
            <h2>Apply customer credit · {invoice.number}</h2>
            <div className="wf-fields">
              <label>
                Credit
                <select name="credit">
                  {h.credits
                    .filter((c) => c.clientId === invoice.clientId && c.currency === invoice.currency)
                    .map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.kind} · {amount(c.availableMinor, c.currency)}
                      </option>
                    ))}
                </select>
              </label>
              <label>
                Credit amount
                <input required name="amount" type="number" min=".01" step="any" />
              </label>
              <label>
                Applied on
                <input required name="day" type="date" defaultValue={h.today} />
              </label>
            </div>
            <button>Apply credit</button>
          </form>
        )}
      {h.clients.some((c) => c.canCreate) && (
        <form
          className="wf-card"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            void run(async () => {
              await mutate('issueFinancialInvoice', 'FinancialIssue', {
                clientId: client,
                jobId: source === 'job' ? job : undefined,
                issuedOn: val(f, 'issued'),
                dueOn: val(f, 'due'),
                currency: h.currency,
                allowPartial: f.has('partial'),
                allowCard: f.has('card'),
                allowAch: f.has('ach'),
                discountMinor: val(f, 'discount') ? minor(val(f, 'discount'), h.currency) : '0',
                lines:
                  source === 'manual'
                    ? lines.map((l) => ({
                        description: l.description,
                        quantity: l.quantity,
                        unitPriceMinor: minor(l.price, h.currency),
                        taxable: l.taxable,
                      }))
                    : undefined,
              });
              setLines([{ description: '', quantity: '1', price: '', taxable: false }]);
            }, 'Invoice issued.');
          }}
        >
          <h2>New invoice</h2>
          <div className="wf-fields">
            <label>
              Customer
              <select
                required
                value={client}
                onChange={(e) => {
                  setClient(e.target.value);
                  setJob('');
                }}
              >
                {h.clients
                  .filter((x) => x.canCreate)
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              Invoice source
              <select value={source} onChange={(e) => setSource(e.target.value)}>
                <option value="manual">Standalone invoice</option>
                <option value="job">Current job line items</option>
              </select>
            </label>
            {source === 'job' && (
              <label>
                Job
                <select value={job} onChange={(e) => setJob(e.target.value)} required>
                  <option value="">Choose a job</option>
                  {h.jobs
                    .filter((j) => j.canCreate && j.clientId === client)
                    .map((j) => (
                      <option key={j.id} value={j.id}>
                        {j.title}
                      </option>
                    ))}
                </select>
              </label>
            )}
          </div>
          {source === 'manual' && (
            <>
              {lines.map((l, n) => (
                <div className="wf-fields" key={n}>
                  <label>
                    Item description
                    <input
                      required
                      value={l.description}
                      onChange={(e) =>
                        setLines(lines.map((x, k) => (k === n ? { ...x, description: e.target.value } : x)))
                      }
                    />
                  </label>
                  <label>
                    Quantity
                    <input
                      required
                      type="number"
                      step=".0001"
                      min=".0001"
                      value={l.quantity}
                      onChange={(e) =>
                        setLines(lines.map((x, k) => (k === n ? { ...x, quantity: e.target.value } : x)))
                      }
                    />
                  </label>
                  <label>
                    Unit price ({h.currency})
                    <input
                      required
                      type="number"
                      step="any"
                      min="0"
                      value={l.price}
                      onChange={(e) =>
                        setLines(lines.map((x, k) => (k === n ? { ...x, price: e.target.value } : x)))
                      }
                    />
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={l.taxable}
                      onChange={(e) =>
                        setLines(lines.map((x, k) => (k === n ? { ...x, taxable: e.target.checked } : x)))
                      }
                    />{' '}
                    Taxable
                  </label>
                  {lines.length > 1 && (
                    <button type="button" onClick={() => setLines(lines.filter((_, k) => k !== n))}>
                      Remove item
                    </button>
                  )}
                </div>
              ))}
              <button
                type="button"
                onClick={() =>
                  setLines([...lines, { description: '', quantity: '1', price: '', taxable: false }])
                }
              >
                Add line
              </button>
            </>
          )}
          <div className="wf-fields">
            <label>
              Issue date
              <input name="issued" defaultValue={h.today} type="date" required />
            </label>
            <label>
              Due date
              <input name="due" defaultValue={h.today} type="date" required />
            </label>
            <label>
              Invoice discount ({h.currency})<input name="discount" type="number" step="any" min="0" />
            </label>
          </div>
          <div className="wf-fields">
            <label>
              <input name="card" type="checkbox" defaultChecked /> Allow card payment
            </label>
            <label>
              <input name="ach" type="checkbox" /> Allow ACH
            </label>
            <label>
              <input name="partial" type="checkbox" /> Allow customer partial payments
            </label>
          </div>
          <button>Issue invoice</button>
        </form>
      )}
      {h.clients.some((c) => c.canDeposit) && (
        <form
          className="wf-card"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            void run(
              () =>
                mutate('recordFinancialDeposit', 'FinancialDeposit', {
                  clientId: val(f, 'client'),
                  method: val(f, 'method'),
                  currency: h.currency,
                  receivedOn: val(f, 'day'),
                  amountMinor: minor(val(f, 'amount'), h.currency),
                  reference: val(f, 'reference'),
                }),
              'Deposit recorded.'
            );
          }}
        >
          <h2>Customer deposit</h2>
          <div className="wf-fields">
            <label>
              Billing customer
              <select name="client">
                {h.clients
                  .filter((c) => c.canDeposit)
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              Amount received
              <input required type="number" min=".01" step="any" name="amount" />
            </label>
            <label>
              Received on
              <input type="date" required name="day" defaultValue={h.today} />
            </label>
            <label>
              Receipt method
              <select name="method">
                <option value="cash">Cash</option>
                <option value="check">Check</option>
                <option value="bank_transfer">Bank transfer</option>
              </select>
            </label>
            <label>
              Reference
              <input name="reference" />
            </label>
          </div>
          <button>Record customer deposit</button>
        </form>
      )}
    </>
  );
}
function Statements({ h, revision }: { h: Home; revision: number }) {
  const [key, setKey] = useState(h.clients.find((c) => c.canStatement)?.id ?? ''),
    [statement, setStatement] = useState<Statement>(),
    [trial, setTrial] = useState<{ currency: string; debitsMinor: string; creditsMinor: string }[]>(),
    [err, setErr] = useState('');
  useEffect(() => {
    let active = true;
    setErr('');
    setStatement(undefined);
    if (key)
      graph<{ financialStatement: Statement }>(
        'query($id:ID!,$c:String!){financialStatement(clientId:$id,currency:$c)}',
        { id: key, c: h.currency }
      )
        .then((r) => {
          if (active) setStatement(r.financialStatement);
        })
        .catch((e) => {
          if (active) setErr(message(e));
        });
    return () => {
      active = false;
    };
  }, [key, h.currency, revision]);
  return (
    <>
      <section className="wf-card">
        <h2>Customer statement</h2>
        <label>
          Customer
          <select aria-label="Customer" value={key} onChange={(e) => setKey(e.target.value)}>
            {h.clients
              .filter((c) => c.canStatement)
              .map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
          </select>
        </label>
        <Alert>{err}</Alert>
        {statement && (
          <>
            <h3>Balance {amount(statement.balanceMinor, statement.currency)}</h3>
            <StatementExport key={key} clientId={key} today={h.today} currency={statement.currency} />
            <div className="wf-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Activity</th>
                    <th>Change</th>
                    <th>Balance</th>
                  </tr>
                </thead>
                <tbody>
                  {statement.lines.map((l) => (
                    <tr key={l.id}>
                      <td>{l.date}</td>
                      <td>{l.memo}</td>
                      <td>{amount(l.changeMinor, statement.currency)}</td>
                      <td>{amount(l.balanceMinor, statement.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>
      <section className="wf-card">
        <h2>Ledger reconciliation</h2>
        <button
          onClick={() =>
            graph<{ receivablesTrialBalance: NonNullable<typeof trial> }>('{receivablesTrialBalance}')
              .then((v) => setTrial(v.receivablesTrialBalance))
              .catch((e) => setErr(message(e)))
          }
        >
          Check trial balance
        </button>
        {trial?.map((c) => (
          <p key={c.currency}>
            {c.currency} · Debits {amount(c.debitsMinor, c.currency)} · Credits{' '}
            {amount(c.creditsMinor, c.currency)}
          </p>
        ))}
      </section>
    </>
  );
}
