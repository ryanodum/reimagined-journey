'use client';
import { useEffect, useState } from 'react';
import { message } from '../lib/staff';
import { useWorkspaceGraph } from './WorkspaceActor';
import { useWorkspace } from './WorkspaceContext';
import { amount, mutate, val } from './workforce/model';

type Unit = {
  id: string;
  name: string;
  code: string;
  divisionKind: string;
  glClassCode: string | null;
  phoneNumberId: string | null;
  defaultWarehouseId: string | null;
  monthlyRevenueGoalMinor: string;
  currency: string;
  active: boolean;
};
type Row = {
  businessUnitId: string;
  name: string;
  currency: string;
  invoicedRevenueMinor: string;
  collectedRevenueMinor: string;
  materialCostMinor: string | null;
  laborCostMinor: string | null;
  expensesMinor: string | null;
  grossProfitMinor: string | null;
  grossMarginPct: number | null;
  quoteConversionPct: number | null;
  averageTicketMinor: string | null;
  goalAttainmentPct: number | null;
};
type Data = { listBusinessUnits: Unit[]; divisionalPnlReport: Row[] };
const query = `query($i:DivisionalPnlFilter!){listBusinessUnits{id name code divisionKind glClassCode phoneNumberId defaultWarehouseId monthlyRevenueGoalMinor currency active}
  divisionalPnlReport(input:$i){businessUnitId name currency invoicedRevenueMinor collectedRevenueMinor materialCostMinor laborCostMinor expensesMinor
  grossProfitMinor grossMarginPct quoteConversionPct averageTicketMinor goalAttainmentPct}}`;
