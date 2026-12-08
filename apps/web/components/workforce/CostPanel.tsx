'use client';
import { useEffect, useState } from 'react';
import { useStaffRead } from '../../lib/use-staff-read';
import { graph, message } from '../../lib/staff';
import { Alert } from '../ui';
import { amount, minor, mutate, today, val, type Action, type Home, type Margin } from './model';
export default function CostPanel({
  home,
  action,
  revision,
}: {
  home: Home;
  action: Action;
  revision: number;
}) {
  const [jobId, setJob] = useState(home.jobs[0]?.id ?? ''),
    [date, setDate] = useState(today()),
    [scope, setScope] = useState('job'),
    [warning, setWarning] = useState('');
  const job = home.jobs.find((j) => j.id === jobId);
  const currency = useStaffRead<string>('query($id:ID!){result:workJobCurrency(jobId:$id)}',{id:jobId},revision,!!job)?.data;
  return (
    <>
      <section className="wf-card">
        <h2>Job profitability</h2>
        <div className="wf-fields">
          <label>
            Job
            <select value={jobId} onChange={(e) => setJob(e.target.value)}>
              {home.jobs.map((j) => (
                <option key={j.id} value={j.id}>
                  {j.title}
                </option>
              ))}
            </select>
          </label>
          <label>
            As of
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
        </div>
        {job?.canCost && currency && <JobProfitability key={jobId} jobId={jobId} recurring={job.kind==='recurring'} currency={currency} date={date} revision={revision}/>}
      </section>
      <div className="wf-grid">
        {home.canExpense && job && currency && (
          <form
            className="wf-card"
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              void action(async () => {
                const v = await mutate<{ warning: string | null }>('recordJobExpense', 'WorkExpenseInput', {
                  workerId: val(f, 'worker'),
                  jobId,
                  categoryId: val(f, 'category'),
                  currency, amountMinor: minor(val(f, 'amount'), currency),
                  title: val(f, 'title'),
                  supplier: val(f, 'supplier') || undefined,
                  receiptReference: val(f, 'receipt') || undefined,
                  expenseOn: val(f, 'day'),
                  reimbursable: f.has('reimbursable'),
                });
                setWarning(v.warning ?? '');
              }, 'Expense posted.');
            }}
          >
            <h2>Record expense</h2>
            <label>
              Expense description
              <input name="title" maxLength={300} required />
            </label>
            <label>
              Amount ({currency})<input name="amount" type="number" step="any" required />
            </label>
            <label>
              Expense category
              <select name="category" required>
                <option value="">Choose a category</option>
                {home.expenses.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Worker
              <select name="worker" defaultValue={home.viewerId}>
                {home.members.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Purchase date
              <input name="day" type="date" required defaultValue={date} />
            </label>
            <label>
              Supplier
              <input name="supplier" />
            </label>
            <label>
              Receipt reference
              <input name="receipt" maxLength={200} />
            </label>
            <label>
              <input type="checkbox" name="reimbursable" /> Reimburse employee
            </label>
            <button>Record expense</button>
            {warning && <Alert>{warning}</Alert>}
          </form>
        )}
        {home.canExpenseCategory && (
          <form
            className="wf-card"
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              void action(
                () =>
                  mutate('saveExpenseCategory', 'WorkExpenseCategory', {
                    code: val(f, 'code'),
                    name: val(f, 'name'),
                  }),
                'Expense category saved.'
              );
            }}
          >
            <h2>New expense category</h2>
            <label>
              Name
              <input name="name" required />
            </label>
            <label>
              Accounting code
              <input name="code" required />
            </label>
            <button>Add category</button>
          </form>
        )}
        {home.canSetThresholds && (
          <form
            className="wf-card"
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget),
                v = val(f, 'margin');
              void action(
                () =>
                  mutate('setWorkProfitThreshold', 'WorkThresholdInput', {
                    scope,
                    jobId: scope === 'job' ? jobId : undefined,
                    jobType: scope === 'job_type' ? job?.jobType : undefined,
                    marginBps: v ? Math.round(Number(v) * 100) : null,
                  }),
                v ? 'Threshold saved.' : 'Threshold removed.'
              );
            }}
          >
            <h2>Profit threshold</h2>
            <label>
              Applies to
              <select value={scope} onChange={(e) => setScope(e.target.value)}>
                <option value="job">This job</option>
                <option value="job_type">Job type · {job?.jobType}</option>
                <option value="account">Account</option>
              </select>
            </label>
            <label>
              Minimum margin (%)
              <input type="number" name="margin" step=".01" min="-1000" max="100" />
            </label>
            <p>Leave the margin empty to remove this override.</p>
            <button>Save threshold</button>
            <button
              type="button"
              onClick={() =>
                void action(
                  () => mutate('runWorkProfitDigest', 'WorkDigestInput', { asOf: date }),
                  'Daily digest evaluated.'
                )
              }
            >
              Evaluate daily digest
            </button>
          </form>
        )}
      </div>
    </>
  );
}

