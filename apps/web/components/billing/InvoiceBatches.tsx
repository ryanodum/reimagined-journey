'use client';
import { recordedPaymentMethods } from '../../../../packages/contracts/src/recorded-payments';
import Link from 'next/link';
import { useState } from 'react';
import { useWebLocale } from '../WebLocale';
import { message } from '../../lib/staff';
import { Alert, Feedback } from '../ui';
import { downloadPdf } from './StatementExport';
import { amount, minor, val, type Invoice } from './model';
import { useBillingMutation } from './commands';
import {
  BillingPager,
  BillingPicker,
  useBillingChoice,
  useBillingPage,
  useSearchValue,
  type BillingClient,
  type BillingInvoice,
  type BillingMeta,
} from './billing-pages';
type Visit = { id: string; version: number; title: string };
type Reminder = {
  id: string;
  jobId: string;
  number: string;
  title: string;
  customer: string;
  clientId: string;
  dueOn: string;
  visits: Visit[];
  moreVisits: boolean;
};
function BatchVisits({
  reminder,
  revision,
  selected,
  toggle,
}: {
  reminder: Reminder;
  revision: number;
  selected: Record<string, Visit & { reminderId: string }>;
  toggle: (v: Visit, checked: boolean) => void;
}) {
  const { t } = useWebLocale();
  const [all, setAll] = useState(false);
  const page = useBillingPage<Visit>('choices', { kind: 'visits', id: reminder.id }, revision, all);
  const visits = all ? (page.data?.items ?? []) : reminder.visits;
  return (
    <>
      {visits.map((v) => (
        <label key={v.id}>
          <input
            type="checkbox"
            name="visit"
            value={v.id}
            checked={!!selected[v.id]}
            onChange={(e) => toggle(v, e.target.checked)}
          />
          {t('Mark')} {v.title} {t('complete while creating invoices')}
        </label>
      ))}
      {reminder.moreVisits && !all && (
        <button type="button" onClick={() => setAll(true)}>
          {t('Browse all visits')}
        </button>
      )}
      {all && <BillingPager page={page} label={t('Visits') + ' · ' + reminder.number} />}
      <Alert>{page.error}</Alert>
    </>
  );
}
function SelectionCount({ count, clear }: { count: number; clear: () => void }) {
  const { t } = useWebLocale();
  if (!count) return null;
  return (
    <div className="billing-pages">
      <span>
        {count} {t('selected across pages')}
      </span>
      <button type="button" onClick={clear}>
        {t('Clear selection')}
      </button>
    </div>
  );
}
function withCheck<T>(state: Record<string, T>, id: string, value: T | undefined) {
  const next = { ...state };
  if (value === undefined) delete next[id];
  else next[id] = value;
  return next;
}
export default function InvoiceBatches({ h }: { h: BillingMeta }) {
  const mutate = useBillingMutation();
  const { t } = useWebLocale();
  const [revision, setRevision] = useState(0),
    [rs, setRs] = useState(''),
    [ds, setDs] = useState('');
  const [checkedReminders, setCheckedReminders] = useState<Record<string, true>>({});
  const [checkedVisits, setCheckedVisits] = useState<Record<string, Visit & { reminderId: string }>>({});
  const [checkedDocs, setCheckedDocs] = useState<Record<string, true>>({});
  const [entered, setEntered] = useState<{ client: string; values: Record<string, string> }>({
    client: '',
    values: {},
  });
  const reminders = useBillingPage<Reminder>(
    'choices',
    { kind: 'reminders', search: useSearchValue(rs) },
    revision
  );
  const deliverySearch = useSearchValue(ds);
  const deliverySearchPending = deliverySearch !== ds;
  const delivery = useBillingPage<BillingInvoice>(
    'invoices',
    { status: 'delivery', search: deliverySearch },
    revision,
    !deliverySearchPending
  );
  const customers = useBillingChoice<BillingClient>({ kind: 'clients' }, revision);
  const client = customers.id;
  const allocations = useBillingPage<BillingInvoice>(
    'invoices',
    { status: 'issued', clientId: client, currency: h.currency },
    revision,
    !!client
  );
  const values = entered.client === client ? entered.values : {};
  const [pending, setPending] = useState(false),
    [error, setError] = useState(''),
    [status, setStatus] = useState(''),
    [files, setFiles] = useState<{ pdf: string; labelsPdf: string | null }>();
  async function work(fn: () => Promise<string>) {
    setPending(true);
    setError('');
    setStatus('');
    try {
      setStatus(await fn());
      setRevision((r) => r + 1);
    } catch (e) {
      setError(message(e));
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      <Alert>{error || reminders.error || delivery.error || allocations.error}</Alert>
      <Feedback>{status}</Feedback>
      {
        <fieldset disabled={pending} className="wf-body">
          <section className="wf-card">
            <h2>{t('Ready to invoice')}</h2>
            <label>
              {t('Find ready jobs')}
              <input type="search" value={rs} onChange={(e) => setRs(e.target.value)} />
            </label>
            {reminders.data?.items.length || Object.keys(checkedReminders).length ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget),
                    reminderIds = Object.keys(checkedReminders);
                  work(async () => {
                    const result = await mutate<{ invoices: Invoice[]; completedVisitIds: string[] }>(
                      'prepareInvoiceBatch',
                      'InvoiceBatchInput',
                      {
                        reminderIds,
                        consolidate: f.has('consolidate'),
                        issuedOn: val(f, 'issued'),
                        dueOn: val(f, 'due') || undefined,
                        completeVisits: Object.values(checkedVisits)
                          .filter((v) => checkedReminders[v.reminderId])
                          .map((v) => ({ id: v.id, version: v.version })),
                        acceptWarnings: f.has('warnings'),
                      }
                    );
                    setCheckedReminders({});
                    setCheckedVisits({});
                    return result.invoices.map((x) => x.number).join(', ') + ' ' + t('saved as draft.');
                  });
                }}
              >
                {reminders.data?.items.map((r) => (
                  <div key={r.id}>
                    <label>
                      <input
                        name="reminder"
                        type="checkbox"
                        value={r.id}
                        checked={!!checkedReminders[r.id]}
                        onChange={(e) =>
                          setCheckedReminders((old) => withCheck(old, r.id, e.target.checked ? true : undefined))
                        }
                      />{' '}
                      {r.customer} · {r.title} {t('· Job')} {r.number}
                    </label>
                    <BatchVisits
                      reminder={r}
                      revision={revision}
                      selected={checkedVisits}
                      toggle={(v, checked) =>
                        setCheckedVisits((old) =>
                          withCheck(old, v.id, checked ? { ...v, reminderId: r.id } : undefined)
                        )
                      }
                    />
                  </div>
                ))}
                <div className="wf-fields">
                  <label>
                    {t('Invoice date')}
                    <input type="date" name="issued" required defaultValue={h.today} />
                  </label>
                  <label>
                    {t('Due date')}
                    <input type="date" name="due" />
                    <small>{t('Leave blank to use each client’s terms.')}</small>
                  </label>
                </div>
                <label>
                  <input type="checkbox" name="consolidate" />{' '}
                  {t('Combine selected jobs into one invoice for the same customer')}
                </label>
                {(reminders.data?.items.some((r) => r.visits.length > 0) ||
                  Object.keys(checkedVisits).length > 0) && (
                  <label>
                    <input type="checkbox" name="warnings" />{' '}
                    {t('Confirm selected visit completion with checklist warnings')}
                  </label>
                )}
                <SelectionCount
                  count={Object.keys(checkedReminders).length}
                  clear={() => {
                    setCheckedReminders({});
                    setCheckedVisits({});
                  }}
                />
                <button disabled={!Object.keys(checkedReminders).length}>{t('Create drafts')}</button>
              </form>
            ) : (
              <p>{t(reminders.loading ? 'Loading jobs…' : 'No jobs currently require an invoice.')}</p>
            )}
            <BillingPager page={reminders} label={t('Ready job pages')} />
          </section>
          <section className="wf-card">
            <h2>{t('Invoice delivery')}</h2>
            <label>
              {t('Find invoices to deliver')}
              <input type="search" value={ds} onChange={(e) => setDs(e.target.value)} />
            </label>
            {delivery.data?.items.length || Object.keys(checkedDocs).length ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget),
                    ids = Object.keys(checkedDocs),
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
                      return result.invoiceIds.length + ' ' + t('invoice PDFs prepared.');
                    }
                    const rows = await mutate<{ invoiceId: string; contacts: number; state: string }[]>(
                      'emailInvoiceBatch',
                      'InvoiceEmailInput',
                      { invoiceIds: ids, includePdf: f.has('pdf'), message: val(f, 'message') }
                    );
                    const needsContact = rows.filter((row) => row.state === 'no_billing_contact');
                    setCheckedDocs(Object.fromEntries(needsContact.map((row) => [row.invoiceId, true as const])));
                    return (
                      rows.reduce((n, x) => n + x.contacts, 0) +
                      ' ' +
                      t('billing contacts selected for delivery.') +
                      ' ' +
                      rows.filter((x) => x.state === 'no_billing_contact' || x.state === 'skipped').length +
                      ' ' +
                      t('invoices skipped.') +
                      (needsContact.length ? ' ' +
                        t('Review the billing contacts for the skipped invoices, then retry those invoices.') : '')
                    );
                  });
                }}
              >
                {delivery.data?.items.map((i) => (
                  <div key={i.id}>
                    <label>
                      <input
                        type="checkbox"
                        name="invoice"
                        value={i.id}
                        checked={!!checkedDocs[i.id]}
                        onChange={(e) =>
                          setCheckedDocs((old) => withCheck(old, i.id, e.target.checked ? true : undefined))
                        }
                      />
                      {i.number} · {i.clientName ?? t('Customer')} · {amount(i.totalMinor, i.currency)} · {i.state}
                    </label>
                    {i.state === 'paid' ? (
                      <small>{t('Paid invoices are available for printing only in this batch.')}</small>
                    ) : (i.hasBillingEmail === false || i.hasEmailOnlyRecipient) && (
                      <small>
                        {t(i.hasBillingEmail === false
                          ? 'Email delivery needs a billing contact with an enabled billing email for this invoice.'
                          : 'Billing contacts without Client Hub access receive the invoice email without an online payment link.')}
                        {i.clientName && <> <Link href={'/clients/' + i.clientId + '#contacts'}>{t('Review client contacts')}</Link></>}
                      </small>
                    )}
                  </div>
                ))}
                <label>
                  {t('Customer message')}
                  <textarea name="message" maxLength={1600} />
                </label>
                <label>
                  <input type="checkbox" name="pdf" defaultChecked /> {t('Attach invoice PDF to email')}
                </label>
                <SelectionCount count={Object.keys(checkedDocs).length} clear={() => setCheckedDocs({})} />
                <button value="email" disabled={!Object.keys(checkedDocs).length}>
                  {t('Email selected invoices')}
                </button>
                <label>
                  <input type="checkbox" name="labels" defaultChecked /> {t('Include mailing labels')}
                </label>
                <button value="print" disabled={!Object.keys(checkedDocs).length}>
                  {t('Prepare print files')}
                </button>
              </form>
            ) : (
              <p>{t(deliverySearchPending || delivery.loading ? 'Loading invoices…' : 'No invoices to deliver.')}</p>
            )}
            <BillingPager
              page={{ ...delivery, loading: deliverySearchPending || delivery.loading }}
              label={t('Delivery invoice pages')}
            />
            {files && (
              <div className="wf-fields">
                <button onClick={() => downloadPdf(files.pdf, 'Invoices.pdf')}>{t('Download invoices')}</button>
                {files.labelsPdf && (
                  <button onClick={() => downloadPdf(files.labelsPdf!, 'Mailing labels.pdf')}>
                    {t('Download mailing labels')}
                  </button>
                )}
              </div>
            )}
          </section>
          <section className="wf-card">
            <h2>{t('Allocate one payment')}</h2>
            <BillingPicker choice={customers} label={t('Paying customer')} format={(c) => c.name} />
            <form
              key={client}
              onSubmit={(e) => {
                e.preventDefault();
                const form = e.currentTarget;
                const f = new FormData(form);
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
                      allocations: Object.entries(values).map(([invoiceId, v]) => ({
                        invoiceId,
                        amountMinor: minor(v, h.currency),
                      })),
                    }
                  );
                  form.reset();
                  setEntered({ client, values: {} });
                  return (
                    t('Payment recorded. Unallocated customer credit') +
                    ' ' +
                    amount(result.creditMinor, h.currency) +
                    '.'
                  );
                });
              }}
            >
              {allocations.data?.items.map((i) => (
                <label key={i.id}>
                  {i.number} {t('allocation ·')} {amount(i.availableMinor, i.currency)} {t('available')}
                  <input
                    type="number"
                    min="0"
                    step="any"
                    name={'amount-' + i.id}
                    value={values[i.id] ?? ''}
                    onChange={(e) =>
                      setEntered({ client, values: withCheck(values, i.id, e.target.value || undefined) })
                    }
                  />
                </label>
              ))}
              <BillingPager page={allocations} label={t('Customer invoice allocation pages')} />
              <div className="wf-fields">
                <label>
                  {t('Principal received')}
                  <input type="number" min="0.01" step="any" name="principal" required />
                </label>
                <label>
                  {t('Tip')}
                  <input type="number" min="0" step="any" name="tip" />
                </label>
                <label>
                  {t('Received on')}
                  <input name="date" type="date" required defaultValue={h.today} />
                </label>
                <label>
                  {t('Method')}
                  <select name="method">
                    {Object.entries(recordedPaymentMethods).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {t('Reference')}
                  <input name="reference" />
                </label>
              </div>
              <SelectionCount
                count={Object.keys(values).length}
                clear={() => setEntered({ client, values: {} })}
              />
              <button disabled={!customers.selected}>{t('Record allocated payment')}</button>
            </form>
          </section>
        </fieldset>
      }
    </>
  );
}
