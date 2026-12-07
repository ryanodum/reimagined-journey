'use client';
import { useCallback, useEffect, useState } from 'react';
import { useWorkspace } from './WorkspaceContext';
import { graph, message } from '../lib/staff';
import { mutate, amount, minor as toMinor } from './workforce/model';
type Entry = {
  id: string;
  memberName: string;
  ruleName: string;
  jobId: string | null;
  jobName: string | null;
  invoiceId: string | null;
  invoiceNumber: string | null;
  memberId: string;
  currency: string;
  commissionAmountMinor: string;
  earnedOn: string;
  status: string;
};
type Rule = {
  id: string;
  name: string;
  mode: string;
  triggerEvent: string;
  splitMode: string;
  active: boolean;
  flatAmountMinor: string | null;
  rateBps: number | null;
  appliesToCatalogItemId: string | null;
  appliesToCategoryId: string | null;
  appliesToMemberId: string | null;
  appliesToRoleKey: string | null;
  priority: number;
  tiers: { minAmountMinor: string; maxAmountMinor: string | null; rateBps: number }[];
};
type Choice = { id: string; name: string };
type Data = {
  listCommissionEntries: Entry[];
  listCommissionRules?: Rule[];
  commissionRuleChoices?: { items: Choice[]; categories: Choice[]; members: Choice[] };
};
const minor = (value: string) => toMinor(value, 'USD');
const major = (v?: string | null) =>
  v == null ? '' : BigInt(v) / 100n + '.' + String(BigInt(v) % 100n).padStart(2, '0');
