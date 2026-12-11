'use client';

import { clientImportMaxBytes, decodeCsv, mapHeaders, detectSource, clientAliases, currencyMinor, type SourceFormat } from '../../../packages/contracts/src/competitor-csv';
import { useWebLocale } from './WebLocale';
import { parseCsv, downloadCsv } from '../lib/import-csv';
import { useOffice } from './workspace/OfficeContext';
import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import { graph, staffPost, message } from '../lib/staff';
import { Alert, Feedback, Icon } from './ui';
import { useWorkspace } from './WorkspaceContext';

type Person = { id: string; displayName: string; revision: number };
type Place = { id: string; addressLine: string; city: string; label: string | null; revision: number };
type Output = { name: string; contentBase64: string };
type Mode = 'import' | 'export' | 'clients' | 'properties';
const fields = [
  'clientId','groupKey','archived','lifecycle','encoding','firstName','lastName','companyName','openingBalance',
  'displayName',
  'kind',
  'email',
  'phone',
  'addressLine',
  'city',
  'region',
  'postalCode',
  'countryCode',
  'tags',
  'openingBalanceMinor',
  'contacts',
  'properties',
  'customFields', ...Object.keys(clientAliases).filter(f=>!['displayName','firstName','lastName','companyName','email','phone','addressLine','city','region','postalCode','countryCode','lifecycle','openingBalance'].includes(f)),
];
const mergeFields =
  'mergeId primaryId secondaryId contactsCopied propertiesCopied disabledPaymentMethods revokedBankAuthorizations pausedAutopayInstructions';
const mergeClientMutation =
  'mutation MergeClient($input:MergeClientsInput!){mergeClients(input:$input){' + mergeFields + '}}';
const mergePropertyMutation =
  'mutation MergeProperty($input:MergePropertiesInput!){mergeProperties(input:$input){' + mergeFields + '}}';
type MergeSummary = {
  primaryId: string;
  contactsCopied: number;
  propertiesCopied: number;
  disabledPaymentMethods: number;
  revokedBankAuthorizations: number;
  pausedAutopayInstructions: number;
};

function CustomerPicker({
  label,
  value,
  change,
}: {
  label: string;
  value: Person | null;
  change: (p: Person | null) => void;
}) {
  const [search, setSearch] = useState(''),
    [options, setOptions] = useState<Person[]>([]),
    [error, setError] = useState('');
  useEffect(() => {
    let alive = true;
    const timer = setTimeout(() => {
      graph<{ clientDirectory: Person[] }>(
        'query Choices($search:String!){clientDirectory(search:$search,limit:50){id displayName revision}}',
        { search },
      )
        .then((r) => {
          if (alive) {
            setOptions(r.clientDirectory);
            setError('');
          }
        })
        .catch((e) => {
          if (alive) setError(message(e));
        });
    }, 180);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [search]);
  const choices = value && !options.some((p) => p.id === value.id) ? [value, ...options] : options;
  return (
    <fieldset className="form">
      <legend>{label}</legend>
      <label>
        Search clients
        <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} />
      </label>
      <label>
        Client
        <select
          value={value?.id ?? ''}
          onChange={(e) => change(choices.find((p) => p.id === e.target.value) ?? null)}
          required
        >
          <option value="">Choose a client</option>
          {choices.map((p) => (
            <option key={p.id} value={p.id}>
              {p.displayName} · {p.id.slice(-8)}
            </option>
          ))}
        </select>
      </label>
      <Alert>{error}</Alert>
    </fieldset>
  );
}

