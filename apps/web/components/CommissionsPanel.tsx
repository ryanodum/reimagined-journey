'use client';
import { useCallback, useEffect, useState } from 'react';
import { useWorkspace } from './WorkspaceContext';
import { graph, message } from '../lib/staff';
import { mutate, amount } from './workforce/model';
type Entry = {
  id: string;
  memberName: string;
  ruleName: string;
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
  const refresh = useCallback(async () => {
    setData(
      await graph<Data>(`{listCommissionEntries{id memberName ruleName currency commissionAmountMinor earnedOn status}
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
            <table>
              <thead>
                <tr>
                  <th>Earned</th>
                  <th>Technician</th>
                  <th>Rule</th>
                  <th>Amount</th>
                  <th>Status</th>
                  {admin && <th>Actions</th>}
                </tr>
              </thead>
              <tbody>
                {data.listCommissionEntries.map((e) => (
                  <tr key={e.id}>
                    <td>{e.earnedOn}</td>
                    <td>{e.memberName}</td>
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
                        ? get('tiers')
                            .split('\n')
                            .map((s) => {
                              const [min, max, rate] = s.split(',').map((x) => x.trim());
                              return {
                                minAmountMinor: min,
                                maxAmountMinor: max || null,
                                rateBps: Number(rate),
                              };
                            })
                        : undefined;
                    void run('saveCommissionRule', 'CommissionRuleInput', {
                      id: selected?.id,
                      name: get('name'),
                      mode,
                      triggerEvent: get('trigger'),
                      splitMode: get('split'),
                      flatAmountMinor: ['flat', 'spiff'].includes(mode) ? get('flat') : null,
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
                      Amount (minor units)
                      <input
                        required
                        name="flat"
                        type="number"
                        min="0"
                        step="1"
                        defaultValue={selected?.flatAmountMinor ?? ''}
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
                    <label>
                      Brackets, one per line (minimum, maximum, basis points). Leave the final maximum blank
                      for an open bracket.
                      <textarea
                        required
                        name="tiers"
                        defaultValue={
                          selected?.tiers
                            .map((k) => [k.minAmountMinor, k.maxAmountMinor, k.rateBps].join(','))
                            .join('\n') ?? '0,10000,500\n10000,,1000'
                        }
                      />
                    </label>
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