const modes = ['flat', 'percent_revenue', 'percent_gross_profit', 'tiered', 'spiff'];
export function CommissionsPanel() {
  const { role } = useWorkspace(),
    admin = ['owner', 'admin'].includes(role),
    office = admin || role === 'manager';
  const [data, setData] = useState<Data>(),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [mode, setMode] = useState('flat'),
    [selected, setSelected] = useState<Rule>();
  const [filters, filter] = useState({ from: '', to: '', status: '', member: '', job: '' });
  const [tierCount, setTierCount] = useState(1);
  const entries = (data?.listCommissionEntries ?? []).filter(
    (e) =>
      (!filters.from || e.earnedOn >= filters.from) &&
      (!filters.to || e.earnedOn <= filters.to) &&
      (!filters.status || e.status === filters.status) &&
      (!filters.member || e.memberId === filters.member) &&
      (!filters.job || e.jobId === filters.job),
  );
  const totals = new Map<string, bigint>();
  for (const e of entries)
    totals.set(e.currency, (totals.get(e.currency) ?? 0n) + BigInt(e.commissionAmountMinor));
  function download() {
    const quote = (s: string) => '"' + (/^[=+@\-\t\r]/.test(s) ? "'" : '') + s.replaceAll('"', '""') + '"';
    const lines = [
      ['Date', 'Technician', 'Rule', 'Currency', 'Commission', 'Status', 'Job', 'Invoice'],
      ...entries.map((e) => [
        e.earnedOn,
        e.memberName,
        e.ruleName,
        e.currency,
        amount(e.commissionAmountMinor, e.currency),
        e.status,
        e.jobName ?? '',
        e.invoiceNumber ?? '',
      ]),
    ];
    const url = URL.createObjectURL(
      new Blob([lines.map((row) => row.map(quote).join(',')).join('\r\n')], {
        type: 'text/csv;charset=utf-8',
      }),
    );
    const a = document.createElement('a');
    a.href = url;
    a.download = 'commissions.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  const refresh = useCallback(async () => {
    setData(
      await graph<Data>(`{listCommissionEntries{id memberId jobName invoiceNumber jobId invoiceId memberName ruleName currency commissionAmountMinor earnedOn status}
 ${office ? 'listCommissionRules{id name mode triggerEvent splitMode active flatAmountMinor rateBps appliesToCatalogItemId appliesToCategoryId appliesToMemberId appliesToRoleKey priority tiers{minAmountMinor maxAmountMinor rateBps}}' : ''} ${admin ? 'commissionRuleChoices{items{id name} categories{id name} members{id name}}' : ''}}`),
    );
  }, [admin, office]);
  useEffect(() => {
    refresh().catch((e) => setError(message(e)));
  }, [refresh]);
  async function run(op: string, type: string, input: Record<string, unknown>) {
    setError('');
    setBusy(true);
    try {
      await mutate(op, type, input, 'id');
      await refresh();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="panel">
      <h1>Technician commissions</h1>
      {error && <p role="alert">{error}</p>}
      {data && (
        <fieldset disabled={busy}>
          <section>
            <h2>Earnings</h2>
            <label>
              From{' '}
              <input
                type="date"
                value={filters.from}
                onChange={(e) => filter({ ...filters, from: e.target.value })}
              />
            </label>
            <label>
              Through{' '}
              <input
                type="date"
                value={filters.to}
                onChange={(e) => filter({ ...filters, to: e.target.value })}
              />
            </label>
            <label>
              Status{' '}
              <select value={filters.status} onChange={(e) => filter({ ...filters, status: e.target.value })}>
                <option value="">All statuses</option>
                {[...new Set(data.listCommissionEntries.map((e) => e.status))].map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </label>
            <label>
              Technician{' '}
              <select value={filters.member} onChange={(e) => filter({ ...filters, member: e.target.value })}>
                <option value="">All technicians</option>
                {[...new Map(data.listCommissionEntries.map((e) => [e.memberId, e.memberName]))].map(
                  ([id, name]) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ),
                )}
              </select>
            </label>
            <label>
              Job{' '}
              <select value={filters.job} onChange={(e) => filter({ ...filters, job: e.target.value })}>
                <option value="">All jobs</option>
                {[...new Map(data.listCommissionEntries.map((e) => [e.jobId, e.jobName]))].map(
                  ([id, name]) =>
                    id && (
                      <option key={id} value={id}>
                        {name}
                      </option>
                    ),
                )}
              </select>
            </label>
            <p>
              {entries.length} entries · Total{' '}
              {Array.from(totals, ([c, n]) => amount(String(n), c)).join(' / ') || '0'}
            </p>
            <button onClick={download}>Export filtered CSV</button>
            <table>
              <thead>
                <tr>
                  <th>Earned</th>
                  <th>Technician</th>
                  <th>Source</th>
                  <th>Rule</th>
                  <th>Amount</th>
                  <th>Status</th>
                  {admin && <th>Actions</th>}
                </tr>
              </thead>
              <tbody>
                {entries.map((e) => (
                  <tr key={e.id}>
                    <td>{e.earnedOn}</td>
                    <td>{e.memberName}</td>
                    <td>
                      {e.jobId && <a href={'/jobs/' + e.jobId}>{e.jobName}</a>}{' '}
                      {e.invoiceId && (
                        <a href={'/billing?invoice=' + e.invoiceId}>Invoice {e.invoiceNumber}</a>
                      )}
                    </td>
                    <td>{e.ruleName}</td>
                    <td>{amount(e.commissionAmountMinor, e.currency)}</td>
                    <td>{e.status}</td>
                    {admin && (
                      <td>
                        {e.status === 'pending' && (
                          <button
                            onClick={() => run('approveCommissionEntry', 'CommissionAction', { id: e.id })}
                          >
                            Approve
                          </button>
                        )}
                        {['pending', 'approved'].includes(e.status) && (
                          <button
                            onClick={() => run('voidCommissionEntry', 'CommissionAction', { id: e.id })}
                          >
                            Void
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
          {office && (
            <section>
              <h2>Commission rules</h2>
              <ul>
                {data.listCommissionRules?.map((r) => (
                  <li key={r.id}>
                    {r.name} · {r.mode.replaceAll('_', ' ')} · {r.active ? 'active' : 'archived'}
                    {admin && r.active && (
                      <>
                        <button
                          onClick={() => {
                            setSelected(r);
                            setMode(r.mode);
                            setTierCount(r.tiers.length || 1);
                          }}
                        >
                          Edit
                        </button>
                        <button
                          onClick={() => run('archiveCommissionRule', 'CommissionAction', { id: r.id })}
                        >
                          Archive
                        </button>
                      </>
                    )}
                  </li>
                ))}
              </ul>
              {admin && (
                <form
                  key={selected?.id ?? 'new'}
                  onSubmit={(e) => {
                    e.preventDefault();
                    const f = new FormData(e.currentTarget),
                      get = (k: string) => String(f.get(k) ?? '').trim();
                    const tiers =
                      mode === 'tiered'
                        ? Array.from({ length: tierCount }, (_, i) => ({
                            minAmountMinor: minor(get('min' + i)),
                            maxAmountMinor: get('max' + i) ? minor(get('max' + i)) : null,
                            rateBps: Math.round(Number(get('percent' + i)) * 100),
                          }))
                        : undefined;
                    void run('saveCommissionRule', 'CommissionRuleInput', {
                      id: selected?.id,
                      name: get('name'),
                      mode,
                      triggerEvent: get('trigger'),
                      splitMode: get('split'),
                      flatAmountMinor: ['flat', 'spiff'].includes(mode) ? minor(get('flat')) : null,
                      rateBps: mode.startsWith('percent') ? Number(get('rate')) : null,
                      appliesToCatalogItemId: get('item') || null,
                      appliesToCategoryId: get('category') || null,
                      appliesToMemberId: get('member') || null,
                      appliesToRoleKey: get('role') || null,
                      priority: Number(get('priority')),
                      tiers,
                    });
                  }}
                >
                  <label>
                    Rule name
                    <input required name="name" defaultValue={selected?.name} />
                  </label>
                  <label>
                    Mode
                    <select value={mode} onChange={(e) => setMode(e.target.value)}>
                      {modes.map((m) => (
                        <option key={m} value={m}>
                          {m.replaceAll('_', ' ')}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Earn when
                    <select name="trigger" defaultValue={selected?.triggerEvent}>
                      <option value="job_completed">Job completed</option>
                      <option value="invoice_paid">Invoice paid</option>
                    </select>
                  </label>
                  <label>
                    Recipient
                    <select name="split" defaultValue={selected?.splitMode}>
                      <option value="equal">Split equally</option>
                      <option value="assigned_only">Full amount per technician</option>
                      <option value="salesperson">Quote salesperson</option>
                    </select>
                  </label>
                  <label>
                    Catalog item
                    <select name="item" defaultValue={selected?.appliesToCatalogItemId ?? ''}>
                      <option value="">All items</option>
                      {data.commissionRuleChoices?.items.map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Category
                    <select name="category" defaultValue={selected?.appliesToCategoryId ?? ''}>
                      <option value="">All categories</option>
                      {data.commissionRuleChoices?.categories.map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Technician
                    <select name="member" defaultValue={selected?.appliesToMemberId ?? ''}>
                      <option value="">All technicians</option>
                      {data.commissionRuleChoices?.members.map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Role
                    <select name="role" defaultValue={selected?.appliesToRoleKey ?? ''}>
                      <option value="">All roles</option>
                      {['field_crew', 'senior_field_crew', 'crew_lead', 'manager', 'admin', 'owner'].map(
                        (x) => (
                          <option key={x} value={x}>
                            {x.replaceAll('_', ' ')}
                          </option>
                        ),
                      )}
                    </select>
                  </label>
                  <label>
                    Priority
                    <input required type="number" name="priority" defaultValue={selected?.priority ?? 100} />
                  </label>
                  {['flat', 'spiff'].includes(mode) && (
                    <label>
                      Amount (dollars)
                      <input
                        required
                        name="flat"
                        type="number"
                        min="0"
                        step="0.01"
                        defaultValue={major(selected?.flatAmountMinor)}
                      />
                    </label>
                  )}
                  {mode.startsWith('percent') && (
                    <label>
                      Rate (basis points)
                      <input
                        required
                        name="rate"
                        type="number"
                        min="0"
                        max="10000"
                        defaultValue={selected?.rateBps ?? ''}
                      />
                    </label>
                  )}
                  {mode === 'tiered' && (
                    <fieldset>
                      <legend>Commission tiers</legend>
                      {Array.from({ length: tierCount }, (_, i) => (
                        <div key={i}>
                          <label>
                            Minimum ($)
                            <input
                              required
                              type="number"
                              min="0"
                              step=".01"
                              name={'min' + i}
                              defaultValue={major(selected?.tiers[i]?.minAmountMinor) || (i === 0 ? '0' : '')}
                            />
                          </label>
                          <label>
                            Maximum ($, optional)
                            <input
                              type="number"
                              min="0"
                              step=".01"
                              name={'max' + i}
                              defaultValue={major(selected?.tiers[i]?.maxAmountMinor)}
                            />
                          </label>
                          <label>
                            Rate (%)
                            <input
                              required
                              type="number"
                              min="0"
                              max="100"
                              step=".01"
                              name={'percent' + i}
                              defaultValue={(selected?.tiers[i]?.rateBps ?? 0) / 100}
                            />
                          </label>
                        </div>
                      ))}
                      <button type="button" onClick={() => setTierCount((n) => n + 1)}>
                        Add tier
                      </button>
                      {tierCount > 1 && (
                        <button type="button" onClick={() => setTierCount((n) => n - 1)}>
                          Remove last tier
                        </button>
                      )}
                    </fieldset>
                  )}
                  <button>{selected ? 'Save changes' : 'Create rule'}</button>
                  {selected && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelected(undefined);
                        setMode('flat');
                      }}
                    >
                      New rule
                    </button>
                  )}
                </form>
              )}
            </section>
          )}
        </fieldset>
      )}
    </main>
  );
}
