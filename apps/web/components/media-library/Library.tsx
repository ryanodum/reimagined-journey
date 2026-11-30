'use client';
import Link from 'next/link';
import { useState, useEffect, type FormEvent } from 'react';
import { graph, message, Alert, Feedback, Picker, type Choice, type Parent } from '../field-records/shared';
import './library.css';
type Item = {
  id: string;
  originKey: string;
  name: string;
  mimeType: string;
  byteCount: number;
  source: string;
  parentKind: string;
  parentId: string;
  propertyId: string | null;
  title: string;
  sourceAuthorName: string | null;
  uploaderName: string | null;
  createdAt: string;
  indexState: string;
};
type Filters = {
  propertyId?: string;
  source?: string;
  mime?: string;
  parentKind?: string;
  from?: string;
  through?: string;
};
type Page = { items: Item[]; nextCursor: string | null };
const fields =
  'id originKey name mimeType byteCount source parentKind parentId propertyId title sourceAuthorName uploaderName createdAt indexState';
const sourceNames: Record<string, string> = {
  upload: 'Client upload',
  note: 'Note attachment',
  checklist: 'Checklist photo',
  quote: 'Quote attachment'
};
function href(a: { id: string; originKey: string }, view = 'original') {
  return '/api/media-library/' + a.id + '?origin=' + encodeURIComponent(a.originKey) + '&view=' + view;
}
function bytes(n: number) {
  return new Intl.NumberFormat(undefined, {
    style: 'unit',
    unit: n >= 1000000 ? 'megabyte' : 'kilobyte',
    maximumFractionDigits: 1
  }).format(n / (n >= 1000000 ? 1000000 : 1000));
}
export function ReusedFiles({ parent, noteId }: { parent: Parent; noteId: string }) {
  const [files, setFiles] = useState<Item[]>([]);
  useEffect(() => {
    let on = true;
    graph<{ reusedNoteFiles: Item[] }>(
      'query($p:WorkParent!,$n:ID!){reusedNoteFiles(parent:$p,noteId:$n){id originKey name}}',
      { p: parent, n: noteId }
    )
      .then((r) => on && setFiles(r.reusedNoteFiles))
      .catch(() => on && setFiles([]));
    return () => {
      on = false;
    };
  }, [parent.kind, parent.id, noteId]);
  return (
    <>
      {files.map((f) => (
        <a key={f.originKey} href={href(f)} download>
          {f.name}
        </a>
      ))}
    </>
  );
}
export function Library({ clientId }: { clientId: string }) {
  const [client, setClient] = useState<{
      displayName: string;
      properties: { id: string; addressLine: string }[];
    } | null>(null),
    [items, setItems] = useState<Item[]>([]),
    [cursor, setCursor] = useState<string | null>(null),
    [filter, setFilter] = useState<Filters>({}),
    [q, setQ] = useState(''),
    [search, setSearch] = useState(''),
    [version, refresh] = useState(0),
    [selected, setSelected] = useState<Item | null>(null),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false);
  const [uploadProp, setUploadProp] = useState(''),
    [file, setFile] = useState<File | null>(null);
  useEffect(() => {
    let on = true;
    graph<{ clientDetail: { displayName: string; properties: { id: string; addressLine: string }[] } }>(
      'query($id:ID!){clientDetail(clientId:$id){displayName properties{id addressLine}}}',
      { id: clientId }
    )
      .then((r) => on && setClient(r.clientDetail))
      .catch((e) => on && setError(message(e)));
    return () => {
      on = false;
    };
  }, [clientId]);
  const load = async (after?: string) => {
    const data = await graph<{ page: Page }>(
      search
        ? 'query($id:ID!,$q:String!,$f:ClientMediaFilter,$after:String){page:searchClientMedia(clientId:$id,query:$q,filter:$f,after:$after){items{' +
            fields +
            '} nextCursor}}'
        : 'query($id:ID!,$f:ClientMediaFilter,$after:String){page:clientMedia(clientId:$id,filter:$f,after:$after){items{' +
            fields +
            '} nextCursor}}',
      { id: clientId, ...(search ? { q: search } : {}), f: filter, after: after ?? null }
    );
    return data.page;
  };
  useEffect(() => {
    let on = true;
    setBusy(true);
    setError('');
    setSelected(null);
    setCursor(null);
    load()
      .then((p) => {
        if (on) {
          setItems(p.items);
          setCursor(p.nextCursor);
        }
      })
      .catch((e) => on && setError(message(e)))
      .finally(() => on && setBusy(false));
    return () => {
      on = false;
    };
  }, [clientId, filter, search, version]);
  function change(key: keyof Filters, value: string) {
    setFilter((f) => ({ ...f, [key]: value || undefined }));
  }
  async function upload(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!file) return;
    const form = e.currentTarget;
    setBusy(true);
    setError('');
    try {
      const url =
        '/api/media-library/clients/' +
        clientId +
        '/assets' +
        (uploadProp ? '?propertyId=' + uploadProp : '');
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-command-id': crypto.randomUUID(),
          'x-field-filename': encodeURIComponent(file.name),
          'x-field-mime': file.type || 'application/octet-stream'
        },
        body: file
      });
      if (!resp.ok) {
        const e = await resp.json().catch(() => ({}));
        throw new Error(e.error?.message ?? 'The upload could not be saved.');
      }
      setFile(null);
      form.reset();
      setUploadProp('');
      setNotice('File added to the library.');
      refresh((v) => v + 1);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="media-workspace">
      <Link className="back" href={'/clients/' + clientId}>
        {client?.displayName ?? 'Client record'}
      </Link>
      <header className="pagehead">
        <h1>Files &amp; media</h1>
      </header>
      <form
        className="media-filters"
        onSubmit={(e) => {
          e.preventDefault();
          setSearch(q.trim());
          refresh((v) => v + 1);
        }}
      >
        <label className="media-search">
          Search files and photos
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Describe a photo, record, file or author"
          />
        </label>
        <button>Search</button>
        <label>
          Property
          <select value={filter.propertyId ?? ''} onChange={(e) => change('propertyId', e.target.value)}>
            <option value="">All properties</option>
            {client?.properties.map((p) => (
              <option key={p.id} value={p.id}>
                {p.addressLine}
              </option>
            ))}
          </select>
        </label>
        <label>
          Source
          <select
            aria-label="Source"
            value={filter.source ?? ''}
            onChange={(e) => change('source', e.target.value)}
          >
            <option value="">All sources</option>
            {Object.entries(sourceNames).map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Record type
          <select
            aria-label="Record type"
            value={filter.parentKind ?? ''}
            onChange={(e) => change('parentKind', e.target.value)}
          >
            <option value="">All records</option>
            {['client', 'request', 'assessment', 'quote', 'job', 'visit', 'invoice'].map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        </label>
        <label>
          File type
          <select aria-label="File type" value={filter.mime ?? ''} onChange={(e) => change('mime', e.target.value)}>
            <option value="">All files</option>
            <option value="image">Images</option>
            <option value="document">Documents</option>
          </select>
        </label>
        <label>
          Uploaded from
          <input type="date" value={filter.from ?? ''} onChange={(e) => change('from', e.target.value)} />
        </label>
        <label>
          Uploaded through
          <input
            type="date"
            value={filter.through ?? ''}
            onChange={(e) => change('through', e.target.value)}
          />
        </label>
      </form>
      <details className="media-upload">
        <summary>Add a file</summary>
        <form className="actions" onSubmit={upload}>
          <label>
            Upload to property
            <select value={uploadProp} onChange={(e) => setUploadProp(e.target.value)}>
              <option value="">Client record</option>
              {client?.properties.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.addressLine}
                </option>
              ))}
            </select>
          </label>
          <label>
            Choose file
            <input type="file" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          </label>
          <button disabled={!file || busy}>Upload file</button>
        </form>
      </details>
      <Alert>{error}</Alert>
      <Feedback>{notice}</Feedback>
      <section aria-label="Client files" className="media-grid" aria-busy={busy}>
        {items.map((a) => (
          <button
            className="media-card"
            key={a.originKey}
            aria-label={'View ' + a.name}
            onClick={() => setSelected(a)}
          >
            {a.mimeType.startsWith('image/') ? (
              <img loading="lazy" src={href(a, 'preview')} alt="" />
            ) : (
              <span className="media-document">{a.name.split('.').pop()?.toUpperCase()}</span>
            )}
            <strong>{a.name}</strong>
            <span>
              {sourceNames[a.source]} · {a.title}
            </span>
          </button>
        ))}
      </section>
      {!items.length && !busy && !error && <p>No files match this view.</p>}
      {cursor && (
        <button
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              const p = await load(cursor);
              setItems((v) => [...v, ...p.items]);
              setCursor(p.nextCursor);
            } catch (e) {
              setError(message(e));
            } finally {
              setBusy(false);
            }
          }}
        >
          More files
        </button>
      )}
      {selected && (
        <Details
          key={selected.originKey}
          item={selected}
          property={client?.properties.find((p) => p.id === selected.propertyId)?.addressLine ?? null}
          close={() => setSelected(null)}
        />
      )}
    </main>
  );
}
function Details({ item: a, property, close }: { item: Item; property: string | null; close: () => void }) {
  const [target, setTarget] = useState<Choice | null>(null),
    [notes, setNotes] = useState<{ id: string; body: string }[]>([]),
    [note, setNote] = useState(''),
    [contacts, setContacts] = useState<{ id: string; name: string; email: string }[]>([]),
    [recipient, setRecipient] = useState(''),
    [text, setText] = useState(''),
    [notice, setNotice] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    let on = true;
    graph<{ libraryContacts: typeof contacts }>(
      'query($id:ID!,$origin:String!){libraryContacts(assetId:$id,originKey:$origin){id name email}}',
      { id: a.id, origin: a.originKey }
    )
      .then((r) => on && setContacts(r.libraryContacts))
      .catch(() => on && setContacts([]));
    return () => {
      on = false;
    };
  }, [a.originKey]);
  useEffect(() => {
    let on = true;
    setNote('');
    setNotes([]);
    if (target)
      graph<{ fieldNotes: typeof notes }>('query($p:WorkParent!){fieldNotes(parent:$p){id body}}', {
        p: { kind: target.kind, id: target.id }
      })
        .then((r) => on && setNotes(r.fieldNotes))
        .catch((e) => on && setError(message(e)));
    return () => {
      on = false;
    };
  }, [target]);
  async function act(fn: () => Promise<unknown>, msg: string) {
    setBusy(true);
    setError('');
    try {
      await fn();
      setNotice(msg);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  const meta = { commandId: crypto.randomUUID(), assetId: a.id, originKey: a.originKey };
  return (
    <section className="media-detail">
      <div className="pagehead">
        <h2>{a.name}</h2>
        <button onClick={close}>Close details</button>
      </div>
      <dl>
        {[
          ['Source', sourceNames[a.source]],
          ['Record', a.title],
          ['Property', property],
          ['Record author', a.sourceAuthorName],
          ['Uploaded by', a.uploaderName],
          ['Uploaded', new Date(a.createdAt).toLocaleString()],
          ['File size', bytes(a.byteCount)]
        ].map(
          ([k, v]) =>
            v && (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            )
        )}
      </dl>
      <a className="primary" href={href(a)} download>
        Download original
      </a>
      <details>
        <summary>Link to a note</summary>
        <Picker onSelect={setTarget} />
        <label>
          Destination note
          <select value={note} onChange={(e) => setNote(e.target.value)}>
            <option value="">Choose a note</option>
            {notes.map((n) => (
              <option key={n.id} value={n.id}>
                {n.body.slice(0, 80) || 'Photo note'}
              </option>
            ))}
          </select>
        </label>
        <button
          disabled={!note || !target || busy}
          onClick={() =>
            act(
              () =>
                graph('mutation($i:ReuseMediaInput!){reuseExistingAsset(input:$i){id}}', {
                  i: { ...meta, noteId: note, parent: { kind: target!.kind, id: target!.id } }
                }),
              'File linked to the note.'
            )
          }
        >
          Link file
        </button>
      </details>
      {contacts.length > 0 && a.byteCount <= 10000000 && (
        <details>
          <summary>Email file</summary>
          <label>
            Contact
            <select value={recipient} onChange={(e) => setRecipient(e.target.value)}>
              <option value="">Choose a contact</option>
              {contacts.map((c) => (
                <option value={c.id} key={c.id}>
                  {c.name} · {c.email}
                </option>
              ))}
            </select>
          </label>
          <label>
            Message
            <textarea value={text} onChange={(e) => setText(e.target.value)} />
          </label>
          <button
            disabled={!recipient || !text.trim() || busy}
            onClick={() =>
              act(
                () =>
                  graph('mutation($i:ShareMediaInput!){shareLibraryFile(input:$i){id state}}', {
                    i: { ...meta, contactId: recipient, message: text }
                  }),
                'Email queued.'
              )
            }
          >
            Send file
          </button>
        </details>
      )}
      <Alert>{error}</Alert>
      <Feedback>{notice}</Feedback>
    </section>
  );
}
