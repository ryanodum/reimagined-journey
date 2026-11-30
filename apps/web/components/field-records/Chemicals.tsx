'use client';
import { useEffect, useState, type FormEvent } from 'react';
import { graph, message, command, Share, Alert, Feedback, type Parent } from './shared';
type Item = { id: string; name: string };
type License = {
  id: string;
  holder: string;
  number: string;
  jurisdiction: string;
  expiresOn: string;
  memberId: string | null;
};
type Product = Item & { registrationNumber: string; ingredient: string; concentration: string; unit: string };
type Mix = Item & {
  volume: string;
  unit: string;
  ingredients: { productId: string; quantity: string; unit: string }[];
};
type Catalog = { products: Product[]; licenses: License[]; mixtures: Mix[] };
const catalogQuery =
  '{chemicalCatalog{products{id name registrationNumber ingredient concentration unit} licenses{id holder number jurisdiction expiresOn memberId} mixtures{id name volume unit ingredients{productId quantity unit}}}}';
function label(s: string) {
  return (
    (
      {
        registrationNumber: 'Registration number',
        ingredient: 'Active ingredient',
        memberId: 'Member ID (leave empty for company license)',
        expiresOn: 'Expiration date',
        volume: 'Tank volume',
        unit: 'Unit',
        name: 'Name',
        holder: 'License holder',
        number: 'License number',
        jurisdiction: 'Jurisdiction',
        concentration: 'Label concentration'
      } as Record<string, string>
    )[s] ?? s
  );
}
export function ChemicalSettings() {
  const [catalog, setCatalog] = useState<Catalog>({ products: [], licenses: [], mixtures: [] }),
    [tab, setTab] = useState<'products' | 'licenses' | 'mixtures'>('products'),
    [id, setId] = useState(''),
    [part, setPart] = useState<{ productId: string; unit: string; quantity: string }[]>([]),
    [epoch, setEpoch] = useState(0),
    [err, setErr] = useState(''),
    [status, setStatus] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    graph<{ chemicalCatalog: Catalog }>(catalogQuery)
      .then((r) => live && setCatalog(r.chemicalCatalog))
      .catch((x) => live && setErr(message(x)));
    return () => {
      live = false;
    };
  }, [epoch]);
  const entries = catalog[tab],
    picked = entries.find((x) => x.id === id),
    fields =
      tab === 'products'
        ? ['name', 'registrationNumber', 'ingredient', 'concentration', 'unit']
        : tab === 'licenses'
          ? ['holder', 'number', 'jurisdiction', 'expiresOn', 'memberId']
          : ['name', 'volume', 'unit'];
  const select = (id: string) => {
    setId(id);
    const m = catalog.mixtures.find((m) => m.id === id);
    setPart(m?.ingredients ?? []);
  };
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const values = Object.fromEntries(new FormData(e.currentTarget));
    setBusy(true);
    setErr('');
    try {
      const name = {
          products: 'saveChemicalProduct',
          mixtures: 'saveChemicalMixture',
          licenses: 'saveApplicatorLicense'
        }[tab],
        type = {
          products: 'ChemicalProductInput',
          mixtures: 'ChemicalMixtureInput',
          licenses: 'ApplicatorLicenseInput'
        }[tab];
      const r = await graph<Record<string, { id: string }>>(
        'mutation($i:' + type + '!){' + name + '(input:$i){id}}',
        {
          i: {
            ...values,
            id: id || undefined,
            commandId: command(),
            memberId: values.memberId || undefined,
            ingredients: tab === 'mixtures' ? part : undefined
          }
        }
      );
      setEpoch((v) => v + 1);
      setId(r[name].id);
      setStatus('Catalog record saved.');
    } catch (x) {
      setErr(message(x));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="fr-panel">
      <h2>Chemical catalog and licenses</h2>
      <div className="fr-tabs">
        {(['products', 'licenses', 'mixtures'] as const).map((k) => (
          <button
            key={k}
            aria-pressed={k === tab}
            onClick={() => {
              setTab(k);
              select('');
              setStatus('');
            }}
          >
            {k}
          </button>
        ))}
      </div>
      <label>
        Record
        <select aria-label="Record" value={id} onChange={(e) => select(e.target.value)}>
          <option value="">Add new record</option>
          {entries.map((e) => (
            <option key={e.id} value={e.id}>
              {'name' in e ? e.name : e.holder + ' · ' + e.number}
            </option>
          ))}
        </select>
      </label>
      <form key={tab + id + epoch} className="form" onSubmit={save}>
        {fields.map((f) => (
          <label key={f}>
            {label(f)}
            <input
              required={f !== 'memberId'}
              name={f}
              type={f === 'expiresOn' ? 'date' : f === 'concentration' || f === 'volume' ? 'number' : 'text'}
              step="any"
              defaultValue={String((picked as unknown as Record<string, unknown>)?.[f] ?? '')}
            />
          </label>
        ))}
        {tab === 'mixtures' && (
          <fieldset>
            <legend>Registered products in this tank</legend>
            {part.map((x, i) => (
              <div key={i} className="fr-picker">
                <label>
                  Product
                  <select
                    required
                    value={x.productId}
                    onChange={(e) =>
                      setPart(part.map((v, n) => (i === n ? { ...v, productId: e.target.value } : v)))
                    }
                  >
                    <option value="">Choose product</option>
                    {catalog.products.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} · {p.registrationNumber}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Quantity
                  <input
                    required
                    type="number"
                    step="any"
                    value={x.quantity}
                    onChange={(e) =>
                      setPart(part.map((v, n) => (i === n ? { ...v, quantity: e.target.value } : v)))
                    }
                  />
                </label>
                <label>
                  Unit
                  <input
                    required
                    value={x.unit}
                    onChange={(e) =>
                      setPart(part.map((v, n) => (i === n ? { ...v, unit: e.target.value } : v)))
                    }
                  />
                </label>
                <button type="button" onClick={() => setPart(part.filter((_, n) => n !== i))}>
                  Remove
                </button>
              </div>
            ))}
            <button
              type="button"
              onClick={() => setPart([...part, { productId: '', quantity: '', unit: '' }])}
            >
              Add ingredient
            </button>
          </fieldset>
        )}
        <button disabled={busy || (tab === 'mixtures' && !part.length)}>Save record</button>
      </form>
      <Alert>{err}</Alert>
      <Feedback>{status}</Feedback>
    </section>
  );
}
type Treatment = {
  id: string;
  jobId: string;
  jobNumber: string;
  appliedAt: string;
  address: string;
  mixture: { name: string };
  treatment: { applicator: string; details: string; license: { number: string } };
  quantity: string;
  unit: string;
  method: string;
  weather: string;
};
export function Treatments({ job }: { job?: Parent }) {
  const [records, setRecords] = useState<Treatment[]>([]),
    [options, setOptions] = useState<{ members: Item[]; licenses: License[]; mixtures: Item[] }>({
      members: [],
      licenses: [],
      mixtures: []
    }),
    [epoch, refresh] = useState(0),
    [from, setFrom] = useState(''),
    [through, setThrough] = useState(''),
    [sort, setSort] = useState('newest'),
    [offset, page] = useState(0),
    [err, setErr] = useState(''),
    [status, setStatus] = useState(''),
    [busy, setBusy] = useState(false);
  const jobId = job?.id;
  useEffect(() => {
    let live = true;
    if (jobId)
      graph<{ treatmentChoices: typeof options }>(
        'query($j:ID!){treatmentChoices(jobId:$j){members{id name} licenses{id holder number memberId expiresOn} mixtures{id name}}}',
        { j: jobId }
      )
        .then((r) => live && setOptions(r.treatmentChoices))
        .catch((x) => live && setErr(message(x)));
    return () => {
      live = false;
    };
  }, [jobId]);
  useEffect(() => {
    let live = true;
    graph<{ chemicalReport: Treatment[] }>(
      'query($f:TreatmentFilter!){chemicalReport(filter:$f){id jobId jobNumber appliedAt address mixture{name} treatment{applicator details license{number}} quantity unit method weather}}',
      { f: { jobId, from: from || undefined, through: through || undefined, sort, limit: 50, offset } }
    )
      .then((r) => live && setRecords(r.chemicalReport))
      .catch((x) => live && setErr(message(x)));
    return () => {
      live = false;
    };
  }, [jobId, epoch, sort, from, through, offset]);
  async function record(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = e.currentTarget,
      values = Object.fromEntries(new FormData(f));
    setErr('');
    setBusy(true);
    try {
      await graph('mutation($i:ChemicalTreatmentInput!){logChemicalApplication(input:$i){id}}', {
        i: {
          commandId: command(),
          jobId,
          ...values,
          appliedAt: new Date(String(values.appliedAt)).toISOString()
        }
      });
      refresh((v) => v + 1);
      f.reset();
      setStatus('Treatment recorded.');
    } catch (x) {
      setErr(message(x));
    } finally {
      setBusy(false);
    }
  }
  const csv = new URLSearchParams({ sort });
  if (jobId) csv.set('jobId', jobId);
  if (from) csv.set('from', from);
  if (through) csv.set('through', through);
  return (
    <div className="fr-stack">
      {jobId && (
        <form onSubmit={record} className="form fr-panel">
          <h2>Record chemical treatment</h2>
          <div className="fr-picker">
            <label>
              Applicator
              <select name="applicatorId" required>
                <option value="">Choose applicator</option>
                {options.members.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              License
              <select name="licenseId" required>
                <option value="">Choose license</option>
                {options.licenses.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.holder} · {m.number} · {m.expiresOn}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Mixture
              <select name="mixtureId" required>
                <option value="">Choose mixture</option>
                {options.mixtures.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="fr-picker">
            <label>
              Applied at (local time)
              <input type="datetime-local" name="appliedAt" required />
            </label>
            <label>
              Quantity applied
              <input type="number" step="any" name="quantity" required />
            </label>
            <label>
              Unit
              <input name="unit" required />
            </label>
          </div>
          <label>
            Application method
            <input name="method" required />
          </label>
          <label>
            Weather
            <input name="weather" required />
          </label>
          <label>
            Application details
            <textarea name="details" required />
          </label>
          <button disabled={busy}>Record treatment</button>
        </form>
      )}
      <section className="fr-panel">
        <h2>Treatment report</h2>
        <div className="fr-picker">
          <label>
            From
            <input
              type="date"
              value={from}
              onChange={(e) => {
                page(0);
                setFrom(e.target.value);
              }}
            />
          </label>
          <label>
            Through
            <input
              type="date"
              value={through}
              onChange={(e) => {
                page(0);
                setThrough(e.target.value);
              }}
            />
          </label>
          <label>
            Sort
            <select
              value={sort}
              onChange={(e) => {
                page(0);
                setSort(e.target.value);
              }}
            >
              <option value="newest">Newest first</option>
              <option value="oldest">Oldest first</option>
              <option value="address">Address</option>
            </select>
          </label>
        </div>
        <a href={'/api/field-records/treatments/csv?' + csv} download>
          Download filtered CSV
        </a>
        {!records.length && <p>No treatments match these filters.</p>}
        <div className="fr-stack">
          {records.map((r) => (
            <article key={r.id} className="fr-treatment">
              <strong>
                Job {r.jobNumber} · {r.address}
              </strong>
              <p>
                {new Date(r.appliedAt).toLocaleString()} · {r.treatment.applicator} · License{' '}
                {r.treatment.license.number}
              </p>
              <p>
                {r.mixture.name} · {r.quantity} {r.unit} · {r.method} · {r.weather}
              </p>
              <p>{r.treatment.details}</p>
              <Share parent={{ kind: 'job', id: r.jobId }} kind="treatment" documentId={r.id} />
            </article>
          ))}
        </div>
        {(records.length === 50 || offset > 0) && (
          <div className="actions">
            <button disabled={!offset} onClick={() => page(offset - 50)}>
              Previous
            </button>
            <button disabled={records.length < 50} onClick={() => page(offset + 50)}>
              Next
            </button>
          </div>
        )}
      </section>
      <Alert>{err}</Alert>
      <Feedback>{status}</Feedback>
    </div>
  );
}
export function Measurement({ propertyId }: { propertyId: string }) {
  const [fields, setFields] = useState<
      {
        definitionId: string;
        name: string;
        fieldType: string;
        revision: number;
        value: string | null;
        unit: string | null;
      }[]
    >([]),
    [url, setUrl] = useState(''),
    [selected, setSelected] = useState(''),
    [epoch, reload] = useState(0),
    [err, setErr] = useState(''),
    [success, setSuccess] = useState('');
  useEffect(() => {
    let live = true;
    graph<{ propertyMeasurementFields: { mapUrl: string; fields: typeof fields } }>(
      'query($p:ID!){propertyMeasurementFields(propertyId:$p){mapUrl fields{definitionId name fieldType revision value unit}}}',
      { p: propertyId }
    )
      .then((x) => {
        if (live) {
          setUrl(x.propertyMeasurementFields.mapUrl);
          setFields(x.propertyMeasurementFields.fields);
        }
      })
      .catch((e) => live && setErr(message(e)));
    return () => {
      live = false;
    };
  }, [propertyId, epoch]);
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const field = fields.find((f) => f.definitionId === selected);
    if (!field) return;
    const data = Object.fromEntries(new FormData(e.currentTarget));
    try {
      await graph('mutation($i:PropertyMeasurementInput!){recordMapMeasurement(input:$i){id revision}}', {
        i: {
          commandId: command(),
          definitionId: selected,
          propertyId,
          expectedRevision: field.revision,
          kind: field.fieldType === 'area' ? 'area' : 'distance',
          ...data
        }
      });
      reload((v) => v + 1);
      setSuccess('Property field updated.');
    } catch (x) {
      setErr(message(x));
    }
  }
  return (
    <form className="form fr-panel" onSubmit={save}>
      <h2>Property measurement</h2>
      {url && (
        <a href={url} target="_blank" rel="noreferrer">
          Measure in Google Maps
        </a>
      )}
      <label>
        Property field
        <select required value={selected} onChange={(e) => setSelected(e.target.value)}>
          <option value="">Choose a numeric or area field</option>
          {fields.map((f) => (
            <option key={f.definitionId} value={f.definitionId}>
              {f.name} · {f.fieldType}
            </option>
          ))}
        </select>
      </label>
      {!fields.length && <p>Add a numeric or area property field in custom field settings.</p>}
      <label>
        Measured quantity
        <input required type="number" step="any" min="0" name="quantity" />
      </label>
      <label>
        Unit
        <input required name="unit" />
      </label>
      <button disabled={!selected}>Save measurement</button>
      <Alert>{err}</Alert>
      <Feedback>{success}</Feedback>
    </form>
  );
}
