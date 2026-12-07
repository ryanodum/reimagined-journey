'use client';
import { useWebLocale } from '../WebLocale';
import { useEffect, useState } from 'react';
import { graph, message } from '../../lib/staff';
import { Alert } from '../ui';
import { amount, minor, val, type Progress, type Run, type Stage } from './model';
import { useBillingMutation } from './commands';
import { BillingPicker, useBillingChoice, type BillingJob, type BillingMeta } from './billing-pages';
type Draft = { label: string; kind: string; value: string; due: string };
const initial = (): Draft[] => [
  { label: 'Milestone', kind: 'fixed', value: '', due: '' },
  { label: 'Completion', kind: 'remainder', value: '', due: '' },
];
const decode = (v: Draft[], c: string) =>
  v.map((x) => ({
    label: x.label,
    kind: x.kind,
    amountMinor: x.kind === 'fixed' ? minor(x.value, c) : undefined,
    basisPoints: x.kind === 'percentage' ? Math.round(Number(x.value) * 100) : undefined,
    dueOn: x.due || undefined,
  }));
function editorValue(s: Stage, c: string) {
  const digits =
      new Intl.NumberFormat('en', { style: 'currency', currency: c }).resolvedOptions().maximumFractionDigits ?? 2,
    n = BigInt(s.amountMinor),
    k = 10n ** BigInt(digits);
  return {
    label: s.label,
    kind: s.kind,
    value:
      s.kind === 'fixed'
        ? (n / k).toString() + (digits ? '.' + (n % k).toString().padStart(digits, '0') : '')
        : s.kind === 'percentage'
          ? String((s.basisPoints ?? 0) / 100)
          : '',
    due: s.dueOn ?? '',
  };
}
function Stages({ rows, set, currency }: { rows: Draft[]; set: (r: Draft[]) => void; currency: string }) {
  const { t, locale } = useWebLocale();
  const change = (n: number, key: keyof Draft, value: string) =>
    set(rows.map((x, k) => (k === n ? { ...x, [key]: value } : x)));
  return (
    <>
      {rows.map((r, n) => (
        <div className="wf-fields" key={n}>
          <label>
            {t('Stage name')}
            <input required value={r.label} onChange={(e) => change(n, 'label', e.target.value)} />
          </label>
          <label>
            {t('Calculation')}
            <select value={r.kind} onChange={(e) => change(n, 'kind', e.target.value)}>
              <option value="fixed">{t('Fixed amount')}</option>
              <option value="percentage">{t('Percent of approved scope')}</option>
              <option value="remainder">{t('Remaining balance')}</option>
            </select>
          </label>
          {r.kind !== 'remainder' && (
            <label>
              {r.kind === 'fixed' ? t('Amount (') + currency + ')' : t('Percent')}
              <input
                required
                type="number"
                step="any"
                min=".01"
                value={r.value}
                onChange={(e) => change(n, 'value', e.target.value)}
              />
            </label>
          )}
          <label>
            {t('Due date')}
            <input type="date" value={r.due} onChange={(e) => change(n, 'due', e.target.value)} />
          </label>
          <button type="button" onClick={() => set(rows.filter((_, k) => k !== n))}>
            {t('Remove stage')}
          </button>
        </div>
      ))}
      <button
        type="button"
        onClick={() => {
          const row = { label: '', kind: 'fixed', value: '', due: '' };
          set(rows.at(-1)?.kind === 'remainder' ? [...rows.slice(0, -1), row, rows.at(-1)!] : [...rows, row]);
        }}
      >
        {t('Add stage')}
      </button>
    </>
  );
}
export default function ProgressBilling({ h, run, revision }: { h: BillingMeta; run: Run; revision: number }) {
  const mutate = useBillingMutation();
  const { t, locale, systemValue } = useWebLocale();
  const jobs = useBillingChoice<BillingJob>({ kind: 'jobs', purpose: 'progress' }, revision);
  const key = jobs.id,
    job = jobs.selected;
  const [snap, setSnap] = useState<Progress>(),
    [err, setErr] = useState(''),
    [rows, setRows] = useState<Draft[]>(initial),
    [editStages, setEditStages] = useState(false);
  useEffect(() => {
    let live = true;
    setErr('');
    setSnap(undefined);
    if (key)
      graph<{ financialProgress: Progress }>('query($j:ID!){financialProgress(jobId:$j)}', { j: key })
        .then((v) => {
          if (live) {
            setSnap(v.financialProgress);
            const p = v.financialProgress.schedule;
            setRows(
              p
                ? p.stages.filter((s) => s.status === 'scheduled').map((s) => editorValue(s, p.currency))
                : initial()
            );
            setEditStages(false);
          }
        })
        .catch((e) => {
          if (live) setErr(message(e));
        });
    return () => {
      live = false;
    };
  }, [key, revision]);
  const plan = snap?.schedule;
  return (
    <>
      <section className="wf-card">
        <h2>{t('Project installments')}</h2>
        <BillingPicker choice={jobs} label={t('One-off job')} format={(j) => j.title} />
        {jobs.page.data && !jobs.items.length && <p>{t('No one-off jobs are visible.')}</p>}
        <Alert>{err}</Alert>
        {plan && (
          <>
            <h3>
              {t('Approved scope ')}
              {amount(plan.totalMinor, plan.currency)}
            </h3>
            <div className="wf-scroll">
              <table>
                <thead>
                  <tr>
                    <th>{t('Installment')}</th>
                    <th>{t('Amount')}</th>
                    <th>{t('Due')}</th>
                    <th>{t('Status')}</th>
                    <th>{t('Invoice')}</th>
                  </tr>
                </thead>
                <tbody>
                  {plan.stages.map((s, n) => (
                    <tr key={s.id}>
                      <td>{s.label}</td>
                      <td>{amount(s.amountMinor, plan.currency)}</td>
                      <td>{s.dueOn ?? t('On issue')}</td>
                      <td>{systemValue(s.status)}</td>
                      <td>
                        {s.issuedAt ? (
                          s.number
                        ) : job?.canSchedule && plan.stages.slice(0, n).every((x) => x.issuedAt) ? (
                          <button
                            onClick={() =>
                              void run(
                                () =>
                                  mutate('issueFinancialStage', 'FinancialIssueStage', {
                                    jobId: key,
                                    stageId: s.id,
                                    issuedOn: h.today,
                                  }),
                                t('Installment issued.')
                              )
                            }
                          >
                            {s.status === 'replacement ready'
                              ? t('Issue replacement installment')
                              : t('Issue installment')}
                          </button>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <h3>{t('Scope history')}</h3>
            <ul>
              {plan.history.map((x) => (
                <li key={x.version}>
                  {x.reason} · {amount(x.totalMinor, plan.currency)} ·{' '}
                  {new Date(x.approvedAt).toLocaleDateString(locale)}
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
      {job?.canDeposit && !plan && (
        <form
          className="wf-card"
          onSubmit={(e) => {
            e.preventDefault();
            const form = e.currentTarget;
            const f = new FormData(form);
            void run(
              async () => {
                await mutate('recordFinancialDeposit', 'FinancialDeposit', {
                  clientId: job.clientId,
                  jobId: key,
                  currency: job.currency,
                  receivedOn: val(f, 'received'),
                  amountMinor: minor(val(f, 'amount'), job.currency),
                  method: val(f, 'method'),
                  reference: val(f, 'reference'),
                });
                form.reset();
              },
              t('Deposit recorded.')
            );
          }}
        >
          <h2>{t('Record a collected deposit')}</h2>
          <div className="wf-fields">
            <label>
              {t('Amount (')}
              {job.currency})<input name="amount" required type="number" step="any" min=".01" />
            </label>
            <label>
              {t('Received on')}
              <input name="received" type="date" defaultValue={h.today} required />
            </label>
            <label>
              {t('How it was paid')}
              <select name="method">
                <option value="cash">{t('Cash')}</option>
                <option value="check">{t('Check')}</option>
                <option value="bank_transfer">{t('Bank transfer')}</option>
                <option value="other">{t('Other')}</option>
              </select>
            </label>
            <label>
              {t('Receipt reference')}
              <input name="reference" />
            </label>
          </div>
          <button>{t('Record deposit')}</button>
        </form>
      )}
      {job?.canSchedule && snap && !plan && (
        <form
          className="wf-card"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            void run(
              () =>
                mutate('createFinancialProgress', 'FinancialCreatePlan', {
                  jobId: key,
                  issuedOn: val(f, 'issued'),
                  depositCreditId: val(f, 'credit') || undefined,
                  stages: decode(rows, job.currency),
                }),
              t('Progress schedule created.')
            );
          }}
        >
          <h2>{t('Create a payment schedule')}</h2>
          <div className="wf-fields">
            <label>
              {t('Opening date')}
              <input type="date" name="issued" required defaultValue={h.today} />
            </label>
            <label>
              {t('Apply a collected deposit')}
              <select name="credit">
                <option value="">{t('No deposit')}</option>
                {snap.credits.map((c) => (
                  <option key={c.id} value={c.id}>
                    {amount(c.remainingMinor, c.currency)} · {c.id.slice(-6)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <Stages rows={rows} set={setRows} currency={job.currency} />
          <button>{t('Create schedule')}</button>
        </form>
      )}
      {plan && job?.canSchedule && plan.stages.some((s) => s.status === 'scheduled') && (
        <form
          className="wf-card"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            void run(
              () =>
                mutate('reviseFinancialProgress', 'FinancialRevision', {
                  jobId: key,
                  expectedVersion: plan.version,
                  changeMinor: minor(val(f, 'change'), plan.currency),
                  reason: val(f, 'reason'),
                  taxable: f.has('taxable'),
                  approvedOn: val(f, 'approved'),
                  futureStages: editStages ? decode(rows, plan.currency) : undefined,
                }),
              t('Approved scope revised.')
            );
          }}
        >
          <h2>{t('Revise approved scope')}</h2>
          <div className="wf-fields">
            <label>
              {t('Price change before tax (')}
              {plan.currency})
              <input name="change" defaultValue="0" type="number" step="any" required />
            </label>
            <label>
              {t('Approved on')}
              <input name="approved" type="date" defaultValue={h.today} required />
            </label>
            <label>
              {t('Reason')}
              <input name="reason" maxLength={400} required />
            </label>
          </div>
          <label>
            <input type="checkbox" name="taxable" />
            {t(' Taxable scope change')}
          </label>
          <label>
            <input type="checkbox" checked={editStages} onChange={(e) => setEditStages(e.target.checked)} />{' '}
            {t('Edit upcoming installments')}
          </label>
          {editStages && <Stages rows={rows} set={setRows} currency={plan.currency} />}
          <button>{t('Apply scope revision')}</button>
        </form>
      )}
    </>
  );
}