export function JobProfitability({
  jobId,
  recurring,
  currency,
  date,
  revision,
  invoiced = false,
}: {
  jobId: string;
  recurring: boolean;
  currency: string;
  date: string;
  revision: number;
  invoiced?: boolean;
}) {
  const [window, setWindow] = useState('rolling_30d'),
    [margin, setMargin] = useState<Margin>(),
    [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    setMargin(undefined);
    setError('');
    if (date)
      graph<{ workforceJobMargin: Margin }>(
        'query($j:ID!,$d:String!,$window:ProfitWindow!,$invoiced:Boolean!){workforceJobMargin(jobId:$j,asOf:$d,window:$window,invoiced:$invoiced){asOf estimatedRevenueMinor postedCostMinor revenueMinor materialMinor laborMinor expensesMinor profitMinor marginBps thresholdBps below}}',
        { j: jobId, d: date, window, invoiced },
      )
        .then((r) => {
          if (live) setMargin(r.workforceJobMargin);
        })
        .catch((e) => {
          if (live) setError(message(e));
        });
    return () => {
      live = false;
    };
  }, [jobId, window, invoiced, date, revision]);
  return (
    <div>
      {recurring && (
        <label>
          Profitability period
          <select value={window} onChange={(e) => setWindow(e.target.value)}>
            <option value="rolling_30d">Rolling 30 days</option>
            <option value="lifetime">Lifetime</option>
          </select>
        </label>
      )}
      <Alert>{error}</Alert>
      {margin && (
        <>
          <dl className="wf-kpis">
            {[
              ...(!recurring && margin.estimatedRevenueMinor != null ? [
                ['Estimated revenue', margin.estimatedRevenueMinor],
                ['Recorded cost to date', margin.postedCostMinor ?? '0'],
              ] : []),
              [invoiced ? 'Invoiced revenue' : 'Revenue', margin.revenueMinor],
              [margin.estimatedRevenueMinor!=null ? 'Estimated materials' : 'Materials', margin.materialMinor],
              ['Labor at historical rates', margin.laborMinor],
              ['Expenses', margin.expensesMinor],
              ...(margin.estimatedRevenueMinor == null ? [['Gross profit', margin.profitMinor]] : []),
            ].map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{amount(v, currency)}</dd>
              </div>
            ))}
          </dl>
          <p>
            Gross margin{' '}
            {margin.marginBps == null ? 'unavailable' : (margin.marginBps / 100).toFixed(2) + '%'}
            {margin.thresholdBps != null && (
              <span
                className="ops-pill"
                data-tone={margin.marginBps == null ? 'neutral' : margin.below ? 'attention' : 'done'}
              >
                {margin.marginBps == null
                  ? 'No revenue to evaluate against'
                  : margin.below
                    ? 'Below'
                    : 'At or above'}{' '}
                {margin.thresholdBps / 100}% threshold
              </span>
            )}
          </p>
        </>
      )}
    </div>
  );
}
