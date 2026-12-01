'use client';
import '../operations.css';
import { useWebLocale } from '../WebLocale';
import { InvoiceTaxSelect } from '../TaxSettings';
import Link from 'next/link';
import { PaymentReceipts } from './PaymentReceipts';
import { recordedPaymentMethods } from '../../../../packages/contracts/src/recorded-payments';
import { useCallback, useEffect, useRef, useState } from 'react';
import { graph, message } from '../../lib/staff';
import { Alert, Feedback } from '../ui';
import '../workforce/workforce.css';
import './billing.css';
import ProgressBilling from './ProgressBilling';
import StatementExport from './StatementExport';
import InvoiceHistory from './InvoiceHistory';
import InvoiceBatches from './InvoiceBatches';
import { amount, minor, mutate, val, type Home, type Run, type Statement } from './model';
export default function Billing() {
  const { t } = useWebLocale();
  const [home, setHome] = useState<Home>(),
    [section, setSection] = useState('Invoices'),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [ok, setOk] = useState(''),
    [rev, setRev] = useState(0);
  const reload = useCallback(
    async () =>
      setHome((await graph<{ financialWorkspace: Home }>('{financialWorkspace}')).financialWorkspace),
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
    <section className="wf-page ops-billing">
      <header>
        <h1>{t(section === 'Invoices' ? 'Invoices' : 'Billing')}</h1>
        {section === 'Invoices' && home?.clients.some((c) => c.canCreate) && (
          <a className="fw-button" href="#new-invoice">
            {t('New invoice')}
          </a>
        )}
      </header>
      <Alert>{error}</Alert>
      <Feedback>{ok}</Feedback>
      {!home && !error && <p role="status">{t('Loading billing…')}</p>}
      {home && (
        <>
          <nav className="wf-tabs" aria-label={t('Billing sections')}>
            <a href="/financial-services">{t('Financial services')}</a>
            <a href="/billing/payouts">{t('Payouts')}</a>
            <a href="/invoice-content">{t('Invoice attachments')}</a>
            <a href="/invoice-delivery">{t('Delivery and payment terms')}</a>
            {['Invoices', 'Progress billing', 'Statements', 'Batches'].map((s) => (
              <button key={s} aria-current={section === s ? 'page' : undefined} onClick={() => setSection(s)}>
                {t(s)}
              </button>
            ))}
          </nav>
          <fieldset className="wf-body" disabled={busy}>
            {section === 'Batches' ? (
              <InvoiceBatches h={home} />
            ) : section === 'Invoices' ? (
              <Invoices h={home} run={run} revision={rev} />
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
function Invoices({ h, run, revision }: { h: Home; run: Run; revision: number }) {
  const { t, systemValue } = useWebLocale();
  const paymentRequest = useRef<{ id: string; fingerprint: string } | null>(null);
  const [source, setSource] = useState('manual'),
    [client, setClient] = useState(h.clients.find((x) => x.canCreate)?.id ?? ''),
    [job, setJob] = useState(''),
    [selected, setSelected] = useState(''),
    [search, setSearch] = useState(''),
    [filter, setFilter] = useState('all');
  const [lines, setLines] = useState([{ description: '', quantity: '1', price: '', taxable: false }]);
  const clients = new Map(h.clients.map((c) => [c.id, c.name]));
  const filtered = h.invoices.filter(
    (i) =>
      (filter === 'all' || (filter === 'past due' ? i.pastDue : i.state === filter)) &&
      (i.number + ' ' + (clients.get(i.clientId) ?? '')).toLowerCase().includes(search.toLowerCase())
  );
  const invoice = filtered.find((i) => i.id === selected) ?? filtered[0];
  const unbilled = h.jobs.filter((j) => j.canCreate && j.status === 'requires_invoicing');
  const metrics = [
    { label: 'Overdue', tone: 'late', rows: filtered.filter((i) => i.pastDue), balance: true },
    {
      label: 'Open, not yet due',
      tone: 'neutral',
      rows: filtered.filter((i) => i.state === 'issued' && !i.pastDue),
      balance: true
    },
    {
      label: 'Payments received, last 30 days',
      tone: 'done',
      rows: filtered.filter((i) => BigInt(i.recentPaidMinor ?? 0) > 0n),
      balance: false
    }
  ];
  return (
    <>
      <div className="invoice-metrics" aria-label={t('Invoice totals')}>
        {metrics.map((metric) => {
          const sums = new Map<string, bigint>();
          for (const row of metric.rows)
            sums.set(
              row.currency,
              (sums.get(row.currency) ?? 0n) +
                BigInt(metric.balance ? row.outstandingMinor : (row.recentPaidMinor ?? 0))
            );
          if (!sums.size) sums.set(h.currency, 0n);
          return (
            <section key={metric.label}>
              <strong>
                <i className="metric-dot" data-tone={metric.tone} />
                {t(metric.label)}
              </strong>
              <b>
                {Array.from(sums, ([currency, sum]) => (
                  <span key={currency}>{amount(sum.toString(), currency)}</span>
                ))}
              </b>
              <small>
                {metric.rows.length} {t(metric.rows.length === 1 ? 'invoice' : 'invoices')}
              </small>
            </section>
          );
        })}
      </div>
      {unbilled.length > 0 && (
        <div className="ops-banner">
          <strong>
            {unbilled.length}{' '}
            {t(unbilled.length === 1 ? 'job is ready to invoice' : 'jobs are ready to invoice')}
          </strong>
          <a
            href="#new-invoice"
            onClick={() => {
              setSource('job');
              setClient(unbilled[0].clientId);
              setJob(unbilled[0].id);
            }}
          >
            {t('Review and bill')}
          </a>
        </div>
      )}
      <div className="invoice-desk">
        <section className="wf-card invoice-list">
          <h2>{t('Issued invoices')}</h2>
          <div className="wf-fields">
            <label>
              {t('Find invoice')}
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t('Invoice number or customer')}
              />
            </label>
            <label>
              {t('Status')}
              <select value={filter} onChange={(e) => setFilter(e.target.value)}>
                {['all', 'issued', 'past due', 'paid', 'written_off', 'void'].map((x) => (
                  <option value={x} key={x}>
                    {systemValue(x.replace('_', ' '))}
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
                    <th>{t('Invoice')}</th>
                    <th>{t('Customer')}</th>
                    <th>{t('Amount')}</th>
                    <th>{t('Outstanding')}</th>
                    <th>{t('Status')}</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((i) => (
                    <tr key={i.id} data-selected={invoice?.id === i.id}>
                      <td>
                        <button onClick={() => setSelected(i.id)}>{i.number}</button>
                      </td>
                      <td>{h.clients.find((c) => c.id === i.clientId)?.name}</td>
                      <td>{amount(i.totalMinor, i.currency)}</td>
                      <td>{amount(i.outstandingMinor, i.currency)}</td>
                      <td>
                        <span
                          className="ops-pill"
                          data-tone={i.pastDue ? 'late' : i.state === 'paid' ? 'done' : 'neutral'}
                        >
                          {i.pastDue ? t('Past due') : systemValue(i.state)}
                        </span>
                        {i.isProgress ? t(' · Progress') : ''}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p>{t('No issued invoices are visible.')}</p>
          )}
        </section>
        {invoice ? (
          <aside className="wf-card invoice-focus" aria-label={t('Selected invoice')}>
            <small>
              {t('Invoice')} {invoice.number}
            </small>
            <h2>{amount(invoice.totalMinor, invoice.currency)}</h2>
            <strong>{clients.get(invoice.clientId)}</strong>
            <dl>
              <dt>{t('Due')}</dt>
              <dd>{invoice.dueOn}</dd>
              <dt>{t('Outstanding')}</dt>
              <dd>{amount(invoice.outstandingMinor, invoice.currency)}</dd>
            </dl>
            <InvoiceHistory key={invoice.id} invoice={invoice} today={h.today} run={run} />
            <PaymentReceipts invoice={invoice.id} refresh={revision} />
            <Link href={'/invoices/' + invoice.id + '/tax'}>{t('Invoice tax details')}</Link>
          </aside>
        ) : (
          <aside className="wf-card">
            <h2>{t('Invoice details')}</h2>
            <p>{t('No invoices match the current filters.')}</p>
          </aside>
        )}
      </div>
      <Link href="/settings/taxes">{t('Tax settings')}</Link>
      {invoice?.state === 'issued' && invoice.canRecord && (
        <form
          className="wf-card"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            void run(async () => {
              const input = {
                invoiceId: invoice.id,
                amountMinor: minor(val(f, 'amount'), invoice.currency),
                tipMinor: val(f, 'tip') ? minor(val(f, 'tip'), invoice.currency) : '0',
                method: val(f, 'method'),
                receivedOn: val(f, 'day'),
                reference: val(f, 'reference')
              };
              const fingerprint = JSON.stringify(input);
              if (paymentRequest.current?.fingerprint !== fingerprint)
                paymentRequest.current = { id: crypto.randomUUID(), fingerprint };
              const result = await mutate('recordExternalPayment', 'FinancialRecordPayment', {
                ...input,
                commandId: paymentRequest.current.id
              });
              paymentRequest.current = null;
              return result;
            }, t('Payment recorded.'));
          }}
        >
          <h2>
            {t('Record a received payment · ')}
            {invoice.number}
          </h2>
          <div className="wf-fields">
            <label>
              {t('Amount received')}
              <input required type="number" step="any" min="0" name="amount" />
            </label>
            <label>
              {t('Tip')}
              <input type="number" step="any" min="0" name="tip" />
            </label>
            <label>
              {t('Payment method')}
              <select name="method">
                {Object.entries(recordedPaymentMethods).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('Received on')}
              <input name="day" type="date" required defaultValue={h.today} />
            </label>
            <label>
              {t('Reference')}
              <input name="reference" />
            </label>
          </div>
          <button>{t('Record payment')}</button>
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
                    appliedOn: val(f, 'day')
                  }),
                t('Customer credit applied.')
              );
            }}
          >
            <h2>
              {t('Apply customer credit · ')}
              {invoice.number}
            </h2>
            <div className="wf-fields">
              <label>
                {t('Credit')}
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
                {t('Credit amount')}
                <input required name="amount" type="number" min=".01" step="any" />
              </label>
              <label>
                {t('Applied on')}
                <input required name="day" type="date" defaultValue={h.today} />
              </label>
            </div>
            <button>{t('Apply credit')}</button>
          </form>
        )}
      {h.clients.some((c) => c.canCreate) && (
        <form
          id="new-invoice"
          className="wf-card"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            void run(async () => {
              await mutate('issueFinancialInvoice', 'FinancialIssue', {
                clientId: client,
                jobId: source === 'job' ? job : undefined,
                issuedOn: val(f, 'issued'),
                dueOn: val(f, 'due') || undefined,
                taxProfileId: val(f, 'taxProfile') || undefined,
                term:
                  val(f, 'term') === 'month_end'
                    ? { mode: 'month_end' }
                    : val(f, 'term')
                      ? { mode: 'net', days: Number(val(f, 'term')) }
                      : undefined,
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
                        taxable: l.taxable
                      }))
                    : undefined
              });
              setLines([{ description: '', quantity: '1', price: '', taxable: false }]);
            }, t('Invoice issued.'));
          }}
        >
          <h2>{t('New invoice')}</h2>
          <div className="wf-fields">
            <label>
              {t('Customer')}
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
            <InvoiceTaxSelect />
            <label>
              {t('Invoice source')}
              <select value={source} onChange={(e) => setSource(e.target.value)}>
                <option value="manual">{t('Standalone invoice')}</option>
                <option value="job">{t('Current job line items')}</option>
              </select>
            </label>
            {source === 'job' && (
              <label>
                {t('Job')}
                <select value={job} onChange={(e) => setJob(e.target.value)} required>
                  <option value="">{t('Choose a job')}</option>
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
                    {t('Item description')}
                    <input
                      required
                      value={l.description}
                      onChange={(e) =>
                        setLines(lines.map((x, k) => (k === n ? { ...x, description: e.target.value } : x)))
                      }
                    />
                  </label>
                  <label>
                    {t('Quantity')}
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
                    {t('Unit price (')}
                    {h.currency})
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
                    {t('Taxable')}
                  </label>
                  {lines.length > 1 && (
                    <button type="button" onClick={() => setLines(lines.filter((_, k) => k !== n))}>
                      {t('Remove item')}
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
                {t('Add line')}
              </button>
            </>
          )}
          <div className="wf-fields">
            <label>
              {t('Issue date')}
              <input name="issued" defaultValue={h.today} type="date" required />
            </label>
            <label>
              {t('Payment term')}
              <select name="term" defaultValue="">
                <option value="">{t('Use client default')}</option>
                <option value="0">{t('Due on receipt')}</option>
                {[7, 15, 30, 45, 60].map((days) => (
                  <option key={days} value={days}>
                    {t('Net ')}
                    {days}
                  </option>
                ))}
                <option value="month_end">{t('End of month')}</option>
              </select>
            </label>
            <label>
              {t('Due date')}
              <input name="due" type="date" aria-describedby="invoice-term-hint" />
              <small id="invoice-term-hint">{t('Leave blank to apply the customer’s payment terms.')}</small>
            </label>
            <label>
              {t('Invoice discount (')}
              {h.currency})<input name="discount" type="number" step="any" min="0" />
            </label>
          </div>
          <div className="wf-fields">
            <label>
              <input name="card" type="checkbox" defaultChecked />
              {t(' Allow card payment')}
            </label>
            <label>
              <input name="ach" type="checkbox" />
              {t(' Allow ACH')}
            </label>
            <label>
              <input name="partial" type="checkbox" />
              {t(' Allow customer partial payments')}
            </label>
          </div>
          <button>{t('Issue invoice')}</button>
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
                  reference: val(f, 'reference')
                }),
              t('Deposit recorded.')
            );
          }}
        >
          <h2>{t('Customer deposit')}</h2>
          <div className="wf-fields">
            <label>
              {t('Billing customer')}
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
              {t('Amount received')}
              <input required type="number" min=".01" step="any" name="amount" />
            </label>
            <label>
              {t('Received on')}
              <input type="date" required name="day" defaultValue={h.today} />
            </label>
            <label>
              {t('Receipt method')}
              <select name="method">
                <option value="cash">{t('Cash')}</option>
                <option value="check">{t('Check')}</option>
                <option value="bank_transfer">{t('Bank transfer')}</option>
              </select>
            </label>
            <label>
              {t('Reference')}
              <input name="reference" />
            </label>
          </div>
          <button>{t('Record customer deposit')}</button>
        </form>
      )}
    </>
  );
}
function Statements({ h, revision }: { h: Home; revision: number }) {
  const { t } = useWebLocale();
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
        <h2>{t('Customer statement')}</h2>
        <label>
          {t('Customer')}
          <select aria-label={t('Customer')} value={key} onChange={(e) => setKey(e.target.value)}>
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
            <h3>
              {t('Balance ')}
              {amount(statement.balanceMinor, statement.currency)}
            </h3>
            <StatementExport key={key} clientId={key} today={h.today} currency={statement.currency} />
            <div className="wf-scroll">
              <table>
                <thead>
                  <tr>
                    <th>{t('Date')}</th>
                    <th>{t('Activity')}</th>
                    <th>{t('Change')}</th>
                    <th>{t('Balance')}</th>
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
        <h2>{t('Ledger reconciliation')}</h2>
        <button
          onClick={() =>
            graph<{ receivablesTrialBalance: NonNullable<typeof trial> }>('{receivablesTrialBalance}')
              .then((v) => setTrial(v.receivablesTrialBalance))
              .catch((e) => setErr(message(e)))
          }
        >
          {t('Check trial balance')}
        </button>
        {trial?.map((c) => (
          <p key={c.currency}>
            {c.currency}
            {t(' · Debits ')}
            {amount(c.debitsMinor, c.currency)}
            {t(' · Credits')} {amount(c.creditsMinor, c.currency)}
          </p>
        ))}
      </section>
    </>
  );
}
