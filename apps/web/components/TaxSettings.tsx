'use client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import './operations.css';
import { graph, message } from '../lib/staff';
import { money } from './quotes/model';
import { Alert, Feedback } from './ui';

type Profile = {
  id: string;
  name: string;
  region: string;
  isDefault: boolean;
  rates: { id: string; name: string; rate: string }[];
};
type Rate = { id: string; name: string; percent: string; effectiveOn: string; retiredOn: string|null; successorId: string|null; retired:boolean };
type Catalog = { profiles: Profile[]; rates: Rate[]; rateHistory: Rate[] };
type Subject = { kind: string; recordId: string; version?: number };
function useCatalog() {
  const [catalog, setCatalog] = useState<Catalog>({ profiles: [], rates: [], rateHistory: [] }),
    [error, setError] = useState(''),
    [loading, setLoading] = useState(true);
  const load = useCallback(async () => {
    const result = await graph<{ taxSettings: Catalog }>('{taxSettings}');
    setCatalog(result.taxSettings);
  }, []);
  useEffect(() => {
    load()
      .catch((e) => setError(message(e)))
      .finally(() => setLoading(false));
  }, [load]);
  return { catalog, error, setError, load, loading };
}
function ProfileOptions({ catalog }: { catalog: Catalog }) {
  return (
    <>
      {catalog.profiles.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name} · {p.region}
          {p.isDefault ? ' (default)' : ''}
        </option>
      ))}
    </>
  );
}
export function InvoiceTaxSelect() {
  const { catalog, error } = useCatalog();
  return (
    <label>
      Invoice tax
      <select name="taxProfile">
        <option value="">Use job, property or account tax</option>
        <ProfileOptions catalog={catalog} />
      </select>
      {error && <small role="alert">{error}</small>}
    </label>
  );
}
export function TaxSettings({ subject, onSaved }: { subject?: Subject; onSaved?: () => Promise<void> }) {
  const { catalog, error, setError, load, loading } = useCatalog();
  const [submitting, setBusy] = useState(false),
    [notice, setNotice] = useState('');
  const busy = loading || submitting;
  const commands = useRef(new Map<string, { body: string; id: string }>());
  async function submit(
    event: FormEvent<HTMLFormElement>,
    operation: string,
    inputType: string,
    inputs: (f: FormData) => object,
  ) {
    event.preventDefault();
    const form = event.currentTarget,
      values = inputs(new FormData(form));
    const body = JSON.stringify(values);
    let pending = commands.current.get(operation);
    if (pending?.body !== body) {
      pending = { body, id: crypto.randomUUID() };
      commands.current.set(operation, pending);
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await graph('mutation($i:' + inputType + '!){' + operation + '(input:$i)}', {
        i: { commandId: pending.id, ...values },
      });
      await load();
      if (onSaved) await onSaved();
      commands.current.delete(operation);
      setNotice(subject ? 'Tax selection saved.' : 'Tax settings saved.');
      form.reset();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  const str = (f: FormData, k: string) => String(f.get(k) ?? '');
  if (subject)
    return (
      <section className="wf-card">
        <h2>Change {subject.kind} tax</h2>
        <Alert>{error}</Alert>
        <Feedback>{notice}</Feedback>
        <form
          onSubmit={(e) =>
            submit(e, 'setDocumentTaxes', 'DocumentTaxInput', (f) => ({
              kind: subject.kind,
              recordId: subject.recordId,
              expectedVersion: subject.version,
              profileId: str(f, 'profile'),
            }))
          }
        >
          <label>
            Tax profile
            <select name="profile" required defaultValue="">
              <option disabled value="">
                Choose a rate or group
              </option>
              <ProfileOptions catalog={catalog} />
            </select>
          </label>
          <button disabled={busy || (!onSaved && !!notice && subject.version != null)}>
            Save tax selection
          </button>
        </form>
      </section>
    );
  return (
    <section className="wf-page">
      <h1>Tax settings</h1>
      <Alert>{error}</Alert>
      <Feedback>{notice}</Feedback>
      <section className="wf-card">
        <h2>Rates and groups</h2>
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Jurisdiction</th>
              <th>Current components</th>
              <th>Default</th>
            </tr>
          </thead>
          <tbody>
            {catalog.profiles.map((p) => (
              <tr key={p.id}>
                <td>{p.name}</td>
                <td>{p.region}</td>
                <td>
                  {p.rates
                    .map((r) => r.name + ' ' + Number((Number(r.rate) * 100).toFixed(5)) + '%')
                    .join(' + ') || 'No active rate'}
                </td>
                <td>
                  {p.isDefault ? (
                    'Default'
                  ) : (
                    <form
                      onSubmit={(e) =>
                        submit(e, 'setDefaultTax', 'DefaultTaxInput', () => ({ profileId: p.id }))
                      }
                    >
                      <button disabled={busy}>Set default</button>
                    </form>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section className="wf-card"><h2>Tax rate history</h2>
        {catalog.rateHistory.map(r=><article key={r.id}>
          <h3>{r.name} ({Number(r.percent)}%)</h3>
          <p>Effective {r.effectiveOn} {r.retiredOn && <span className="ops-pill" data-tone="neutral">
            {r.retired ? (r.successorId ? 'Superseded' : 'Retired') : (r.successorId ? 'Superseded from' : 'Retires on')} {r.retiredOn}
          </span>}</p>
          {!r.retiredOn && <details><summary>Change rate</summary>
            <form onSubmit={e=>submit(e,'replaceTaxRate','ReplaceTaxRateInput',f=>({
              rateId:r.id,percent:str(f,'percent'),effectiveOn:str(f,'effectiveOn')
            }))}>
              <label>Successor rate (%)<input type="number" name="percent" min="0" max="100" step="0.00001" required/></label>
              <label>Replacement effective date<input type="date" name="effectiveOn" min={r.effectiveOn} required/></label>
              <button disabled={busy}>Replace tax rate</button>
            </form>
            <form onSubmit={e=>submit(e,'retireTaxRate','RetireTaxRateInput',f=>({rateId:r.id,effectiveOn:str(f,'effectiveOn')}))}>
              <label>Retirement effective date<input type="date" name="effectiveOn" min={r.effectiveOn} required/></label>
              <button disabled={busy}>Retire tax rate</button>
            </form>
          </details>}
        </article>)}
      </section>
      <form
        className="wf-card"
        onSubmit={(e) =>
          submit(e, 'createTaxRate', 'TaxRateInput', (f) => ({
            name: str(f, 'name'),
            jurisdiction: str(f, 'region'),
            percent: str(f, 'percent'),
            effectiveOn: str(f, 'date'),
          }))
        }
      >
        <h2>New tax rate</h2>
        <label>
          Name
          <input name="name" required maxLength={120} />
        </label>
        <label>
          Jurisdiction
          <input name="region" required maxLength={80} />
        </label>
        <label>
          Rate (%)
          <input name="percent" type="number" min="0" max="100" step="0.00001" required />
        </label>
        <label>
          Effective on
          <input name="date" type="date" required />
        </label>
        <button disabled={busy}>Create tax rate</button>
      </form>
      <form
        className="wf-card"
        onSubmit={(e) =>
          submit(e, 'createTaxGroup', 'TaxGroupInput', (f) => ({
            name: str(f, 'name'),
            region: str(f, 'region'),
            rateIds: f.getAll('rate'),
            discountOrder: str(f, 'order'),
          }))
        }
      >
        <h2>New tax group</h2>
        <label>
          Group name
          <input name="name" required maxLength={120} />
        </label>
        <label>
          Region
          <input name="region" required maxLength={80} />
        </label>
        <fieldset>
          <legend>Component rates</legend>
          {catalog.rates.map((r) => (
            <label key={r.id}>
              <input type="checkbox" name="rate" value={r.id} />
              {r.name} · {Number(r.percent)}% from {r.effectiveOn}
            </label>
          ))}
        </fieldset>
        <label>
          Discount allocation
          <select name="order" defaultValue="proportional">
            <option value="exempt_first">Non-taxable lines first</option>
            <option value="proportional">Proportional across lines</option>
          </select>
        </label>
        <button disabled={busy || !catalog.rates.length}>Create tax group</button>
      </form>
    </section>
  );
}
export function InvoiceTaxDetail({ invoiceId }: { invoiceId: string }) {
  type Detail = {
    number: string;
    state: string;
    currency: string;
    profile: string | null;
    revision: number;
    taxMinor: string;
    lines: { description: string; label: string; percent: string; baseMinor: string; taxMinor: string }[];
  };
  const [data, setData] = useState<Detail>(),
    [error, setError] = useState('');
  const reload = useCallback(async () => {
    await graph<{ invoiceTaxDetail: Detail }>('query($id:ID!){invoiceTaxDetail(invoiceId:$id)}', {
      id: invoiceId,
    })
      .then((r) => setData(r.invoiceTaxDetail))
      .then(() => setError(''));
  }, [invoiceId]);
  useEffect(() => {
    reload().catch((e) => setError(message(e)));
  }, [reload]);
  return (
    <section className="wf-page">
      <Link href="/billing">Billing</Link>
      <h1>{data?.number} invoice tax</h1>
      <Alert>{error}</Alert>
      {data && (
        <>
          <p>
            {data.profile || 'Line taxes'} · {data.currency} · {data.state}
          </p>
          <table>
            <thead>
              <tr>
                <th>Line</th>
                <th>Tax</th>
                <th>Rate</th>
                <th>Taxable base</th>
                <th>Tax amount</th>
              </tr>
            </thead>
            <tbody>
              {data.lines.map((l, n) => (
                <tr key={n}>
                  <td>{l.description}</td>
                  <td>{l.label}</td>
                  <td>{Number(l.percent)}%</td>
                  <td>{money(l.baseMinor, data.currency)}</td>
                  <td>{money(l.taxMinor, data.currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p>Total tax {money(data.taxMinor, data.currency)}</p>
          {data.state === 'draft' && (
            <TaxSettings
              onSaved={reload}
              subject={{ kind: 'invoice', recordId: invoiceId, version: data.revision }}
            />
          )}
        </>
      )}
    </section>
  );
}
