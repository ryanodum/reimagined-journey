'use client';
import { ConfirmButton } from './ConfirmButton';
import Link from 'next/link';
import { RefundControl, DisputeControl, InvoiceTaxWarnings, type TaxWarning, type SettlementReceipt, type Dispute } from './AccountingResolution';
import { useWebLocale } from './WebLocale';
import { useCallback, useEffect, useState } from 'react';
import { graph, message, titleCase } from '../lib/staff';
import { Alert, Feedback } from './ui';
import './accounting-books.css';
interface Connection {
  id: string;
  provider: 'qbo' | 'xero';
  account: string;
  simulation: boolean;
  environment: 'sandbox' | 'production' | null;
  environmentError: string | null;
  profile: string;
  config: Record<string, string>;
  syncOn: string;
  syncDirection:'two_way'|'one_way_push';lastPullAt:string|null;
  payroll: boolean;
  imported: boolean;
}
interface Job {
  id: string;
  code: string | null;
  connectionId: string;
  kind: string;
  localId: string;
  state: string;
  message: string | null;
  externalId: string | null;
  updated: string;
  attempts: number;
}
interface Candidate {
  id: string;
  name: string;
  kind: string;
  connectionId: string;
  matches: string[];
}

interface Payout {
  id: string;
  day: string;
  net: string;
  currency: string;
  reference: string;
  parts: { kind: string; amount: string }[];
}
const providerName = (p: string) => (p === 'qbo' ? 'QuickBooks Online' : 'Xero');
const mappings = [
  'revenue',
  'serviceItem',
  'receivable',
  'clearing',
  'bank',
  'fees',
  'tips',
  'deposit',
  'taxCode',
  'loan',
];
function money(s: string, currency: string) {
  const f = new Intl.NumberFormat('en-US', { style: 'currency', currency }),
    scale = 10 ** (f.resolvedOptions().maximumFractionDigits ?? 2);
  return f.format(Number(s) / scale);
}
export function AccountingDashboard() {
  const { locale, t } = useWebLocale();
  const spanish = locale === 'es';
  const [dashboard, setDashboard] = useState<{
      connections: Connection[];
      queue: Job[];
      taxWarnings: TaxWarning[];
      conflicts:{id:string;connectionId:string;kind:string;reason:string;localSnapshot:unknown;remoteSnapshot:unknown}[];
      candidates: Candidate[];
    } | null>(null),
    [ledger, setLedger] = useState<{
      payments: SettlementReceipt[];
      payouts: Payout[];
      disputes: Dispute[];
    } | null>(null);
  const [id, setId] = useState(''),
    [vendor, setVendor] = useState('qbo'),
    [rail, setRail] = useState('production'),
    [state, setState] = useState(''),
    [from, setFrom] = useState('');
  const [config, setConfig] = useState<Record<string, string>>({}),
    [sync, setSync] = useState('creation'),
    [payroll, setPayroll] = useState(false),
    [match, setMatch] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const loadReconciliation = useCallback(async () => {
    const { paymentReconciliation } = await graph<{ paymentReconciliation: NonNullable<typeof ledger> }>('{paymentReconciliation}');
    setLedger(paymentReconciliation);
  }, []);
  const load = useCallback(async () => {
    const r = await graph<{ accountingWorkspace: NonNullable<typeof dashboard> }>('{accountingWorkspace}');
    setDashboard(r.accountingWorkspace);
    setId((v) =>
      r.accountingWorkspace.connections.some((c) => c.id === v)
        ? v
        : (r.accountingWorkspace.connections[0]?.id ?? ''),
    );
    try {
      await loadReconciliation();
    } catch {
      setLedger(null);
    }
  }, [loadReconciliation]);
  useEffect(() => {
    load().catch((e) => setError(message(e)));
  }, [load]);
  const c = dashboard?.connections.find((v) => v.id === id);
  useEffect(() => {
    setConfig(c?.config ?? {});
    setSync(c?.syncOn ?? 'creation');
    setPayroll(c?.payroll ?? false);
  }, [c?.id, c?.syncOn, c?.payroll, JSON.stringify(c?.config)]);
  async function act(f: () => Promise<unknown>, success: string) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await f();
      await load();
      setNotice(success);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  const linked = dashboard?.queue.filter((j) => j.connectionId === id && (!state || j.state === state)) ?? [];
  return (
    <section className="ab">
      <header>
        <h1>Accounting connections</h1>
        <button
          className="secondary"
          disabled={busy}
          onClick={() => void act(load, 'Accounting records refreshed.')}
        >
          Refresh
        </button>
      </header>
      <Alert>{t(error)}</Alert>
      <Feedback>{t(notice)}</Feedback>
      {dashboard && (
        <>
          <div className="ab-card">
            <h2>Connect an organization</h2>
            <div className="ab-row">
              <label>
                Accounting provider
                <select
                  aria-label="Accounting provider"
                  value={vendor}
                  onChange={(e) => setVendor(e.target.value)}
                >
                  <option value="qbo">QuickBooks Online</option>
                  <option value="xero">Xero</option>
                </select>
              </label>
              <label>
                Connection mode
                <select aria-label="Connection mode" value={rail} onChange={(e) => setRail(e.target.value)}>
                  <option value="production">Live organization</option>
                  <option value="simulator">Local simulator</option>
                </select>
              </label>
              <button
                className="primary"
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    const op = vendor === 'qbo' ? 'connectQuickBooks' : 'connectXero',
                      r = await graph<Record<string, { url: string }>>(
                        'mutation($mode:String!){' + op + '(mode:$mode)}',
                        { mode: rail },
                      );
                    window.location.assign(r[op].url);
                  }, 'Opening accounting consent.')
                }
              >
                Connect organization
              </button>
            </div>
          </div>
          {dashboard.connections.length > 0 && (
            <label>
              Connected organization
              <select aria-label="Connected organization" value={id} onChange={(e) => setId(e.target.value)}>
                {dashboard.connections.map((x) => (
                  <option key={x.id} value={x.id}>
                    {providerName(x.provider)} · {x.account}
                  </option>
                ))}
              </select>
            </label>
          )}
          {c && (
            <>
              <InvoiceTaxWarnings
                warnings={dashboard.taxWarnings.filter(w => w.connectionId === id)}
                busy={busy}
                onDismiss={({ mappingId, warningVersion }) => void act(
                  () => graph('mutation($input:DismissAccountingTaxWarningInput!){dismissAccountingTaxWarning(input:$input)}',
                    { input: { mappingId, warningVersion } }),
                  'Tax warning dismissed.',
                )}
              />
              <section className="ab-card">
                <h2>{providerName(c.provider)} settings</h2>
                {c.provider === 'qbo' && <div className="ab-row">
                  {c.environmentError
                    ? <strong className="alert">{spanish
                        ? 'FSM_QBO_ENVIRONMENT debe ser sandbox o production.'
                        : c.environmentError}</strong>
                    : <strong>{c.simulation ? (spanish ? 'Simulador local' : 'Local simulator') :
                        c.environment === 'sandbox' ? 'Sandbox' : (spanish ? 'Producción' : 'Production')}</strong>}
                  <span className="status">{c.syncDirection === 'one_way_push'
                    ? (spanish ? 'Envío unidireccional' : 'One-way push')
                    : (spanish ? 'Sincronización bidireccional' : 'Two-way sync')}</span>
                </div>}
                {c.profile === 'legacy' && <Link href="/settings/accounting/quickbooks/migration">Review QuickBooks migration</Link>}
                <div className="ab-row">
                  <label>
                    Invoice synchronization
                    <select
                      aria-label="Invoice synchronization"
                      value={sync}
                      onChange={(e) => setSync(e.target.value)}
                    >
                      <option value="creation">When issued</option>
                      {c.provider === 'qbo' && <option value="sent">When sent</option>}
                    </select>
                  </label>
                  {c.provider === 'qbo' && (
                    <label>
                      <input
                        type="checkbox"
                        checked={payroll}
                        onChange={(e) => setPayroll(e.target.checked)}
                      />
                      QuickBooks Payroll subscription
                    </label>
                  )}
                </div>
                <label>
                  Sync direction
                  <select
                    disabled={busy}
                    value={c.syncDirection}
                    onChange={(e) =>
                      void act(
                        () =>
                          graph('mutation($i:ConfigureBooksInput!){configureAccounting(input:$i)}', {
                            i: { connectionId: id, syncDirection: e.target.value }
                          }),
                        'Sync direction saved.'
                      )
                    }
                  >
                    <option value="one_way_push">One-Way Lock</option>
                    <option value="two_way">Two-Way</option>
                  </select>
                </label>
                <button
                  type="button"
                  disabled={busy || c.syncDirection !== 'two_way'}
                  onClick={() =>
                    void act(
                      () => graph('mutation($id:ID!){pullAccountingChanges(connectionId:$id)}', { id }),
                      'Pull complete.'
                    )
                  }
                >
                  Pull now
                </button>
                {c.lastPullAt && <p>Last pull {new Date(c.lastPullAt).toLocaleString()}</p>}
                <h3>Sync conflicts</h3>
                {dashboard?.conflicts
                  .filter((f) => f.connectionId === id)
                  .map((f) => (
                    <article key={f.id}>
                      <strong>{titleCase(f.kind)}</strong>
                      <p>{f.reason}</p>
                      <details>
                        <summary>Compare records</summary>
                        <pre>{JSON.stringify({ local: f.localSnapshot, remote: f.remoteSnapshot }, null, 2)}</pre>
                      </details>
                      {['keep_local', 'accept_remote', 'dismissed'].map((r) => (
                        <button
                          type="button"
                          key={r}
                          disabled={busy || (r === 'accept_remote' && c.syncDirection !== 'two_way')}
                          onClick={() =>
                            void act(
                              () =>
                                graph(
                                  'mutation($id:ID!,$r:String!){resolveAccountingConflict(conflictId:$id,resolution:$r)}',
                                  { id: f.id, r }
                                ),
                              'Conflict resolved.'
                            )
                          }
                        >
                          {titleCase(r)}
                        </button>
                      ))}
                    </article>
                  ))}
                <details>
                  <summary>Remote account mappings</summary>
                  <div className="ab-grid">
                    {(c.provider === 'qbo' ? [...mappings, 'exemptTaxCode'] : mappings).map((k) => (
                      <label key={k}>
                        {k === 'exemptTaxCode'
                          ? (spanish ? 'Código de impuesto exento o de tasa cero' : 'Exempt or zero-rated tax code ID')
                          : titleCase(k) + ' reference'}
                        <input
                          value={config[k] ?? ''}
                          onChange={(e) => setConfig({ ...config, [k]: e.target.value })}
                        />
                      </label>
                    ))}
                  </div>
                </details>
                <div className="ab-row">
                  <button
                    className="secondary"
                    disabled={busy}
                    onClick={() =>
                      void act(
                        () =>
                          graph('mutation($input:ConfigureBooksInput!){configureAccounting(input:$input)}', {
                            input: {
                              connectionId: id,
                              syncOn: sync,
                              accounts: Object.entries(config)
                                .filter(([name, v]) => name === 'exemptTaxCode' || v.trim())
                                .map(([name, reference]) => ({ name, reference })),
                              payrollEnabled: payroll,
                            },
                          }),
                        'Accounting settings saved.',
                      )
                    }
                  >
                    Save settings
                  </button>
                  <ConfirmButton label="Disconnect" record={providerName(c.provider) + ' · ' + c.account}
                    disabled={busy} onConfirm={() => void act(
                      () => graph('mutation($id:ID!){disconnectAccounting(connectionId:$id)}', { id }),
                      'Organization disconnected.',
                    )} />
                </div>
              </section>
              {c.provider === 'qbo' && (
                <section className="ab-card">
                  <h2>Import and backfill</h2>
                  <div className="ab-row">
                    <button
                      className="secondary"
                      disabled={busy || c.imported}
                      onClick={() =>
                        void act(
                          () =>
                            graph('mutation($id:ID!){importQuickBooksDirectory(connectionId:$id)}', { id }),
                          'QuickBooks directory reviewed.',
                        )
                      }
                    >
                      Import customers and items
                    </button>
                    <label>
                      Historical records from
                      <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
                    </label>
                    <button
                      className="secondary"
                      disabled={busy || !from}
                      onClick={() =>
                        void act(
                          () =>
                            graph(
                              'mutation($id:ID!,$from:String!){backfillQuickBooks(connectionId:$id,from:$from)}',
                              { id, from },
                            ),
                          'Historical sync requested.',
                        )
                      }
                    >
                      Backfill records
                    </button>
                  </div>
                  {dashboard.candidates
                    .filter((x) => x.connectionId === id)
                    .map((x) => (
                      <div className="ab-row" key={x.id}>
                        <b>{x.name}</b>
                        {x.matches.length > 0 && (
                          <select
                            aria-label={'Match ' + x.name}
                            value={match[x.id] ?? x.matches[0]}
                            onChange={(e) => setMatch({ ...match, [x.id]: e.target.value })}
                          >
                            {x.matches.map((m) => (
                              <option key={m} value={m}>
                                {x.kind} · {m}
                              </option>
                            ))}
                          </select>
                        )}
                        <button
                          disabled={busy}
                          className="secondary"
                          onClick={() =>
                            void act(
                              () =>
                                graph(
                                  'mutation($id:ID!,$local:ID){resolveAccountingDuplicate(candidateId:$id,localId:$local)}',
                                  { id: x.id, local: match[x.id] ?? x.matches[0] ?? null },
                                ),
                              'Directory mapping saved.',
                            )
                          }
                        >
                          {x.matches.length ? 'Link match' : 'Import record'}
                        </button>
                      </div>
                    ))}
                </section>
              )}
              <section className="ab-card">
                <header>
                  <h2>Sync activity</h2>
                  <label>
                    State
                    <select
                      aria-label="Sync activity state"
                      value={state}
                      onChange={(e) => setState(e.target.value)}
                    >
                      <option value="">All</option>
                      {['queued', 'sent', 'warning', 'retry', 'manual', 'dead_letter'].map((v) => (
                        <option key={v} value={v}>
                          {titleCase(v)}
                        </option>
                      ))}
                    </select>
                  </label>
                </header>
                {linked.length ? (
                  <div className="ab-scroll">
                    <table>
                      <thead>
                        <tr>
                          <th>Record</th>
                          <th>State</th>
                          <th>Remote ID</th>
                          <th>Last update</th>
                          <th>Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {linked.map((j) => (
                          <tr key={j.id}>
                            <td>
                              {titleCase(j.kind)}
                              <small>{j.localId}</small>
                            </td>
                            <td>
                              {titleCase(j.state)}
                              <small>{j.message}</small>
                            </td>
                            <td>{j.externalId ?? '—'}</td>
                            <td>{new Date(j.updated).toLocaleString()}</td>
                            <td>
                              {j.code !== 'legacy_refund_review' && ['dead_letter', 'retry', 'manual'].includes(j.state) && (
                                <button
                                  className="secondary"
                                  disabled={busy}
                                  onClick={() =>
                                    void act(
                                      () =>
                                        graph('mutation($id:ID!){syncAccountingRecord(itemId:$id)}', {
                                          id: j.id,
                                        }),
                                      'Record queued for retry.',
                                    )
                                  }
                                >
                                  Retry
                                </button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p>No records in this selection.</p>
                )}
              </section>
            </>
          )}
          {ledger && (
            <section className="ab-card">
              <h2>Payment reconciliation</h2>
              <div className="ab-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Capture</th>
                      <th>Principal</th>
                      <th>Tip</th>
                      <th>Fee</th>
                      <th>Refund</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ledger.payments.map((r) => (
                      <tr key={r.id}>
                        <td>{r.reference ?? r.id}</td>
                        {[r.principal, r.tip, r.fee, r.refunded].map((n, j) => (
                          <td key={j}>{money(n, r.currency)}</td>
                        ))}
                        <td>
                          <RefundControl receipt={r} refresh={loadReconciliation} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <h3>Payouts</h3>
              {ledger.payouts.map((v) => (
                <details key={v.id}>
                  <summary>
                    {v.day} · {money(v.net, v.currency)} · {v.reference}
                  </summary>
                  {v.parts.map((x, j) => (
                    <p key={j}>
                      {titleCase(x.kind)} · {money(x.amount, v.currency)}
                    </p>
                  ))}
                </details>
              ))}
              {ledger.disputes.length > 0 && (
                <>
                  <h3>Disputes</h3>
                  {ledger.disputes.map((d) => (
                    <DisputeControl key={d.id} dispute={d} refresh={loadReconciliation} />
                  ))}
                </>
              )}
            </section>
          )}
        </>
      )}
    </section>
  );
}
