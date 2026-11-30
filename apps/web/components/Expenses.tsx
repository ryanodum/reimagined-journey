'use client';
import { useEffect, useState, type FormEvent } from 'react';
import type {
  ExpenseWorkspace,
  ExpenseDraft,
  ExpenseView,
} from '../../../packages/contracts/src/expense-intake';
async function http<T>(path: string, body?: unknown, method?: string): Promise<T> {
  const res = await fetch('/api/expenses/' + path, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
  });
  const data = await res.json();
  if (!res.ok) throw Error(data.error?.message ?? 'Expense request failed.');
  return data as T;
}
const amount = (minor: string | null) => {
  if (minor === null) return '';
  const n = BigInt(minor),
    v = n < 0n ? -n : n;
  return (n < 0n ? '-' : '') + (v / 100n).toString() + '.' + (v % 100n).toString().padStart(2, '0');
};
const cents = (v: string) => {
  if (!/^-?\d{1,16}(?:\.\d{1,2})?$/.test(v)) throw Error('Enter a valid monetary amount.');
  const [w, f = ''] = v.replace('-', '').split('.');
  return ((v.startsWith('-') ? -1n : 1n) * (BigInt(w) * 100n + BigInt(f.padEnd(2, '0')))).toString();
};
export default function Expenses() {
  const [data, setData] = useState<ExpenseWorkspace | null>(null),
    [q, setQ] = useState(''),
    [job, setJob] = useState(''),
    [notice, setNotice] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [editing, setEditing] = useState<ExpenseDraft | ExpenseView | 'manual' | null>(null);
  const refresh = async () =>
    setData(
      await http<ExpenseWorkspace>(
        'workspace?' + new URLSearchParams({ ...(q ? { q } : {}), ...(job ? { jobId: job } : {}) }),
      ),
    );
  useEffect(() => {
    void refresh().catch((e) => setError(e.message));
  }, []);
  async function act(run: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await run();
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Expense request failed.');
    } finally {
      setBusy(false);
    }
  }
  async function upload(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget,
      files = Array.from((form.elements.namedItem('files') as HTMLInputElement).files ?? []);
    await act(async () => {
      if (!files.length || files.length > 25) throw Error('Select one to 25 documents.');
      const { batchId } = await http<{ batchId: string }>('uploads', {
        commandId: crypto.randomUUID(),
        channel: 'supplier_upload',
        jobId: job || undefined,
        mode: data?.canScan ? 'auto' : 'manual',
        files: files.map((f) => ({ name: f.name, mime: f.type || 'application/octet-stream', size: f.size })),
      });
      for (const [n, file] of files.entries()) {
        const res = await fetch('/api/expenses/uploads/' + batchId + '/files/' + (n + 1), {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: file,
        });
        if (!res.ok) throw Error((await res.json()).error?.message ?? 'File upload failed.');
      }
      await http('uploads/' + batchId + '/submit', {});
      form.reset();
      setNotice('Documents submitted for review.');
    });
  }
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget),
      get = (key: string) => String(f.get(key) ?? '');
    await act(async () => {
      const body = {
        commandId: crypto.randomUUID(),
        title: get('title'),
        supplier: get('supplier'),
        amountMinor: cents(get('amount')),
        categoryId: get('category'),
        jobId: get('job') || null,
        reimbursable: expense?.reimbursable ?? f.get('reimbursable') === 'on',
      };
      if (editing && editing !== 'manual' && 'batchId' in editing) {
        const submit = (e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement;
        await http('drafts/' + editing.id, {
          ...body,
          revision: editing.revision,
          date: get('date'),
          reference: get('reference'),
          action: submit.value || 'approve',
        });
      } else if (editing && editing !== 'manual')
        await http(
          'records/' + editing.id,
          {
            ...body,
            workerId: editing.workerId,
            revision: editing.revision,
            expenseOn: get('date'),
            receiptReference: get('reference'),
          },
          'PATCH',
        );
      else await http('records', { ...body, expenseOn: get('date'), receiptReference: get('reference') });
      setEditing(null);
      setNotice('Expense details saved.');
    });
  }
  const rec = editing && editing !== 'manual' ? editing : null,
    draft = rec && 'batchId' in rec ? rec : null,
    expense = rec && 'title' in rec ? rec : null;
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Expenses</h1>
          <p>Review receipts and post costs to the right job.</p>
        </div>
        {data && (
          <button className="button primary" onClick={() => setEditing('manual')}>
            New expense
          </button>
        )}
      </header>
      {error && (
        <p role="alert" className="notice error">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="notice">
          {notice}
        </p>
      )}
      {data && (
        <>
          <section className="panel">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void act(async () => {});
              }}
              className="form"
            >
              <label>
                Search supplier or title
                <input value={q} onChange={(e) => setQ(e.target.value)} />
              </label>
              <label>
                Job filter
                <select value={job} onChange={(e) => setJob(e.target.value)}>
                  <option value="">All jobs</option>
                  {data.jobs.map((j) => (
                    <option key={j.id} value={j.id}>
                      #{j.number} {j.title}
                    </option>
                  ))}
                </select>
              </label>
              <button disabled={busy}>Apply filters</button>
            </form>
          </section>
          <section className="panel">
            <h2>Supplier documents</h2>
            <form onSubmit={upload} className="form">
              <label>
                Upload up to 25 files
                <input name="files" type="file" multiple required />
              </label>
              <p>
                {data.canScan
                  ? 'PDF invoices are read automatically. Review the extracted fields before posting.'
                  : 'Enter details manually after attaching a document.'}
              </p>
              <button disabled={busy}>Submit documents</button>
            </form>
            {data.canForward && (
              <div>
                <h3>Email forwarding</h3>
                {data.forwardAddress && (
                  <p>
                    <code>{data.forwardAddress}</code>
                  </p>
                )}
                {(data.forwardAddress ? ['rotate', 'disable'] : ['enable']).map((action) => (
                  <button
                    key={action}
                    disabled={busy}
                    onClick={() =>
                      act(async () => {
                        await http('forwarding', { action });
                      })
                    }
                  >
                    {action === 'enable'
                      ? 'Enable forwarding'
                      : action === 'rotate'
                        ? 'Rotate address'
                        : 'Disable forwarding'}
                  </button>
                ))}
              </div>
            )}
          </section>
          <section className="panel">
            <h2>Receipt review</h2>
            <button onClick={() => act(async () => {})} disabled={busy}>
              Refresh receipts
            </button>
            {!data.drafts.length && <p>No receipts await review.</p>}
            {data.drafts.map((d) => (
              <article className="list-row" key={d.id}>
                <div>
                  <strong>{d.supplier || d.name}</strong>
                  <p>
                    {d.state === 'queued' ? 'Reading document' : d.invoiceReference || 'Manual review'} ·{' '}
                    {d.amountMinor
                      ? amount(d.amountMinor) + ' ' + (d.currency ?? data.currency)
                      : 'Amount pending'}
                  </p>
                </div>
                <button disabled={d.state === 'queued'} onClick={() => setEditing(d)}>
                  Review receipt
                </button>
              </article>
            ))}
          </section>
          {editing && (
            <section className="panel" key={rec?.id ?? 'new'}>
              <h2>{draft ? 'Review receipt' : expense ? 'Edit expense' : 'New expense'}</h2>
              {draft && (
                <>
                  <p>{draft.reviewNote || draft.matchReason}</p>
                  <p>
                    {draft.files.map((f) => (
                      <a key={f.id} href={'/api/expenses/files/' + f.id} download>
                        {f.name}{' '}
                      </a>
                    ))}
                  </p>
                </>
              )}
              <form onSubmit={save} className="form">
                <label>
                  Title
                  <input name="title" required defaultValue={expense?.title ?? draft?.supplier ?? ''} />
                </label>
                <label>
                  Supplier
                  <input name="supplier" defaultValue={rec?.supplier ?? ''} />
                </label>
                <label>
                  Reference
                  <input
                    name="reference"
                    defaultValue={draft?.invoiceReference ?? expense?.receiptReference ?? ''}
                  />
                </label>
                <label>
                  Expense date
                  <input
                    name="date"
                    type="date"
                    required
                    defaultValue={rec?.date ?? new Date().toISOString().slice(0, 10)}
                  />
                </label>
                <label>
                  Amount ({data.currency})
                  <input
                    name="amount"
                    required
                    inputMode="decimal"
                    defaultValue={amount(rec?.amountMinor ?? null)}
                  />
                </label>
                <label>
                  Category
                  <select
                    required
                    name="category"
                    defaultValue={expense?.categoryId ?? data.categories[0]?.id}
                  >
                    {data.categories.map((x) => (
                      <option key={x.id} value={x.id}>
                        {x.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Job
                  <select name="job" defaultValue={draft?.proposedJobId ?? expense?.jobId ?? job}>
                    <option value="">General expense</option>
                    {data.jobs.map((j) => (
                      <option key={j.id} value={j.id}>
                        #{j.number} {j.title}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <input
                    name="reimbursable"
                    type="checkbox"
                    defaultChecked={expense?.reimbursable ?? false}
                    disabled={!!expense}
                  />
                  Reimbursable
                </label>
                <button disabled={busy} value="approve">
                  {draft ? 'Approve and post expense' : 'Save expense'}
                </button>
                {draft && (
                  <button disabled={busy} value="save">
                    Save receipt draft
                  </button>
                )}
                <button type="button" onClick={() => setEditing(null)}>
                  Cancel
                </button>
                {draft && (
                  <button
                    type="button"
                    onClick={() =>
                      act(async () => {
                        await http('drafts/' + draft.id, {
                          commandId: crypto.randomUUID(),
                          revision: draft.revision,
                          action: 'reject',
                        });
                        setEditing(null);
                      })
                    }
                  >
                    Reject receipt
                  </button>
                )}
              </form>
            </section>
          )}
          <section className="panel">
            <h2>Posted expenses</h2>
            {data.expenses.length === 0 && <p>No expenses match this view.</p>}
            {data.expenses.map((x) => (
              <article key={x.id} className="list-row">
                <div>
                  <strong>{x.title}</strong>
                  <p>
                    {x.supplier} · {x.date} · {amount(x.amountMinor)} {x.currency}
                  </p>
                </div>
                {x.receiptAssetId && <a href={'/api/expenses/files/' + x.receiptAssetId}>Receipt</a>}
                <button disabled={x.paid} onClick={() => setEditing(x)}>
                  Edit expense
                </button>
              </article>
            ))}
          </section>
        </>
      )}
    </div>
  );
}