function dataURL(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener('load', () => resolve(String(reader.result).split(',')[1]));
    reader.addEventListener('error', () => reject(new Error('The file could not be read.')));
    reader.readAsDataURL(file);
  });
}
function download(file: Output) {
  const bytes = Uint8Array.from(atob(file.contentBase64), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(
    new Blob([bytes], { type: file.name.endsWith('.vcf') ? 'text/vcard' : 'text/csv;charset=utf-8' }),
  );
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function CustomerDataTools() {
  const { card } = useOffice();
  const { locale } = useWebLocale();
  const [report, setReport] = useState(''),
    [skipInvalid, setSkipInvalid] = useState(false);
  const { role } = useWorkspace();
  const [mode, setMode] = useState<Mode>('import'),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const [file, setFile] = useState<File | null>(null),
    [format, setFormat] = useState('csv'),
    [filter, setFilter] = useState('');
  const [mapping, setMapping] = useState<{ header: string; field: string }[]>([]),
    [outputs, setOutputs] = useState<Output[]>([]);
  const [table, setTable] = useState<string[][]>([]),
    [preset, setPreset] = useState<SourceFormat>('auto');
  const guided = mode === 'import' && format === 'csv';
  useEffect(() => {
    let live = true;
    setTable([]);
    setMapping([]);
    if (guided && file)
      void (async () => {
        if (file.size > clientImportMaxBytes) throw Error('Choose a file up to 12 MB.');
        const parsed = parseCsv(decodeCsv(new Uint8Array(await file.arrayBuffer())));
        if (parsed.length > 25001) throw Error('Import up to 25,000 customers.');
        const mapped =
          detectSource(parsed[0], fields, preset) === 'fieldwork'
            ? parsed[0].map((h) => (fields.includes(h.trim()) ? h.trim() : ''))
            : mapHeaders(parsed[0], fields, clientAliases);
        if (live) {
          setError('');
          setTable(parsed);
          setMapping(parsed[0].map((header, i) => ({ header, field: mapped[i] })));
        }
      })().catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [guided, file, preset]);
  const [serverRow, setServerRow] = useState<{ number: number; reason: string }>();
  useEffect(() => setServerRow(undefined), [file, mapping]);
  const preview = useMemo(() => {
    const digits = new Intl.NumberFormat('en', {
      style: 'currency',
      currency: card?.currency || 'USD'
    }).resolvedOptions().maximumFractionDigits;
    const [headers = [], ...data] = table;
    const indices = mapping.map((c) => headers.indexOf(c.header));
    const rows = data.map((values, i) => {
      const errors: string[] = [],
        row: Record<string, string> = {};
      if (values.length !== headers.length) errors.push('Column count differs from header.');
      mapping.forEach((col, n) => {
        if (col.field) row[col.field] = values[indices[n]] || '';
      });
      row.displayName ||= [row.firstName, row.lastName].filter(Boolean).join(' ') || row.companyName;
      if (!row.displayName?.trim()) errors.push('Missing customer name.');
      if (row.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email.trim())) errors.push('Invalid email.');
      if (row.openingBalance)
        try {
          row.openingBalanceMinor = currencyMinor(row.openingBalance, digits);
        } catch {
          errors.push('Invalid opening balance.');
        }
      return { number: i + 2, values, row, errors };
    });
    const rejected = serverRow && rows.find((row) => row.number === serverRow.number);
    if (rejected && serverRow) rejected.errors.push(serverRow.reason);
    return rows;
  }, [table, mapping, card?.currency, serverRow]);
  const failed = preview.filter((r) => r.errors.length);
  const [primary, setPrimary] = useState<Person | null>(null),
    [secondary, setSecondary] = useState<Person | null>(null),
    [places, setPlaces] = useState<Place[]>([]);
  const [first, setFirst] = useState(''),
    [second, setSecond] = useState(''),
    [confirmed, setConfirmed] = useState(false);
  const key = useRef<{ signature: string; id: string } | null>(null);
  const [historyId, setHistoryId] = useState('');
  useEffect(() => {
    let alive = true;
    setPlaces([]);
    setFirst('');
    setSecond('');
    if (mode === 'properties' && primary) {
      graph<{ clientDetail: { properties: Place[] } }>(
        'query Properties($id:ID!){clientDetail(clientId:$id){properties{id label addressLine city revision}}}',
        { id: primary.id },
      )
        .then((r) => {
          if (alive) setPlaces(r.clientDetail.properties);
        })
        .catch((e) => {
          if (alive) setError(message(e));
        });
    }
    return () => {
      alive = false;
    };
  }, [mode, primary]);
  function resetResult() {
    setNotice('');
    setReport('');
    setError('');
    setOutputs([]);
    setHistoryId('');
    setConfirmed(false);
  }
  function changeMode(next: Mode) {
    resetResult();
    setMode(next);
    setFormat('csv');
    setFile(null);
    setMapping([]);
  }
  function requestId(signature: unknown) {
    const encoded = JSON.stringify(signature);
    if (key.current?.signature !== encoded) key.current = { signature: encoded, id: crypto.randomUUID() };
    return key.current.id;
  }
  async function submit() {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (mode === 'import') {
        if (!file || file.size > clientImportMaxBytes || file.size === 0)
          throw new Error('Choose a non-empty file up to 12 MB.');
        if(guided && (!preview.length || (!skipInvalid && failed.length)))throw Error('Resolve the row errors before importing.');
        const contentBase64 = await dataURL(file);
        const input = {format,contentBase64,mapping:mapping.length ? mapping : undefined,sourceFormat:guided ? preset : undefined,skipInvalid};
        type Receipt = {createdCount:number;updatedCount:number;errorReportCsv:string|null};
        const response = await staffPost<{data?:{importClients:Receipt}; errors?:{message:string;extensions?:{errorReportCsv?:string}}[]}>('graphql',{
          query:'mutation Import($input:ImportClientsInput!){importClients(input:$input){createdCount updatedCount errorReportCsv}}',
          variables:{input:{...input,requestId:requestId([mode,input])}}});
        const issue=response.errors?.[0];
        if(issue || !response.data) {
          setReport(issue?.extensions?.errorReportCsv || '');
          throw Error(issue?.message || 'Import failed.');
        }
        const r=response.data;
        setReport(r.importClients.errorReportCsv || '');
        setNotice(
          'Import complete. ' +
            r.importClients.createdCount +
            ' clients created and ' +
            r.importClients.updatedCount +
            ' updated.',
        );
      } else if (mode === 'export') {
        const input = { format, tag: filter.trim() || undefined };
        const r = await graph<{ exportClients: { clientCount: number; files: Output[] } }>(
          'mutation Export($input:ExportClientsInput!){exportClients(input:$input){clientCount files{name contentBase64}}}',
          { input: { ...input, requestId: requestId([mode, input]) } },
        );
        setOutputs(r.exportClients.files);
        setNotice(r.exportClients.clientCount + ' clients exported.');
      } else {
        if (!primary || !confirmed) throw new Error('Select and review both records.');
        let summary: MergeSummary;
        if (mode === 'clients') {
          if (!secondary || primary.id === secondary.id) throw new Error('Choose two different clients.');
          const input = {
            primaryClientId: primary.id,
            secondaryClientId: secondary.id,
            expectedPrimaryRevision: primary.revision,
            expectedSecondaryRevision: secondary.revision,
          };
          const result = await graph<{ mergeClients: MergeSummary }>(mergeClientMutation, {
            input: { ...input, requestId: requestId([mode, input]) },
          });
          summary = result.mergeClients;
        } else {
          const a = places.find((p) => p.id === first),
            b = places.find((p) => p.id === second);
          if (!a || !b || a.id === b.id) throw new Error('Choose two different properties.');
          const input = {
            clientId: primary.id,
            primaryPropertyId: a.id,
            secondaryPropertyId: b.id,
            expectedPrimaryRevision: a.revision,
            expectedSecondaryRevision: b.revision,
          };
          const result = await graph<{ mergeProperties: MergeSummary }>(mergePropertyMutation, {
            input: { ...input, requestId: requestId([mode, input]) },
          });
          summary = result.mergeProperties;
        }
        setHistoryId(primary.id);
        setNotice(
          mode === 'clients'
            ? 'Merged into ' +
                primary.displayName +
                '. ' +
                summary.contactsCopied +
                ' contacts and ' +
                summary.propertiesCopied +
                ' properties copied. ' +
                summary.disabledPaymentMethods +
                ' saved methods disabled, ' +
                summary.revokedBankAuthorizations +
                ' bank consents revoked and ' +
                summary.pausedAutopayInstructions +
                ' automatic collections paused.'
            : 'Properties merged. ' + summary.contactsCopied + ' contact links carried forward.',
        );
        setPrimary(null);
        setSecondary(null);
        setConfirmed(false);
      }
      key.current = null;
    } catch (e) {
      const reason=message(e), failedRow=/\brow (\d+)/i.exec(reason);
      if(guided && failedRow)setServerRow({number:Number(failedRow[1]),reason});
      setError(reason);
    } finally {
      setBusy(false);
    }
  }
  if (!['owner', 'admin'].includes(role))
    return (
      <>
        <h1>Customer data tools</h1>
        <p>Contact an account administrator to manage customer transfers.</p>
      </>
    );
  return (
    <>
      <Link className="back" href="/clients">
        <Icon name="back" />
        Client directory
      </Link>
      <header className="pagehead">
        <h1>Customer data tools</h1>
      </header>
      <div className="actions" aria-label="Customer data operation">
        {(
          [
            ['import', 'Import clients'],
            ['export', 'Export clients'],
            ['clients', 'Merge clients'],
            ['properties', 'Merge properties'],
          ] as const
        ).map(([v, label]) => (
          <button
            key={v}
            disabled={busy}
            aria-pressed={mode === v}
            className={mode === v ? 'primary' : 'secondary'}
            onClick={() => changeMode(v)}
          >
            {label}
          </button>
        ))}
      </div>
      <form
        className="form panel active-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <fieldset className="form" disabled={busy}>
          {(mode === 'import' || mode === 'export') && (
            <label>
              File format
              <select
                value={format}
                onChange={(e) => {
                  resetResult();
                  setFormat(e.target.value);
                }}
              >
                {(mode === 'import' ? ['csv', 'tsv', 'psv', 'vcard'] : ['csv', 'vcard']).map((v) => (
                  <option key={v} value={v}>
                    {v === 'vcard' ? 'vCard' : v.toUpperCase()}
                  </option>
                ))}
              </select>
            </label>
          )}
          {mode === 'import' && (
            <>
              <label>
                Customer file
                <input
                  required
                  type="file"
                  accept=".csv,.tsv,.psv,.vcf,.vcard,text/csv,text/vcard"
                  onChange={(e) => {
                    setFile(e.target.files?.[0] ?? null);
                    resetResult();
                  }}
                />
              </label>
              <p>
                Files can be up to 12 MB. Delimited files accept up to 25,000 rows. Use a displayName
                header or map a source column to it.
              </p>
              {guided && <>
                <label>Column preset<select value={preset} onChange={e=>setPreset(e.target.value as SourceFormat)}>
                  <option value="auto">Auto-map headers</option><option value="jobber">Jobber export</option><option value="housecall_pro">Housecall Pro export</option><option value="spreadsheet">{locale==='es'?'CSV de Excel / hoja de cálculo':'Excel / Spreadsheet CSV'}</option>
                </select></label>
                <label><input type="checkbox" checked={skipInvalid} onChange={e=>setSkipInvalid(e.target.checked)}/>{locale==='es'?'Omitir filas inválidas y descargar errores':'Skip invalid rows and download errors'}</label>
                <button type="button" onClick={()=>downloadCsv('customer-template.csv',[['Customer name','Email','Street','City','Country','Opening balance'],['Example Customer','client@example.com','123 Main St','Albany','US','0.00']])}>Download template CSV</button>
                {preview.length>0 && <><h3>Preview · {preview.length} rows</h3><table><thead><tr><th>Row</th><th>Customer</th><th>Email</th><th>Opening balance (minor units)</th><th>Validation</th></tr></thead>
                  <tbody>{preview.slice(0,10).map(r=><tr key={r.number}><td>{r.number}</td><td>{r.row.displayName}</td><td>{r.row.email}</td><td>{r.row.openingBalanceMinor}</td><td>{r.errors.join(' ') || 'Ready'}</td></tr>)}</tbody></table></>}
                {!!failed.length && <><p role="alert">{failed.length} rows need changes.</p><button type="button" onClick={()=>downloadCsv('failed-customers.csv',[[...table[0],'Errors'],...failed.map(r=>[...r.values,r.errors.join(' ')])])}>Download failed rows CSV</button></>}
              </>}
              {format !== 'vcard' && (
                <details>
                  <summary>Map column names</summary>
                  {mapping.map((row, i) => (
                    <div key={i} className="cols">
                      <label>
                        Source header
                        <input
                          required
                          value={row.header}
                          onChange={(e) =>
                            setMapping((a) =>
                              a.map((r, n) => (n === i ? { ...r, header: e.target.value } : r)),
                            )
                          }
                        />
                      </label>
                      <label>
                        Customer field
                        <select
                          value={row.field}
                          onChange={(e) =>
                            setMapping((a) =>
                              a.map((r, n) => (n === i ? { ...r, field: e.target.value } : r)),
                            )
                          }
                        >
                          <option value="">Ignore column</option>
                          {fields.map((f) => (
                            <option key={f}>{f}</option>
                          ))}
                        </select>
                      </label>
                      <button type="button" onClick={() => setMapping((a) => a.filter((_, n) => n !== i))}>
                        Remove mapping
                      </button>
                    </div>
                  ))}
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => setMapping((a) => [...a, { header: '', field: 'displayName' }])}
                  >
                    Add column mapping
                  </button>
                </details>
              )}
            </>
          )}
          {mode === 'export' && (
            <label>
              Filter by tag (optional)
              <input
                value={filter}
                onChange={(e) => {
                  setFilter(e.target.value);
                  resetResult();
                }}
              />
            </label>
          )}
          {(mode === 'clients' || mode === 'properties') && (
            <>
              <CustomerPicker
                label={mode === 'clients' ? 'Keep this client' : 'Property owner'}
                value={primary}
                change={(p) => {
                  setPrimary(p);
                  resetResult();
                }}
              />
              {mode === 'clients' ? (
                <CustomerPicker
                  label="Merge this client into the first"
                  value={secondary}
                  change={(p) => {
                    setSecondary(p);
                    resetResult();
                  }}
                />
              ) : (
                <>
                  {(['Keep this property', 'Merge this property into the first'] as const).map((label, i) => (
                    <label key={label}>
                      {label}
                      <select
                        required
                        value={i === 0 ? first : second}
                        onChange={(e) => {
                          (i === 0 ? setFirst : setSecond)(e.target.value);
                          setConfirmed(false);
                        }}
                      >
                        <option value="">Choose a property</option>
                        {places.map((p) => (
                          <option key={p.id} value={p.id}>
                            {[p.label, p.addressLine, p.city].filter(Boolean).join(' · ')}
                          </option>
                        ))}
                      </select>
                    </label>
                  ))}
                </>
              )}
              <p>
                {mode === 'clients'
                  ? 'The secondary profile is retired permanently. Its saved cards and bank consents are disabled, its Client Hub sessions are revoked, and its automatic collections pause. Existing work, communications and financial records keep their history. Reconcile external app mappings separately.'
                  : 'The secondary property is retired. Historical work keeps its original address and contact links become available on the surviving property.'}
              </p>
              <label className="check">
                <input
                  required
                  type="checkbox"
                  checked={confirmed}
                  onChange={(e) => setConfirmed(e.target.checked)}
                />
                I reviewed the records and confirm this permanent merge.
              </label>
            </>
          )}
          <button type="submit" className="primary" disabled={busy || (guided && (!preview.length || (!skipInvalid && !!failed.length)))}>
            {busy
              ? 'Working…'
              : {
                  import: 'Import file',
                  export: 'Prepare download',
                  clients: 'Merge clients',
                  properties: 'Merge properties',
                }[mode]}
          </button>
        </fieldset>
      </form>
      <Alert>{error}</Alert>
      <Feedback>{notice}</Feedback>
      {report && <a download="client-errors.csv" href={'data:text/csv;charset=utf-8,'+encodeURIComponent(report)}>{locale==='es'?'Descargar informe de errores':'Download error report'}</a>}
      {historyId && (
        <Link className="secondary" href={'/clients/' + historyId}>
          Open surviving client
        </Link>
      )}
      {outputs.length > 0 && (
        <ul>
          {outputs.map((f) => (
            <li key={f.name}>
              <button className="text-button" onClick={() => download(f)}>
                Download {f.name}
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
