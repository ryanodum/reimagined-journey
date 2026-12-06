'use client';
import { useEffect, useState } from 'react';
import { graph, message, titleCase } from '../lib/staff';
import { Alert, Feedback } from './ui';
import { RecordCustomFields, type FieldEntity, type FieldType } from './RecordCustomFields';
const kinds: FieldEntity[] = ['client', 'property', 'quote', 'job', 'invoice', 'member'];
const types: FieldType[] = ['text', 'numeric', 'area', 'date', 'dropdown', 'boolean'];
type Definition = {
  id: string;
  name: string;
  fieldType: FieldType;
  options: string[] | null;
  revision: number;
  clientVisible: boolean;
  reportVisible: boolean;
  transferable: boolean;
};
const initial = {
  id: '',
  name: '',
  fieldType: 'text' as FieldType,
  options: null,
  revision: 0,
  clientVisible: false,
  reportVisible: true,
  transferable: false,
};
export function CustomFieldSettings() {
  const [kind, setKind] = useState<FieldEntity>('client'),
    [fields, setFields] = useState<Definition[]>([]),
    [form, setForm] = useState<Definition>(initial),
    [choices, setChoices] = useState(''),
    [reload, setReload] = useState(0),
    [editing, setEditing] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [record, setRecord] = useState(''),
    [target, setTarget] = useState('');
  useEffect(() => {
    let current = true;
    setBusy(true);
    setFields([]);
    setError('');
    graph<{ customFieldDefinitions: Definition[] }>(
      'query ListFields($kind:FieldEntityKind!){customFieldDefinitions(entityKind:$kind){id name fieldType options revision clientVisible reportVisible transferable}}',
      { kind },
    )
      .then((d) => {
        if (current) setFields(d.customFieldDefinitions);
      })
      .catch((e) => {
        if (current) setError(message(e));
      })
      .finally(() => {
        if (current) setBusy(false);
      });
    return () => {
      current = false;
    };
  }, [kind, reload]);
  function edit(field: Definition) {
    setForm(field);
    setChoices(field.options?.join('\n') ?? '');
    setEditing(true);
    setNotice('');
    setError('');
  }
  return (
    <>
      <header className="pagehead">
        <div>
          <h1>Custom fields</h1>
          <p className="subtitle">Manage the details your team records on customers, work and billing.</p>
        </div>
      </header>
      <section className="panel">
        <div className="split">
          <label>
            Record type
            <select
              value={kind}
              onChange={(e) => {
                setKind(e.target.value as FieldEntity);
                setEditing(false);
                setTarget('');
                setRecord('');
                setNotice('');
              }}
            >
              {kinds.map((k) => (
                <option value={k} key={k}>
                  {k === 'member' ? 'Team member' : titleCase(k)}
                </option>
              ))}
            </select>
          </label>
          <button className="primary" disabled={busy} onClick={() => edit(initial)}>
            Add field
          </button>
        </div>
        <Alert>{error}</Alert>
        <Feedback>{notice}</Feedback>
        {busy ? (
          <p role="status">Loading…</p>
        ) : (
          <ul className="list">
            {fields.map((f) => (
              <li className="detail-row" key={f.id}>
                <div className="row-content">
                  <strong>{f.name}</strong>
                  <p>
                    {titleCase(f.fieldType)}
                    {f.transferable ? ' · Transfers forward' : ''}
                    {f.clientVisible ? ' · Customer visible' : ''}
                    {f.reportVisible ? ' · In reports' : ''}
                  </p>
                </div>
                <button className="text-button" onClick={() => edit(f)}>
                  Edit {f.name}
                </button>
              </li>
            ))}
          </ul>
        )}
        {editing && (
          <form
            className="form"
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              setError('');
              try {
                await graph(
                  'mutation SaveField($input:DefineCustomFieldInput!){defineCustomField(input:$input){id revision}}',
                  {
                    input: {
                      requestId: crypto.randomUUID(),
                      id: form.id || null,
                      expectedRevision: form.revision,
                      name: form.name,
                      fieldType: form.fieldType,
                      entityKind: kind,
                      options:
                        form.fieldType === 'dropdown'
                          ? choices
                              .split('\n')
                              .map((x) => x.trim())
                              .filter(Boolean)
                          : null,
                      transferable: form.transferable,
                      clientVisible: form.clientVisible,
                      reportVisible: form.reportVisible,
                    },
                  },
                );
                setEditing(false);
                setNotice('Field saved.');
                setReload((n) => n + 1);
              } catch (err) {
                setError(message(err));
              } finally {
                setBusy(false);
              }
            }}
          >
            <h2>{form.id ? 'Edit field' : 'New field'}</h2>
            <div className="cols">
              <label>
                Field name
                <input
                  required
                  maxLength={255}
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                />
              </label>
              <label>
                Field type
                <select
                  disabled={!!form.id}
                  value={form.fieldType}
                  onChange={(e) => setForm({ ...form, fieldType: e.target.value as FieldType })}
                >
                  {types.map((t) => (
                    <option key={t} value={t}>
                      {titleCase(t)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {form.fieldType === 'dropdown' && (
              <label>
                Choices, one per line
                <textarea required rows={4} value={choices} onChange={(e) => setChoices(e.target.value)} />
              </label>
            )}
            {kind !== 'member' && (
              <>
                <label>
                  <input
                    type="checkbox"
                    checked={form.transferable}
                    disabled={fields.find((f) => f.id === form.id)?.transferable}
                    onChange={(e) => setForm({ ...form, transferable: e.target.checked })}
                  />{' '}
                  Transfer to subsequent work records (permanent)
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={form.clientVisible}
                    onChange={(e) => setForm({ ...form, clientVisible: e.target.checked })}
                  />{' '}
                  Show on customer documents
                </label>
              </>
            )}
            <label>
              <input
                type="checkbox"
                checked={form.reportVisible}
                onChange={(e) => setForm({ ...form, reportVisible: e.target.checked })}
              />{' '}
              Include in reports
            </label>
            <div className="actions">
              <button className="primary" disabled={busy}>
                Save field
              </button>
              <button type="button" className="secondary" onClick={() => setEditing(false)}>
                Cancel
              </button>
            </div>
          </form>
        )}
      </section>
      <section className="panel">
        <h2>Record values</h2>
        <form
          className="form"
          onSubmit={(e) => {
            e.preventDefault();
            setTarget(record.trim());
          }}
        >
          <label>
            {kind === 'member' ? 'Team member' : titleCase(kind)} ID
            <input value={record} required onChange={(e) => setRecord(e.target.value)} />
          </label>
          <div className="actions">
            <button className="secondary">Open record fields</button>
          </div>
        </form>
        {target && <RecordCustomFields key={kind + target} entityKind={kind} entityId={target} />}
      </section>
    </>
  );
}