const pct = (n: number | null) => (n === null ? '—' : n + '%');
export function BusinessUnitsPanel() {
  const graph = useWorkspaceGraph();
  const { role } = useWorkspace(),
    admin = ['owner', 'admin'].includes(role);
  const [today] = useState(() => new Date().toISOString().slice(0, 10));
  const [range, setRange] = useState({ startDate: today.slice(0, 8) + '01', endDate: today });
  const [revision, setRevision] = useState(0),
    [data, setData] = useState<Data>(),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [kind, setKind] = useState('job');
  const [edit, setEdit] = useState<Unit>();
  useEffect(() => {
    const controller = new AbortController();
    graph<Data>(query, { i: range }, controller.signal)
      .then((d) => {
        if (!controller.signal.aborted) setData(d);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(message(e));
      });
    return () => controller.abort();
  }, [graph, range, revision]);
  async function save(op: string, type: string, input: Record<string, unknown>) {
    setBusy(true);
    setError('');
    try {
      await mutate(op, type, input, 'id', graph);
      setEdit(undefined);
      setRevision((n) => n + 1);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  const showCosts = data?.divisionalPnlReport.some((r) => r.grossProfitMinor !== null);
  return (
    <main className="panel">
      <h1>Business units</h1>
      {error && <p role="alert">{error}</p>}
      <h2>Divisional P&amp;L</h2>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          setError('');
          setRange({ startDate: val(f, 'from'), endDate: val(f, 'to') });
        }}
      >
        <label>
          From <input type="date" name="from" required defaultValue={range.startDate} />
        </label>
        <label>
          Through <input type="date" name="to" required defaultValue={range.endDate} />
        </label>
        <button>Run report</button>
      </form>
      {data && (
        <table>
          <thead>
            <tr>
              <th>Division</th>
              <th>Net invoiced</th>
              <th>Collected</th>
              {showCosts && (
                <>
                  <th>Materials</th>
                  <th>Labor</th>
                  <th>Expenses</th>
                  <th>Gross profit</th>
                  <th>Margin</th>
                </>
              )}
              <th>Conversion</th>
              <th>Average ticket</th>
              <th>Goal attained</th>
            </tr>
          </thead>
          <tbody>
            {data.divisionalPnlReport.map((r) => {
              const money = (n: string | null) => (n === null ? '—' : amount(n, r.currency));
              return (
                <tr key={r.businessUnitId + r.currency}>
                  <th>
                    {r.name} ({r.currency})
                  </th>
                  <td>{money(r.invoicedRevenueMinor)}</td>
                  <td>{money(r.collectedRevenueMinor)}</td>
                  {showCosts && (
                    <>
                      <td>{money(r.materialCostMinor)}</td>
                      <td>{money(r.laborCostMinor)}</td>
                      <td>{money(r.expensesMinor)}</td>
                      <td>{money(r.grossProfitMinor)}</td>
                      <td>{pct(r.grossMarginPct)}</td>
                    </>
                  )}
                  <td>{pct(r.quoteConversionPct)}</td>
                  <td>{money(r.averageTicketMinor)}</td>
                  <td>{pct(r.goalAttainmentPct)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <h2>Divisions</h2>
      <ul>
        {data?.listBusinessUnits.map((u) => (
          <li key={u.id}>
            {u.name} · {u.code} · {u.glClassCode || 'No GL class'} ·{' '}
            {amount(u.monthlyRevenueGoalMinor, u.currency)} monthly goal
            {!u.active && ' · Archived'}{' '}
            {admin && (
              <>
                <button disabled={busy} onClick={() => setEdit(u)}>
                  Edit {u.name}
                </button>
                {u.active && (
                  <button
                    disabled={busy}
                    onClick={() => save('archiveBusinessUnit', 'DivisionRecordAction', { id: u.id })}
                  >
                    Archive
                  </button>
                )}
              </>
            )}
          </li>
        ))}
      </ul>
      {admin && (
        <fieldset disabled={busy}>
          <legend>{edit ? 'Edit division' : 'New division'}</legend>
          <form
            key={edit?.id ?? revision}
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              void save('saveBusinessUnit', 'BusinessUnitInput', {
                ...Object.fromEntries(f),
                id: edit?.id,
                active: edit?.active ?? true,
                phoneNumberId: val(f, 'phoneNumberId') || null,
                defaultWarehouseId: val(f, 'defaultWarehouseId') || null,
              });
            }}
          >
            <label>
              Name <input name="name" defaultValue={edit?.name} required />
            </label>
            <label>
              Code <input name="code" defaultValue={edit?.code} required />
            </label>
            <label>
              Kind{' '}
              <select name="divisionKind" defaultValue={edit?.divisionKind}>
                {['service', 'install', 'maintenance', 'commercial', 'other'].map((k) => (
                  <option key={k}>{k}</option>
                ))}
              </select>
            </label>
            <label>
              GL class <input name="glClassCode" defaultValue={edit?.glClassCode ?? ''} />
            </label>
            <label>
              Phone number{' '}
              <RecordPicker kind="phone" name="phoneNumberId" initial={edit?.phoneNumberId ?? ''} />
            </label>
            <label>
              Default warehouse{' '}
              <RecordPicker
                kind="warehouse"
                name="defaultWarehouseId"
                initial={edit?.defaultWarehouseId ?? ''}
              />
            </label>
            <label>
              Currency{' '}
              <input name="currency" pattern="[A-Z]{3}" defaultValue={edit?.currency ?? 'USD'} required />
            </label>
            <label>
              Monthly goal in minor units{' '}
              <input
                name="monthlyRevenueGoalMinor"
                pattern="[0-9]+"
                defaultValue={edit?.monthlyRevenueGoalMinor ?? '0'}
                required
              />
            </label>
            <button>Save division</button>
            {edit && (
              <button type="button" onClick={() => setEdit(undefined)}>
                Cancel
              </button>
            )}
          </form>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              void save('assignRecordBusinessUnit', 'AssignBusinessUnitInput', {
                recordKind: val(f, 'kind'),
                recordId: val(f, 'record'),
                businessUnitId: val(f, 'unit') || null,
                zoneLabel: val(f, 'zone') || null,
              });
            }}
          >
            <h3>Assign a record</h3>
            <label>
              Record type{' '}
              <select name="kind" value={kind} onChange={(e) => setKind(e.target.value)}>
                {['client', 'quote', 'job', 'invoice', 'member'].map((k) => (
                  <option key={k}>{k}</option>
                ))}
              </select>
            </label>
            <label>
              Record <RecordPicker key={kind} kind={kind} name="record" required />
            </label>
            <label>
              Division{' '}
              <select name="unit">
                <option value="">Unassigned</option>
                {data?.listBusinessUnits
                  .filter((u) => u.active)
                  .map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              Dispatch zone for job <input name="zone" />
            </label>
            <button>Save assignment</button>
          </form>
        </fieldset>
      )}
    </main>
  );
}

type RecordChoice = { id: string; name: string; businessUnitId: string | null };
const recordsQuery =
  'query($i:BusinessUnitRecordFilter!){businessUnitRecords(input:$i){id name businessUnitId}}';
function RecordPicker({
  kind,
  name,
  initial = '',
  required = false,
}: {
  kind: string;
  name: string;
  initial?: string;
  required?: boolean;
}) {
  const graph = useWorkspaceGraph(),
    [search, setSearch] = useState(''),
    [rows, setRows] = useState<RecordChoice[]>([]),
    [error, setError] = useState('');
  const [selected, setSelected] = useState<RecordChoice>();
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(
      () =>
        graph<{ businessUnitRecords: RecordChoice[] }>(
          recordsQuery,
          { i: { kind, search } },
          controller.signal,
        )
          .then((r) => {
            if (!controller.signal.aborted) {
              setRows(r.businessUnitRecords);
              setError('');
            }
          })
          .catch((e) => {
            if (!controller.signal.aborted) setError(message(e));
          }),
      150,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [graph, kind, search]);
  useEffect(() => {
    const controller = new AbortController();
    if (initial)
      graph<{ businessUnitRecords: RecordChoice[] }>(
        recordsQuery,
        { i: { kind, recordId: initial } },
        controller.signal,
      )
        .then((r) => {
          if (!controller.signal.aborted) setSelected(r.businessUnitRecords[0]);
        })
        .catch((e) => {
          if (!controller.signal.aborted) setError(message(e));
        });
    return () => controller.abort();
  }, [graph, kind, initial]);
  return (
    <>
      <input
        aria-label={'Search ' + kind}
        type="search"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      <select
        name={name}
        value={selected?.id ?? ''}
        onChange={(e) => setSelected(rows.find((r) => r.id === e.target.value))}
        required={required}
      >
        <option value="">Select {kind}</option>
        {selected && !rows.some((r) => r.id === selected.id) && (
          <option value={selected.id}>{selected.name}</option>
        )}
        {rows.map((r) => (
          <option key={r.id} value={r.id}>
            {r.name}
          </option>
        ))}
      </select>
      {error && <small role="alert">{error}</small>}
    </>
  );
}
export function RecordBusinessUnit({ kind, id }: { kind: string; id: string }) {
  const graph = useWorkspaceGraph(),
    { role } = useWorkspace();
  const [units, setUnits] = useState<Unit[]>([]),
    [unit, setUnit] = useState(''),
    [busy, lock] = useState(false),
    [error, setError] = useState('');
  const admin = ['owner', 'admin'].includes(role);
  useEffect(() => {
    if (!admin) return;
    const controller = new AbortController();
    graph<{ listBusinessUnits: Unit[]; businessUnitRecords: RecordChoice[] }>(
      'query($i:BusinessUnitRecordFilter!){listBusinessUnits{id name active} businessUnitRecords(input:$i){id businessUnitId}}',
      { i: { kind, recordId: id } },
      controller.signal,
    )
      .then((r) => {
        if (!controller.signal.aborted) {
          setUnits(r.listBusinessUnits);
          setUnit(r.businessUnitRecords[0]?.businessUnitId ?? '');
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(message(e));
      });
    return () => controller.abort();
  }, [admin, graph, kind, id]);
  async function assign(next: string) {
    lock(true);
    setError('');
    try {
      await mutate(
        'assignRecordBusinessUnit',
        'AssignBusinessUnitInput',
        { recordKind: kind, recordId: id, businessUnitId: next || null },
        'id',
        graph,
      );
      setUnit(next);
    } catch (e) {
      setError(message(e));
    } finally {
      lock(false);
    }
  }
  if (!admin) return null;
  return (
    <label>
      Business unit{' '}
      <select value={unit} disabled={busy} onChange={(e) => assign(e.target.value)}>
        <option value="">Unassigned</option>
        {units
          .filter((u) => u.active || u.id === unit)
          .map((u) => (
            <option key={u.id} disabled={!u.active} value={u.id}>
              {u.name}
            </option>
          ))}
      </select>
      {error && <span role="alert">{error}</span>}
    </label>
  );
}
