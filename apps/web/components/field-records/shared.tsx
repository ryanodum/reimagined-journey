'use client';
import { useEffect, useState, type FormEvent } from 'react';
import { graph, message } from '../../lib/staff';
import { Alert, Feedback } from '../ui';
export { graph, message, Alert, Feedback };
export type Parent = { kind: string; id: string };
export type Choice = Parent & { name: string; propertyId: string | null };
export type Asset = { id: string; name: string; mimeType: string; byteCount: number };
export type Mark = {
  kind: 'stroke' | 'rectangle' | 'ellipse' | 'text';
  color: string;
  width: number;
  points: { x: number; y: number }[];
  text?: string;
};
export const command = () => crypto.randomUUID();
export const src = (parent: Parent, id: string) =>
  '/api/field-records/' + parent.kind + '/' + parent.id + '/assets/' + id;
export async function upload(parent: Parent, purpose: 'note' | 'checklist', file: File) {
  const max = purpose === 'note' ? 500000000 : 49999999;
  if (!file.size || file.size > max) throw new Error('The attachment exceeds the allowed size.');
  const resp = await fetch(
    '/api/field-records/' + parent.kind + '/' + parent.id + '/assets?purpose=' + purpose,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'x-command-id': command(),
        'x-field-filename': encodeURIComponent(file.name),
        'x-field-mime': file.type || 'application/octet-stream'
      },
      body: file
    }
  );
  if(!resp.ok){
    const issue=await resp.json().catch(()=>null) as {error?:{message?:string}}|null;
    throw new Error(issue?.error?.message??'The file could not be uploaded. Check its type, size and destination.');
  }
  return (await resp.json()) as Asset;
}
export function Picker({
  onSelect,
  kinds = ['visit', 'job', 'assessment', 'client', 'request', 'quote', 'invoice']
}: {
  onSelect: (c: Choice | null) => void;
  kinds?: string[];
}) {
  const [kind, setKind] = useState(kinds[0]),
    [search, setSearch] = useState(''),
    [offset, setOffset] = useState(0),
    [rows, setRows] = useState<Choice[]>([]),
    [more, setMore] = useState(false),
    [chosen, setChosen] = useState(''),
    [err, setErr] = useState('');
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      graph<{ workRecordChoices: { items: Choice[]; hasMore: boolean } }>(
        'query($kind:String!,$search:String!,$offset:Int!){workRecordChoices(kind:$kind,search:$search,offset:$offset){hasMore items{id name kind propertyId}}}',
        { kind, search, offset }
      )
        .then((r) => {
          if (live) {
            setRows(r.workRecordChoices.items);
            setMore(r.workRecordChoices.hasMore);
            setErr('');
          }
        })
        .catch((e) => live && setErr(message(e)));
    }, 120);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [kind, search, offset]);
  const clear = () => {
    setChosen('');
    onSelect(null);
  };
  return (
    <div className="fr-picker">
      <label>
        Record type
        <select
          value={kind}
          onChange={(e) => {
            setKind(e.target.value);
            setOffset(0);
            clear();
          }}
        >
          {kinds.map((k) => (
            <option key={k}>{k}</option>
          ))}
        </select>
      </label>
      <label>
        Search records
        <input
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setOffset(0);
            clear();
          }}
        />
      </label>
      <label>
        Record
        <select
          aria-label="Record"
          value={chosen}
          onChange={(e) => {
            setChosen(e.target.value);
            onSelect(rows.find((r) => r.id === e.target.value) ?? null);
          }}
        >
          <option value="">Choose a record</option>
          {rows.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
      </label>
      {(more || offset > 0) && (
        <div className="actions">
          <button
            type="button"
            disabled={!offset}
            onClick={() => {
              clear();
              setOffset(offset - 50);
            }}
          >
            Previous
          </button>
          <button
            type="button"
            disabled={!more}
            onClick={() => {
              clear();
              setOffset(offset + 50);
            }}
          >
            Next
          </button>
        </div>
      )}
      <Alert>{err}</Alert>
    </div>
  );
}
export function Share({ parent, kind, documentId }: { parent: Parent; kind: string; documentId: string }) {
  const [open, setOpen] = useState(false),
    [contacts, setContacts] = useState<{ id: string; name: string; email: string }[]>([]),
    [to, setTo] = useState(''),
    [body, setBody] = useState(''),
    [busy, setBusy] = useState(false),
    [status, setStatus] = useState(''),
    [err, setErr] = useState('');
  const parentInput = { kind: parent.kind, id: parent.id };
  async function start() {
    setOpen(true);
    setErr('');
    try {
      const res = await graph<{ fieldRecipients: typeof contacts }>(
        'query($p:WorkParent!){fieldRecipients(parent:$p){id name email}}',
        { p: parentInput }
      );
      setContacts(res.fieldRecipients);
      setTo(res.fieldRecipients[0]?.id ?? '');
    } catch (e) {
      setErr(message(e));
    }
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      await graph('mutation($i:FieldShareInput!){queueFieldShare(input:$i){id state}}', {
        i: { parent: parentInput, kind, documentId, message: body, contactId: to, commandId: command() }
      });
      setOpen(false);
      setStatus('Email queued for delivery.');
    } catch (x) {
      setErr(message(x));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div>
      <button type="button" onClick={() => (open ? setOpen(false) : void start())}>
        {open ? 'Close email' : kind === 'note' ? 'Email attachments' : 'Email to client'}
      </button>
      {open && (
        <form className="form" onSubmit={submit}>
          <label>
            Recipient
            <select required value={to} onChange={(e) => setTo(e.target.value)}>
              <option value="">Choose a permitted address</option>
              {contacts.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} · {c.email}
                </option>
              ))}
            </select>
          </label>
          <label>
            Message
            <textarea required value={body} onChange={(e) => setBody(e.target.value)} />
          </label>
          <button disabled={busy || !to}>Send email</button>
        </form>
      )}
      <Alert>{err}</Alert>
      <Feedback>{status}</Feedback>
    </div>
  );
}
