'use client';
import { useEffect, useState } from 'react';
import { graph, message } from '../../lib/staff';
import { useWebLocale } from '../WebLocale';
import { Alert } from '../ui';
import { amount, mutate, num, today, val, type Home, type Action, type Summary } from './model';
export default function PayrollPanel({
  home,
  action,
  revision,
}: {
  home: Home;
  action: Action;
  revision: number;
}) {
  const { t } = useWebLocale();
  const [period, setPeriod] = useState(home.periods[0]?.id ?? ''),
    [summary, setSummary] = useState<Summary>(),
    [error, setError] = useState(''),
    [cadence, setCadence] = useState('weekly'),
    [tip, setTip] = useState('');
  useEffect(() => {
    let active = true;
    setSummary(undefined);
    setError('');
    if (period)
      graph<{ workforcePayroll: Summary }>('query($p:ID!){workforcePayroll(periodId:$p)}', { p: period })
        .then((r) => {
          if (active) setSummary(r.workforcePayroll);
        })
        .catch((e) => {
          if (active) setError(message(e));
        });
    return () => {
      active = false;
    };
  }, [period, revision]);
  const selection = home.tips.find((x) => x.id + '-' + x.jobId === tip),
    job = home.jobs.find((j) => j.id === selection?.jobId);
  return (
    <>
      <section className="wf-card">
        <h2>Pay period</h2>
        <label>
          Period
          <select value={period} onChange={(e) => setPeriod(e.target.value)}>
            <option value="">Select a period</option>
            {home.periods.map((p) => (
              <option key={p.id} value={p.id}>
                {p.start} – {p.end} · {p.status}
              </option>
            ))}
          </select>
        </label>
        <Alert>{error}</Alert>
        {summary && (
          <>
            <div className="wf-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Worker</th>
                    <th>Regular</th>
                    <th>Overtime</th>
                    <th>Double time</th>
                    <th>Unpaid break</th>
                    <th>Needs approval</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.time.map((r) => (
                    <tr key={r.memberId}>
                      <td>{r.name}</td>
                      {[r.regularSeconds, r.overtimeSeconds, r.doubleSeconds, r.breakSeconds].map((s, i) => (
                        <td key={i}>{(s / 3600).toLocaleString(undefined, { maximumFractionDigits: 2 })} h</td>
                      ))}
                      <td>{r.unapproved}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {summary.extras.length > 0 && (
              <ul>
                {summary.extras.map((e) => (
                  <li key={e.memberId + e.kind}>
                    {home.members.find((m) => m.id === e.memberId)?.name} ·{' '}
                    {e.kind === 'commission' ? 'Commission' : e.kind === 'invoice_tip' ? 'Tip' : e.kind === 'tip_adjustment' ? t('Tip adjustment') : 'Reimbursement'} ·{' '}
                    {amount(e.amountMinor, home.currency)}
                  </li>
                ))}
              </ul>
            )}
            <div className="wf-actions">
              {summary.status === 'open' && (
                <button
                  onClick={() =>
                    void action(
                      () => mutate('prepareWorkPayPeriod', 'WorkPeriodAction', { periodId: period }),
                      'Pay period prepared.'
                    )
                  }
                >
                  Prepare payroll
                </button>
              )}
              {summary.status === 'approved' && home.canConfirm && (
                <button
                  onClick={() => {
                    if (
                      window.confirm(
                        'Confirm payroll has already been paid externally? This permanently locks the period, its time entries and reimbursements.'
                      )
                    )
                      void action(
                        () =>
                          mutate('confirmWorkPayrollPaid', 'WorkPayConfirmation', {
                            periodId: period,
                            confirm: true,
                          }),
                        'Payroll marked paid.'
                      );
                  }}
                >
                  Confirm payroll paid
                </button>
              )}
              {summary.status !== 'open' &&
                home.qbo.map((q) => (
                  <button
                    key={q.id}
                    onClick={() =>
                      void action(
                        async () => {
                          const result=await mutate<{commissions?:{employeeRef:string;employee:string;sourceId:string;earnedOn:string;currency:string;amountMinor:string}[]}>('exportWorkPayrollToQbo','WorkQboExport',{connectionId:q.id,periodId:period});
                          if(result.commissions?.length){
                            const cell=(v:string)=>'"'+(/^[=+@\-\t\r]/.test(v)?"'":'')+v.replaceAll('"','""')+'"';
                            const rows=result.commissions.map(e=>[e.employeeRef,e.employee,e.sourceId,e.earnedOn,'Commission',e.amountMinor,e.currency]);
                            const url=URL.createObjectURL(new Blob([[['QBO employee ID','Employee','Commission entry','Earned date','Pay type','Amount (minor units)','Currency'],...rows].map(row=>row.map(cell).join(',')).join('\r\n')],{type:'text/csv'}));
                            const link=document.createElement('a');link.href=url;link.download='payroll-commissions-'+period+'.csv';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
                          }
                        },
                        'Payroll export submitted.'
                      )
                    }
                  >
                    Export QuickBooks time and commission detail
                  </button>
                ))}
            </div>
          </>
        )}
      </section>
      <div className="wf-grid">
        <form
          className="wf-card"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            void action(async () => {
              const p = await mutate<{ id: string }>(
                'createWorkPayPeriod',
                'WorkPeriodInput',
                { start: val(f, 'start'), end: cadence === 'custom' ? val(f, 'end') : undefined, cadence },
                'id'
              );
              setPeriod(p.id);
            }, 'Period created.');
          }}
        >
          <h2>New period</h2>
          <label>
            Pay cycle
            <select value={cadence} onChange={(e) => setCadence(e.target.value)}>
              {['weekly', 'biweekly', 'semi_monthly', 'monthly', 'custom'].map((v) => (
                <option key={v} value={v}>
                  {v.replace('_', ' ')}
                </option>
              ))}
            </select>
          </label>
          <label>
            First day
            <input name="start" type="date" required defaultValue={today()} />
          </label>
          {cadence === 'custom' && (
            <label>
              Last day
              <input name="end" type="date" required />
            </label>
          )}
          <button>Create period</button>
        </form>
        {home.canSetOvertime && (
          <form
            className="wf-card"
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              void action(
                () =>
                  mutate('setWorkOvertimeRule', 'WorkOvertimeInput', {
                    effectiveOn: val(f, 'effective'),
                    weekStart: Number(val(f, 'weekday')),
                    dailyMinutes: num(f, 'daily'),
                    doubleMinutes: num(f, 'double'),
                    weeklyMinutes: num(f, 'weekly'),
                    seventhDay: f.has('seventh'),
                    seventhDoubleMinutes: num(f, 'seventhDouble'),
                  }),
                'Overtime rule saved.'
              );
            }}
          >
            <h2>Overtime rules</h2>
            <label>
              Effective date
              <input type="date" name="effective" defaultValue={today()} required />
            </label>
            <label>
              Week starts
              <select name="weekday">
                {['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map((d, i) => (
                  <option key={d} value={i + 1}>
                    {d}
                  </option>
                ))}
              </select>
            </label>
            {[
              ['Daily overtime', 'daily', 480],
              ['Daily double time', 'double', 720],
              ['Weekly overtime', 'weekly', 2400],
              ['Seventh-day double time', 'seventhDouble', 480],
            ].map(([label, name, n]) => (
              <label key={label}>
                {label} after (minutes)
                <input type="number" min="1" max="10080" name={String(name)} defaultValue={n} />
              </label>
            ))}
            <label>
              <input type="checkbox" name="seventh" /> Apply seventh consecutive day overtime
            </label>
            <button>Save overtime rule</button>
          </form>
        )}
        {home.tips.length > 0 && (
          <form
            className="wf-card"
            onSubmit={(e) => {
              e.preventDefault();
              if (!selection) return;
              const f = new FormData(e.currentTarget);
              void action(
                () =>
                  mutate('allocateWorkTip', 'WorkTipInput', {
                    paymentId: selection.id,
                    jobId: selection.jobId,
                    earnedOn: selection.date,
                    memberIds: f.getAll('recipient').map(String),
                  }),
                'Tip allocated.'
              );
            }}
          >
            <h2>Split a tip</h2>
            <label>
              Received tip
              <select required value={tip} onChange={(e) => setTip(e.target.value)}>
                <option value="">Choose a payment</option>
                {home.tips.map((v) => (
                  <option key={v.id + v.jobId} value={v.id + '-' + v.jobId}>
                    {v.date} · {home.jobs.find((j) => j.id === v.jobId)?.title} ·{' '}
                    {amount(v.amountMinor, home.currency)}
                  </option>
                ))}
              </select>
            </label>
            {home.members
              .filter((m) => job?.memberIds.includes(m.id))
              .map((m) => (
                <label key={m.id}>
                  <input type="checkbox" name="recipient" value={m.id} />
                  {m.name}
                </label>
              ))}
            <button>Split among selected workers</button>
          </form>
        )}
        {home.approvals.length > 0 && (
          <section className="wf-card">
            <h2>Reimbursements to approve</h2>
            {home.approvals.map((e) => (
              <div key={e.id}>
                {e.title} · {amount(e.amountMinor, home.currency)}{' '}
                <button
                  onClick={() =>
                    void action(
                      () => mutate('approveJobExpense', 'WorkExpenseApproval', { expenseId: e.id }),
                      'Expense approved.'
                    )
                  }
                >
                  Approve
                </button>
              </div>
            ))}
          </section>
        )}
      </div>
    </>
  );
}
