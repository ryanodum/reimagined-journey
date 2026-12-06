'use client';
import { useState, useEffect } from 'react';
import { graph, message } from '../lib/staff';
import { Alert, Feedback } from './ui';
export type FieldEntity = 'client' | 'property' | 'job' | 'quote' | 'invoice' | 'member';
export type FieldType = 'text' | 'numeric' | 'area' | 'date' | 'boolean' | 'dropdown';
type Cell = {
  definitionId: string;
  name: string;
  fieldType: FieldType;
  options: string[] | null;
  value: string | null;
  unit: string | null;
  inherited: boolean;
  revision: number;
};
const list =
  'query Fields($entityKind:FieldEntityKind!,$entityId:ID!){customFieldAccess(entityKind:$entityKind,entityId:$entityId){editable canTransfer} recordCustomFields(entityKind:$entityKind,entityId:$entityId){definitionId name fieldType options value unit inherited revision}}';
export function RecordCustomFields({ entityKind, entityId }: { entityKind: FieldEntity; entityId: string }) {
  const [access, setAccess] = useState({ editable: false, canTransfer: false });
  const [open, setOpen] = useState(false),
    [rows, setRows] = useState<Cell[]>([]),
    [reload, setReload] = useState(0),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    let current = true;
    setBusy(true);
    setError('');
    setRows([]);
    graph<{ recordCustomFields: Cell[]; customFieldAccess: typeof access }>(list, { entityKind, entityId })
      .then((data) => {
        if (current) {
          setRows(data.recordCustomFields);
          setAccess(data.customFieldAccess);
        }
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
  }, [open, reload, entityKind, entityId]);
  async function transfer() {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const data = await graph<{ transferCustomFields: { copied: number } }>(
        'mutation Transfer($input:TransferCustomFieldsInput!){transferCustomFields(input:$input){copied}}',
        { input: { entityKind, entityId, requestId: crypto.randomUUID() } },
      );
      setNotice(data.transferCustomFields.copied + ' field values transferred.');
      setReload((n) => n + 1);
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  }
  return (
    <section className="record-section">
      <div className="split">
        <h2>Custom fields</h2>
        <button
          className="secondary"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
            setNotice('');
          }}
        >
          {open ? 'Hide fields' : 'Show fields'}
        </button>
      </div>
      {open && (
        <>
          <Alert>{error}</Alert>
          <Feedback>{notice}</Feedback>
          {busy ? (
            <p role="status">Loading custom fields…</p>
          ) : (
            <>
              {rows.length === 0 && !error && <p>No fields configured for this record.</p>}
              {rows.map((cell, i) =>
                cell.inherited || !access.editable ? (
                  <div className="detail-row" key={cell.definitionId + i}>
                    <div>
                      <strong>{cell.name}</strong>
                      <p>
                        {cell.fieldType === 'boolean' ? (cell.value === 'true' ? 'Yes' : 'No') : cell.value}{' '}
                        {cell.unit}
                      </p>
                    </div>
                    {cell.inherited && <small>Transferred</small>}
                  </div>
                ) : (
                  <FieldEditor
                    key={cell.definitionId + ':' + cell.revision}
                    cell={cell}
                    entityId={entityId}
                    entityKind={entityKind}
                    saved={() => {
                      setNotice('Field value saved.');
                      setReload((n) => n + 1);
                    }}
                  />
                ),
              )}
              {!error && access.canTransfer && (
                <button className="secondary" onClick={transfer}>
                  Transfer fields from linked records
                </button>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
function FieldEditor({
  cell,
  entityId,
  entityKind,
  saved,
}: {
  cell: Cell;
  entityId: string;
  entityKind: FieldEntity;
  saved: () => void;
}) {
  const [value, setValue] = useState(cell.value ?? ''),
    [unit, setUnit] = useState(cell.unit ?? ''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  return (
    <form
      className="form"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError('');
        const payload =
          cell.fieldType === 'boolean'
            ? { boolean: value === 'true' }
            : cell.fieldType === 'numeric'
              ? { decimal: value }
              : cell.fieldType === 'area'
                ? { decimal: value, unit }
                : cell.fieldType === 'date' ? { date: value } : { text: value };
        try {
          await graph(
            'mutation SaveValue($input:SetCustomFieldValueInput!){setCustomFieldValue(input:$input){id revision}}',
            {
              input: {
                requestId: crypto.randomUUID(),
                definitionId: cell.definitionId,
                entityId,
                entityKind,
                expectedRevision: cell.revision,
                ...payload,
              },
            },
          );
          saved();
        } catch (e) {
          setError(message(e));
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="cols">
        <label>
          {cell.name}
          {cell.fieldType === 'dropdown' || cell.fieldType === 'boolean' ? (
            <select required value={value} onChange={(e) => setValue(e.target.value)}>
              <option value="">Choose a value</option>
              {(cell.fieldType === 'boolean' ? ['true', 'false'] : (cell.options ?? [])).map((o) => (
                <option key={o} value={o}>
                  {cell.fieldType === 'boolean' ? (o === 'true' ? 'Yes' : 'No') : o}
                </option>
              ))}
            </select>
          ) : (
            <input
              required
              value={value}
              type={cell.fieldType === 'date' ? 'date' : 'text'}
              inputMode={cell.fieldType === 'area' || cell.fieldType === 'numeric' ? 'decimal' : 'text'}
              onChange={(e) => setValue(e.target.value)}
            />
          )}
        </label>
        {cell.fieldType === 'area' && (
          <label>
            Area unit
            <input required value={unit} onChange={(e) => setUnit(e.target.value)} placeholder="sq ft" />
          </label>
        )}
      </div>
      <Alert>{error}</Alert>
      <div className="actions">
        <button
          type="submit"
          className="secondary"
          disabled={busy || (cell.value === value && (cell.unit ?? '') === unit)}
        >
          {busy ? 'Saving…' : 'Save ' + cell.name}
        </button>
      </div>
    </form>
  );
}
