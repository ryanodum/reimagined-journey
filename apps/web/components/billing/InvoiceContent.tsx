'use client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { graph, message } from '../../lib/staff';
type Invoice = { id: string; number: string; clientId: string; revision: number };
type Candidate = { id: string; originKey: string; name: string; source?: string };
type Editor = {
  published: { id: string; caption: string; filename: string }[];
  canSuggest: boolean;
  autoOpen: boolean;
  suggestions: Candidate[];
};
export default function InvoiceContent() {
  const [docs, setDocs] = useState<Invoice[]>([]),
    [choice, setChoice] = useState(''),
    [editor, setEditor] = useState<Editor>(),
    [library, setLibrary] = useState<Candidate[]>([]),
    [approved, setApproved] = useState(''),
    [failure, setFailure] = useState(''),
    [busy, setBusy] = useState(false);
  const [search, setSearch] = useState(''),
    [kind, setKind] = useState('all'),
    [after, setAfter] = useState<string | null>(null),
    [showLibrary, setShowLibrary] = useState(false);
  const editorRequest = useRef(0);
  const selectionCommand = useRef<{ key: string; id: string } | null>(null);
  const selected = docs.find((i) => i.id === choice);
  useEffect(() => {
    graph<{ financialWorkspace: { invoices: Invoice[] } }>('{financialWorkspace}')
      .then((x) => setDocs(x.financialWorkspace.invoices))
      .catch((e) => setFailure(message(e)));
  }, []);
  async function load(key: string) {
    const request = ++editorRequest.current;
    setFailure('');
    setLibrary([]);
    setShowLibrary(false);
    setSearch('');
    setKind('all');
    setAfter(null);
    setEditor(undefined);
    if (!key) return;
    try {
      const d = await graph<{ openInvoiceMediaEditor: Editor }>(
        'mutation($i:InvoiceEditViewInput!){openInvoiceMediaEditor(input:$i)}',
        { i: { invoiceId: key, commandId: crypto.randomUUID() } }
      );
      if (request === editorRequest.current) setEditor(d.openInvoiceMediaEditor);
    } catch (e) {
      if (request === editorRequest.current) setFailure(message(e));
    }
  }
  async function work(task: () => Promise<void>) {
    setBusy(true);
    setFailure('');
    try {
      await task();
    } catch (e) {
      setFailure(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function attach(x: Candidate) {
    await work(async () => {
      const key = JSON.stringify([choice, x.id, x.originKey]);
      if (selectionCommand.current?.key !== key) selectionCommand.current = { key, id: crypto.randomUUID() };
      const d = await graph<{ publishInvoiceAttachment: Editor['published'][number] }>(
        'mutation($i:InvoicePublishFileInput!){publishInvoiceAttachment(input:$i)}',
        {
          i: {
            invoiceId: choice,
            commandId: selectionCommand.current.id,
            assetId: x.id,
            originKey: x.originKey,
            caption: x.name,
          },
        }
      );
      setEditor((prev) => prev && { ...prev, published: [...prev.published, d.publishInvoiceAttachment] });
      selectionCommand.current = null;
      setApproved('Published ' + x.name + ' to the Client Hub.');
    });
  }
  async function upload(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget,
      f = new FormData(form),
      file = f.get('file') as File;
    if (!file.size || !choice) return;
    await work(async () => {
      const res = await fetch(
        '/api/invoice-files/' +
          choice +
          '/files?caption=' +
          encodeURIComponent(String(f.get('caption') ?? '')),
        {
          method: 'POST',
          headers: {
            'content-type': 'application/octet-stream',
            'x-command-id': (form.dataset.command ??= crypto.randomUUID()),
            'x-field-filename': encodeURIComponent(file.name),
            'x-field-mime': file.type || 'application/octet-stream',
          },
          body: file,
        }
      );
      const body = await res.json();
      if (!res.ok) throw Error(body.error?.message ?? 'Unable to publish this file.');
      setEditor((prev) => prev && { ...prev, published: [...prev.published, body] });
      setApproved('Published ' + file.name + ' to the Client Hub.');
      form.reset();
      delete form.dataset.command;
    });
  }
  async function findFiles(next?: string) {
    await work(async () => {
      const result = await graph<{
        invoiceAttachmentChoices: { items: Candidate[]; nextCursor: string | null };
      }>(
        'query($id:ID!,$q:String,$kind:String,$after:String){invoiceAttachmentChoices(invoiceId:$id,search:$q,kind:$kind,after:$after)}',
        { id: choice, q: search, kind, after: next }
      );
      setLibrary((prev) =>
        next ? [...prev, ...result.invoiceAttachmentChoices.items] : result.invoiceAttachmentChoices.items
      );
      setAfter(result.invoiceAttachmentChoices.nextCursor);
      setShowLibrary(true);
    });
  }
  const buttons = (xs: Candidate[]) =>
    xs.map((x) => (
      <article key={x.originKey}>
        <strong>{x.name}</strong>
        {x.source && ' · ' + x.source}{' '}
        <button disabled={busy} onClick={() => attach(x)}>
          Publish {x.name}
        </button>
      </article>
    ));
  return (
    <section className="wf-page">
      <header>
        <h1>Invoice attachments</h1>
        <a href="/billing">Back to billing</a>
      </header>
      {failure && <p role="alert">{failure}</p>}
      {approved && <p role="status">{approved}</p>}
      <label>
        Invoice
        <select
          aria-label="Invoice"
          value={choice}
          disabled={busy}
          onChange={(e) => {
            const k = e.target.value;
            setChoice(k);
            setApproved('');
            void load(k);
          }}
        >
          <option value="">Choose an invoice</option>
          {docs.map((x) => (
            <option key={x.id} value={x.id}>
              {x.number}
            </option>
          ))}
        </select>
      </label>
      {editor && (
        <section className="book-card">
          <h2>Customer-visible attachments</h2>
          <ul>
            {editor.published.map((x) => (
              <li key={x.id}>
                {x.caption} · {x.filename}
              </li>
            ))}
          </ul>
          <form
            onSubmit={upload}
            onInput={(e) => {
              delete e.currentTarget.dataset.command;
            }}
          >
            <label>
              File
              <input name="file" type="file" required />
            </label>
            <label>
              Customer-facing label
              <input name="caption" maxLength={256} />
            </label>
            <button disabled={busy}>Publish attachment</button>
          </form>
          <details open={editor.autoOpen || undefined}>
            <summary>Related work</summary>
            {editor.canSuggest ? buttons(editor.suggestions) : <p>Related-work suggestions require Plus.</p>}
          </details>
          {selected && (
            <button disabled={busy} onClick={() => void findFiles()}>
              Choose from client library
            </button>
          )}
          {showLibrary && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void findFiles();
              }}
            >
              <label>
                Find files
                <input
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setAfter(null);
                  }}
                />
              </label>
              <label>
                File type
                <select
                  value={kind}
                  onChange={(e) => {
                    setKind(e.target.value);
                    setAfter(null);
                  }}
                >
                  <option value="all">All files</option>
                  <option value="image">Images</option>
                  <option value="document">Documents</option>
                </select>
              </label>
              <button disabled={busy}>Search files</button>
            </form>
          )}
          {showLibrary && !library.length && <p>No matching files.</p>}
          {buttons(library)}
          {after && (
            <button disabled={busy} onClick={() => void findFiles(after)}>
              More files
            </button>
          )}
        </section>
      )}
    </section>
  );
}
