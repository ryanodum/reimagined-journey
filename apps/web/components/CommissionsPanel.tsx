'use client';
import { useWebLocale } from './WebLocale';
import { useState } from 'react';
import { useOffice } from './workspace/OfficeContext';
import { percentToBasisPoints } from './commission-inputs';
import { major as toMajor } from './quotes/model';
import { useStaffRead } from '../lib/use-staff-read';
import { message } from '../lib/staff';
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
const modes = ['flat', 'percent_revenue', 'percent_gross_profit', 'tiered', 'spiff'];
export function CommissionsPanel() {
  const { t, systemValue } = useWebLocale();
  const { card } = useOffice();
  const currency = card!.currency;
  const admin = card!.tools.includes('configureCommissions');
  const readRules = card!.tools.includes('commissionRules');
  const major = (value?: string | null) => toMajor(value, currency);
  const minor = (value: string) => toMinor(value, currency);
  const [revision, refresh] = useState(0),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [mode, setMode] = useState('flat'),
    [selected, setSelected] = useState<Rule>();
  const [filters, filter] = useState({ from: '', to: '', status: '', member: '', job: '' });
  const [tierCount, setTierCount] = useState(1);
  const entriesRead = useStaffRead<Entry[]>(
    'query{result:listCommissionEntries{id memberId jobName invoiceNumber jobId invoiceId memberName ruleName currency commissionAmountMinor earnedOn status}}',
    {}, revision);
  const rulesRead = useStaffRead<Rule[]>(
    'query{result:listCommissionRules{id name mode triggerEvent splitMode active flatAmountMinor rateBps appliesToCatalogItemId appliesToCategoryId appliesToMemberId appliesToRoleKey priority tiers{minAmountMinor maxAmountMinor rateBps}}}',
    {}, revision, readRules);
  const choicesRead = useStaffRead<Data['commissionRuleChoices']>(
    'query{result:commissionRuleChoices{items{id name} categories{id name} members{id name}}}', {}, revision, admin);
  const data = entriesRead?.data ? {listCommissionEntries:entriesRead.data,listCommissionRules:rulesRead?.data,
    commissionRuleChoices:choicesRead?.data} : undefined;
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
  async function run(op: string, type: string, input: Record<string, unknown>) {
    setError('');
    setBusy(true);
    try {
      await mutate(op, type, input, op.startsWith('calculate') ? 'created' : 'id');
      refresh(n=>n+1);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="panel">
      <h1>{t("Technician commissions")}</h1>
      {(error || entriesRead?.error || rulesRead?.error || choicesRead?.error) && <p role="alert">{error || entriesRead?.error || rulesRead?.error || choicesRead?.error}</p>}
      {data && (
        <fieldset disabled={busy}>
          <section>
            <h2>{t("Earnings")}</h2>
            <label>
              {t("From")}{' '}
              <input
                type="date"
                value={filters.from}
                onChange={(e) => filter({ ...filters, from: e.target.value })}
              />
            </label>
            <label>
              {t("Through")}{' '}
              <input
                type="date"
                value={filters.to}
                onChange={(e) => filter({ ...filters, to: e.target.value })}
              />
            </label>
            <label>
              {t("Status")}{' '}
              <select value={filters.status} onChange={(e) => filter({ ...filters, status: e.target.value })}>
                <option value="">{t("All statuses")}</option>
                {[...new Set(data.listCommissionEntries.map((e) => e.status))].map((s) => (
                  <option key={s} value={s}>{systemValue(s)}</option>
                ))}
              </select>
            </label>
            <label>
              {t("Technician")}{' '}
              <select value={filters.member} onChange={(e) => filter({ ...filters, member: e.target.value })}>
                <option value="">{t("All technicians")}</option>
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
              {t("Job")}{' '}
              <select value={filters.job} onChange={(e) => filter({ ...filters, job: e.target.value })}>
                <option value="">{t("All jobs")}</option>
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
              {entries.length} {t("entries · Total")}{' '}
              {Array.from(totals, ([c, n]) => amount(String(n), c)).join(' / ') || '0'}
            </p>
            <button onClick={download}>{t("Export filtered CSV")}</button>
            <table>
              <thead>
                <tr>
                  <th>{t("Earned")}</th>
                  <th>{t("Technician")}</th>
                  <th>{t("Source")}</th>
                  <th>{t("Rule")}</th>
                  <th>{t("Amount")}</th>
                  <th>{t("Status")}</th>
                  {admin && <th>{t("Actions")}</th>}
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
                        <a href={'/billing?invoice=' + e.invoiceId}>{t("Invoice")} {e.invoiceNumber}</a>
                      )}
                    </td>
                    <td>{e.ruleName}</td>
                    <td>{amount(e.commissionAmountMinor, e.currency)}</td>
                    <td>{systemValue(e.status)}</td>
                    {admin && (
                      <td>
                        {(e.invoiceId || e.jobId) && <button onClick={() => e.invoiceId
                          ? run('calculateInvoiceCommissions', 'InvoiceCommissionInput', { invoiceId: e.invoiceId })
                          : run('calculateJobCommissions', 'JobCommissionInput', { jobId: e.jobId })}>{t("Recalculate")}</button>}
                        {e.status === 'pending' && (
                          <button
                            onClick={() => run('approveCommissionEntry', 'CommissionAction', { id: e.id })}
                          >
                            {t("Approve")}
                          </button>
                        )}
                        {['pending', 'approved'].includes(e.status) && (
                          <button
                            onClick={() => run('voidCommissionEntry', 'CommissionAction', { id: e.id })}
                          >
                            {t("Void")}
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
          {readRules && (
            <section>
              <h2>{t("Commission rules")}</h2>
              <ul>
                {data.listCommissionRules?.map((r) => (
                  <li key={r.id}>
                    {r.name} · {systemValue(r.mode)} · {r.active ? t("active") : t("archived")}
                    {admin && r.active && (
                      <>
                        <button
                          onClick={() => {
                            setSelected(r);
                            setMode(r.mode);
                            setTierCount(r.tiers.length || 1);
                          }}
                        >
                          {t("Edit")}
                        </button>
                        <button
                          onClick={() => run('archiveCommissionRule', 'CommissionAction', { id: r.id })}
                        >
                          {t("Archive")}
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
                    try {
                    const tiers =
                      mode === 'tiered'
                        ? Array.from({ length: tierCount }, (_, i) => ({
                            minAmountMinor: minor(get('min' + i)),
                            maxAmountMinor: get('max' + i) ? minor(get('max' + i)) : null,
                            rateBps: percentToBasisPoints(get('percent' + i)),
                          }))
                        : undefined;
                    void run('saveCommissionRule', 'CommissionRuleInput', {
                      id: selected?.id,
                      name: get('name'),
                      mode,
                      triggerEvent: get('trigger'),
                      splitMode: get('split'),
                      flatAmountMinor: ['flat', 'spiff'].includes(mode) ? minor(get('flat')) : null,
                      rateBps: mode.startsWith('percent') ? percentToBasisPoints(get('rate')) : null,
                      appliesToCatalogItemId: get('item') || null,
                      appliesToCategoryId: get('category') || null,
                      appliesToMemberId: get('member') || null,
                      appliesToRoleKey: get('role') || null,
                      priority: Number(get('priority')),
                      tiers,
                    });
                    } catch (e) { setError(message(e)); }
                  }}
                >
                  <label>
                    {t("Rule name")}
                    <input required name="name" defaultValue={selected?.name} />
                  </label>
                  <label>
                    {t("Mode")}
                    <select value={mode} onChange={(e) => setMode(e.target.value)}>
                      {modes.map((m) => (
                        <option key={m} value={m}>
                          {systemValue(m)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {t("Earn when")}
                    <select name="trigger" defaultValue={selected?.triggerEvent}>
                      <option value="job_completed">{t("Job completed")}</option>
                      <option value="invoice_paid">{t("Invoice paid")}</option>
                    </select>
                  </label>
                  <label>
                    {t("Recipient")}
                    <select name="split" defaultValue={selected?.splitMode}>
                      <option value="equal">{t("Split equally")}</option>
                      <option value="assigned_only">{t("Full amount per technician")}</option>
                      <option value="salesperson">{t("Quote salesperson")}</option>
                    </select>
                  </label>
                  <label>
                    {t("Catalog item")}
                    <select name="item" defaultValue={selected?.appliesToCatalogItemId ?? ''}>
                      <option value="">{t("All items")}</option>
                      {data.commissionRuleChoices?.items.map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {t("Category")}
                    <select name="category" defaultValue={selected?.appliesToCategoryId ?? ''}>
                      <option value="">{t("All categories")}</option>
                      {data.commissionRuleChoices?.categories.map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {t("Technician")}
                    <select name="member" defaultValue={selected?.appliesToMemberId ?? ''}>
                      <option value="">{t("All technicians")}</option>
                      {data.commissionRuleChoices?.members.map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {t("Role")}
                    <select name="role" defaultValue={selected?.appliesToRoleKey ?? ''}>
                      <option value="">{t("All roles")}</option>
                      {['field_crew', 'senior_field_crew', 'crew_lead', 'manager', 'admin', 'owner'].map(
                        (x) => (
                          <option key={x} value={x}>
                            {systemValue(x)}
                          </option>
                        ),
                      )}
                    </select>
                  </label>
                  <label>
                    {t("Priority")}
                    <input required type="number" name="priority" defaultValue={selected?.priority ?? 100} />
                  </label>
                  {['flat', 'spiff'].includes(mode) && (
                    <label>
                      {t("Amount")} ({currency})
                      <input
                        required
                        name="flat"
                        type="number"
                        min="0"
                        step="any"
                        defaultValue={major(selected?.flatAmountMinor)}
                      />
                    </label>
                  )}
                  {mode.startsWith('percent') && (
                    <label>
                      {t("Rate (%)")}
                      <input
                        required
                        name="rate"
                        type="number"
                        min="0"
                        max="100" step=".01"
                        defaultValue={selected?.rateBps == null ? '' : selected.rateBps / 100}
                      />
                    </label>
                  )}
                  {mode === 'tiered' && (
                    <fieldset>
                      <legend>{t("Commission tiers")}</legend>
                      {Array.from({ length: tierCount }, (_, i) => (
                        <div key={i}>
                          <label>
                            {t("Minimum")} ({currency})
                            <input
                              required
                              type="number"
                              min="0"
                              step="any"
                              name={'min' + i}
                              defaultValue={major(selected?.tiers[i]?.minAmountMinor) || (i === 0 ? '0' : '')}
                            />
                          </label>
                          <label>
                            {t("Maximum (optional)")} ({currency})
                            <input
                              type="number"
                              min="0"
                              step="any"
                              name={'max' + i}
                              defaultValue={major(selected?.tiers[i]?.maxAmountMinor)}
                            />
                          </label>
                          <label>
                            {t("Rate (%)")}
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
                        {t("Add tier")}
                      </button>
                      {tierCount > 1 && (
                        <button type="button" onClick={() => setTierCount((n) => n - 1)}>
                          {t("Remove last tier")}
                        </button>
                      )}
                    </fieldset>
                  )}
                  <button>{selected ? t("Save changes") : t("Create rule")}</button>
                  {selected && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelected(undefined);
                        setMode('flat');
                      }}
                    >
                      {t("New rule")}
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
