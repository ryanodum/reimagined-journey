'use client';
import { useEffect, useState, type FormEvent } from 'react';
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
  const selected = docs.find((i) => i.id === choice);
  useEffect(() => {
    graph<{ financialWorkspace: { invoices: Invoice[] } }>('{financialWorkspace}')
      .then((x) => setDocs(x.financialWorkspace.invoices))
      .catch((e) => setFailure(message(e)));
  }, []);
  async function load(key: string) {
    setFailure('');
    setLibrary([]);
    setEditor(undefined);
    if (!key) return;
    try {
      const d = await graph<{ openInvoiceMediaEditor: Editor }>(
        'mutation($i:InvoiceEditViewInput!){openInvoiceMediaEditor(input:$i)}',
        { i: { invoiceId: key, commandId: crypto.randomUUID() } }
      );
      setEditor(d.openInvoiceMediaEditor);
    } catch (e) {
      setFailure(message(e));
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
      const d = await graph<{ publishInvoiceAttachment: Editor['published'][number] }>(
        'mutation($i:InvoicePublishFileInput!){publishInvoiceAttachment(input:$i)}',
        {
          i: {
            invoiceId: choice,
            commandId: crypto.randomUUID(),
            assetId: x.id,
            originKey: x.originKey,
            caption: x.name,
          },
        }
      );
      setEditor((prev) => prev && { ...prev, published: [...prev.published, d.publishInvoiceAttachment] });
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
        '/api/invoice-files/' + choice + '/files?caption=' + encodeURIComponent(String(f.get('caption') ?? '')),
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
          value={choice}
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
            <button
              disabled={busy}
              onClick={() =>
                work(async () => {
                  const r = await graph<{ clientMedia: { items: Candidate[] } }>(
                    'query($client:ID!){clientMedia(clientId:$client,limit:100){items{id originKey name source}}}',
                    { client: selected.clientId }
                  );
                  setLibrary(r.clientMedia.items);
                })
              }
            >
              Choose from client library
            </button>
          )}
          {buttons(library)}
        </section>
      )}
    </section>
  );
}
