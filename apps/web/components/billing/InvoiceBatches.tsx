'use client';
import {recordedPaymentMethods} from '../../../../packages/contracts/src/recorded-payments';
import { useCallback, useEffect, useState } from 'react';
import { graph, message } from '../../lib/staff';
import { Alert, Feedback } from '../ui';
import { downloadPdf } from './StatementExport';
import { amount, minor, mutate, val, type Home, type Invoice } from './model';
type Reminder = {
  id: string;
  jobId: string;
  number: string;
  title: string;
  customer: string;
  clientId: string;
  dueOn: string;
  visits: { id: string; version: number; title: string }[];
};
type Batch = { reminders: Reminder[]; invoices: Invoice[] };
export default function InvoiceBatches({ h }: { h: Home }) {
  const [data, setData] = useState<Batch>(),
    [pending, setPending] = useState(false),
    [error, setError] = useState(''),
    [status, setStatus] = useState(''),
    [files, setFiles] = useState<{ pdf: string; labelsPdf: string | null }>(),
    [client, setClient] = useState(h.clients[0]?.id ?? '');
  const load = useCallback(
    async () =>
      setData((await graph<{ billingBatchWorkspace: Batch }>('{billingBatchWorkspace}')).billingBatchWorkspace),
    []
  );
  useEffect(() => {
    load().catch((e) => setError(message(e)));
  }, [load]);
  async function work(fn: () => Promise<string>) {
    setPending(true);
    setError('');
    setStatus('');
    try {
      setStatus(await fn());
      await load();
    } catch (e) {
      setError(message(e));
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      <Alert>{error}</Alert>
      <Feedback>{status}</Feedback>
      {!data ? (
        <p role="status">Loading invoices…</p>
      ) : (
        <fieldset disabled={pending} className="wf-body">
          <section className="wf-card">
            <h2>Ready to invoice</h2>
            {data.reminders.length ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget),
                    reminderIds = f.getAll('reminder').map(String),
                    vis = f.getAll('visit').map(String);
                  work(async () => {
                    const result = await mutate<{ invoices: Invoice[]; completedVisitIds: string[] }>(
                      'prepareInvoiceBatch',
                      'InvoiceBatchInput',
                      {
                        reminderIds,
                        consolidate: f.has('consolidate'),
                        issuedOn: val(f, 'issued'),
                        dueOn: val(f, 'due') || undefined,
                        completeVisits: data.reminders
                          .filter((r) => reminderIds.includes(r.id))
                          .flatMap((r) =>
                            r.visits
                              .filter((v) => vis.includes(v.id))
                              .map((v) => ({ id: v.id, version: v.version }))
                          ),
                        acceptWarnings: f.has('warnings'),
                      }
                    );
                    return result.invoices.map((x) => x.number).join(', ') + ' saved as draft.';
                  });
                }}
              >
                {data.reminders.map((r) => (
                  <div key={r.id}>
                    <label>
                      <input name="reminder" type="checkbox" value={r.id} /> {r.customer} · {r.title} · Job{' '}
                      {r.number}
                    </label>
                    {r.visits.map((v) => (
                      <label key={v.id}>
                        <input type="checkbox" name="visit" value={v.id} /> Mark {v.title} complete while
                        creating invoices
                      </label>
                    ))}
                  </div>
                ))}
                <div className="wf-fields">
                  <label>
                    Invoice date
                    <input type="date" name="issued" required defaultValue={h.today} />
                  </label>
                  <label>
                    Due date
                    <input type="date" name="due"/><small>Leave blank to use each client’s terms.</small>
                  </label>
                </div>
                <label>
                  <input type="checkbox" name="consolidate" /> Combine selected jobs into one invoice for the
                  same customer
                </label>
                {data.reminders.some((r) => r.visits.length > 0) && (
                  <label>
                    <input type="checkbox" name="warnings" /> Confirm selected visit completion with checklist
                    warnings
                  </label>
                )}
                <button>Create drafts</button>
              </form>
            ) : (
              <p>No jobs currently require an invoice.</p>
            )}
          </section>
          <section className="wf-card">
            <h2>Invoice delivery</h2>
            {data.invoices.length ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget),
                    ids = f.getAll('invoice').map(String),
                    submit = (e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
                  work(async () => {
                    if (submit?.value === 'print') {
                      const result = await mutate<{
                        pdf: string;
                        labelsPdf: string | null;
                        invoiceIds: string[];
                      }>('printInvoiceBatch', 'InvoicePrintInput', {
                        invoiceIds: ids,
                        labels: f.has('labels'),
                      });
                      setFiles(result);
                      return result.invoiceIds.length + ' invoice PDFs prepared.';
                    }
                    const rows = await mutate<{ contacts: number; state: string }[]>(
                      'emailInvoiceBatch',
                      'InvoiceEmailInput',
                      { invoiceIds: ids, includePdf: f.has('pdf'), message: val(f, 'message') }
                    );
                    return (
                      rows.reduce((n, x) => n + x.contacts, 0) +
                      ' billing contacts selected for delivery. ' +
                      rows.filter((x) => x.state === 'no_billing_contact' || x.state === 'skipped').length +
                      ' invoices skipped.'
                    );
                  });
                }}
              >
                {data.invoices.map((i) => (
                  <label key={i.id}>
                    <input type="checkbox" name="invoice" value={i.id} />
                    {i.number} · {h.clients.find((c) => c.id === i.clientId)?.name ?? 'Customer'} ·{' '}
                    {amount(i.totalMinor, i.currency)} · {i.state}
                  </label>
                ))}
                <label>
                  Customer message
                  <textarea name="message" maxLength={1600} />
                </label>
                <label>
                  <input type="checkbox" name="pdf" defaultChecked /> Attach invoice PDF to email
                </label>
                <button value="email">Email selected invoices</button>
                <label>
                  <input type="checkbox" name="labels" defaultChecked /> Include mailing labels
                </label>
                <button value="print">Prepare print files</button>
              </form>
            ) : (
              <p>No invoices to deliver.</p>
            )}
            {files && (
              <div className="wf-fields">
                <button onClick={() => downloadPdf(files.pdf, 'Invoices.pdf')}>Download invoices</button>
                {files.labelsPdf && (
                  <button onClick={() => downloadPdf(files.labelsPdf!, 'Mailing labels.pdf')}>
                    Download mailing labels
                  </button>
                )}
              </div>
            )}
          </section>
          <section className="wf-card">
            <h2>Allocate one payment</h2>
            <label>
              Paying customer
              <select value={client} onChange={(e) => setClient(e.target.value)}>
                {h.clients.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <form
              key={client}
              onSubmit={(e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget),
                  selected = data.invoices.filter((i) => i.clientId === client && val(f, 'amount-' + i.id));
                work(async () => {
                  const result = await mutate<{ creditMinor: string }>(
                    'allocateInvoicePayment',
                    'InvoicePaymentBatchInput',
                    {
                      clientId: client,
                      currency: h.currency,
                      method: val(f, 'method'),
                      receivedOn: val(f, 'date'),
                      reference: val(f, 'reference'),
                      principalMinor: minor(val(f, 'principal'), h.currency),
                      tipMinor: minor(val(f, 'tip') || '0', h.currency),
                      allocations: selected.map((x) => ({
                        invoiceId: x.id,
                        amountMinor: minor(val(f, 'amount-' + x.id), h.currency),
                      })),
                    }
                  );
                  return (
                    'Payment recorded. Unallocated customer credit ' +
                    amount(result.creditMinor, h.currency) +
                    '.'
                  );
                });
              }}
            >
              {data.invoices
                .filter((i) => i.clientId === client && i.state === 'issued' && i.currency === h.currency)
                .map((i) => (
                  <label key={i.id}>
                    {i.number} allocation · {amount(i.availableMinor, i.currency)} available
                    <input type="number" min="0" step="any" name={'amount-' + i.id} />
                  </label>
                ))}
              <div className="wf-fields">
                <label>
                  Principal received
                  <input type="number" min="0.01" step="any" name="principal" required />
                </label>
                <label>
                  Tip
                  <input type="number" min="0" step="any" name="tip" />
                </label>
                <label>
                  Received on
                  <input name="date" type="date" required defaultValue={h.today} />
                </label>
                <label>
                  Method
                  <select name="method">
                    {Object.entries(recordedPaymentMethods).map(([value,label])=><option key={value} value={value}>{label}</option>)}
                  </select>
                </label>
                <label>
                  Reference
                  <input name="reference" />
                </label>
              </div>
              <button>Record allocated payment</button>
            </form>
          </section>
        </fieldset>
      )}
    </>
  );
}
