'use client';
import { CatalogItemPicker } from '../CatalogItemPicker';
import { major } from '../quotes/model';
import { InvoiceFocus, InvoiceLines, type Preview } from './InvoiceFocus';
import { RecordBusinessUnit } from '../BusinessUnitsPanel';
import { RecordCustomFields } from '../RecordCustomFields';
import '../operations.css';
import { useWebLocale } from '../WebLocale';
import { useWorkspace } from '../WorkspaceContext';
import { InvoiceTaxSelect } from '../TaxSettings';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { CashEntry, type CashDraft } from './CashEntry';
import { useEffect, useRef, useState } from 'react';
import { graph, message } from '../../lib/staff';
import { Alert, Feedback } from '../ui';
import '../workforce/workforce.css';
import './billing.css';
import ProgressBilling from './ProgressBilling';
import StatementExport from './StatementExport';
import InvoiceHistory from './InvoiceHistory';
import InvoiceBatches from './InvoiceBatches';
import { amount, minor, val, type Invoice, type Run, type Statement } from './model';
import { useBillingMutation } from './commands';
import {
  BillingPager,
  BillingPicker,
  invoiceQuery,
  totalsQuery,
  useBillingChoice,
  useBillingPage,
  useBillingRead,
  useSearchValue,
  type BillingClient,
  type BillingCredit,
  type BillingInvoice,
  type BillingJob,
  type BillingMeta,
  type InvoiceTotals,
} from './billing-pages';

const billingSections = {
  invoices: 'Invoices',
  progress: 'Progress billing',
  statements: 'Statements',
  batches: 'Batches',
} as const;
type BillingSection = keyof typeof billingSections;

export type BillingLink = { invoice: string; search: string; status: string };
function updateLink(changes: Partial<BillingLink>) {
  const url = new URL(window.location.href);
  for (const [key, value] of Object.entries(changes)) {
    if (value && !(key === 'status' && value === 'all')) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
    if (key === 'invoice') url.searchParams.delete('invoiceId');
  }
  window.history.replaceState(window.history.state, '', url);
}
export default function Billing({ initial }: { initial: BillingLink }) {
  const { t } = useWebLocale();
  const { legacyModules } = useWorkspace();
  const requested = useSearchParams().get('section') ?? 'invoices';
  const selected = Object.hasOwn(billingSections, requested) ? requested as BillingSection : 'invoices';
  const section = billingSections[selected];
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [ok, setOk] = useState(''),
    [rev, setRev] = useState(0),
    [link, setLink] = useState(initial);
  const createClient = useBillingChoice<BillingClient>({ kind: 'clients', purpose: 'create' }, rev, false);
  const context = createClient.page;
  const [meta, setMeta] = useState<BillingMeta>();
  useEffect(() => {
    if (context.data) setMeta({ today: context.data.today, currency: context.data.currency });
  }, [context.data]);
  const home = context.error ? undefined : (context.data ?? meta);
  useEffect(() => {
    function restore() {
      const params = new URLSearchParams(window.location.search);
      const status = params.get('status') ?? 'all';
      setLink({
        invoice: params.get('invoice') ?? params.get('invoiceId') ?? '',
        search: params.get('search') ?? '',
        status: ['all', 'draft', 'issued', 'partially paid', 'past due', 'paid', 'written_off', 'void'].includes(status)
          ? status
          : 'all',
      });
    }
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, []);
  function changed(values: Partial<BillingLink>) {
    setLink((current) => ({ ...current, ...values }));
    updateLink(values);
  }
  function openSection(key: string) {
    if (key === selected) return;
    const url = new URL(window.location.href);
    if (key === 'invoices') url.searchParams.delete('section');
    else url.searchParams.set('section', key);
    url.hash = '';
    window.history.pushState(null, '', url);
  }
  const run: Run = async (fn, m) => {
    setBusy(true);
    setError('');
    setOk('');
    try {
      await fn();
      setRev((v) => v + 1);
      setOk(typeof m==='function' ? m() : m);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="wf-page ops-billing">
      <header>
        <h1>{t(section === 'Invoices' ? 'Invoices' : 'Billing')}</h1>
        {section === 'Invoices' && (!!createClient.selected || !!context.data?.items.length) && (
          <a className="fw-button" href="#new-invoice">
            {t('New invoice')}
          </a>
        )}
      </header>
      <Alert>{error || context.error}</Alert>
      <Feedback>{ok}</Feedback>
      {
        <>
          <nav className="wf-tabs" aria-label={t('Billing sections')}>
            {legacyModules && <a href="/financial-services">{t('Financial services')}</a>}
            <a href="/billing/payouts">{t('Payouts')}</a>
            <a href="/invoice-content">{t('Invoice attachments')}</a>
            <a href="/invoice-delivery">{t('Delivery and payment terms')}</a>
            {Object.entries(billingSections).map(([key, label]) => (
              <button key={key} aria-current={selected === key ? 'page' : undefined} onClick={() => openSection(key)}>
                {t(label)}
              </button>
            ))}
          </nav>
          <fieldset className="wf-body" disabled={busy}>
            {section === 'Batches' ? (
              home && <InvoiceBatches h={home} />
            ) : section === 'Invoices' ? (
              <Invoices
                createClient={createClient}
                meta={home}
                run={run}
                revision={rev}
                onPaymentChanged={() => setRev((v) => v + 1)}
                link={link}
                changed={changed}
              />
            ) : section === 'Progress billing' ? (
              home && <ProgressBilling h={home} run={run} revision={rev} />
            ) : (
              home && <Statements h={home} revision={rev} />
            )}
          </fieldset>
        </>
      }
    </section>
  );
}
function partiallyPaid(invoice: Invoice) {
  return (
    invoice.state === 'issued' &&
    BigInt(invoice.outstandingMinor) > 0n &&
    BigInt(invoice.outstandingMinor) < BigInt(invoice.totalMinor)
  );
}
function Invoices({
  createClient,
  meta,
  run,
  revision,
  onPaymentChanged,
  link,
  changed,
}: {
  createClient: ReturnType<typeof useBillingChoice<BillingClient>>;
  meta?: BillingMeta;
  run: Run;
  revision: number;
  onPaymentChanged: () => void;
  link: BillingLink;
  changed: (values: Partial<BillingLink>) => void;
}) {
  const mutate = useBillingMutation();
  const { t, systemValue } = useWebLocale();
  const cashDrafts = useRef(new Map<string, CashDraft>());
  const [source, setSource] = useState('manual');
  const blankLine = { description:'', quantity:'1', price:'', catalogItemId:undefined as string|undefined, taxable:undefined as boolean|undefined, fixedDiscount:'', percentDiscount:'' };
  const [lines, setLines] = useState([blankLine]);
  const [review,setReview] = useState<{preview:Preview; signature:string}>();
  useEffect(()=>setReview(undefined),[lines,source,createClient.id]);
  const [sendId,setSendId] = useState('');
  const gateway = useBillingRead<{card:boolean;status:string}>('{result:officePaymentStatus}',{},0);
  const canAcceptCard = gateway?.data?.card;
  const taxes = useBillingRead<{profiles:{isDefault:boolean}[]}>('{result:taxSettings}',{},0);
  const defaultTaxable = !!taxes?.data?.profiles.some(p=>p.isDefault);
  const searchParams = useSearchParams();
  const clientParam=searchParams.get('client');
  const prefilled=useRef('');
  useEffect(()=>{
    if(clientParam && prefilled.current!==clientParam){prefilled.current=clientParam;createClient.select(clientParam);}
  },[clientParam,createClient.select]);
  const linkedId = searchParams.get('new') === 'job' ? searchParams.get('job') : null;
  const linked = useBillingRead<{ items: BillingJob[] }>(
    'query($i:BillingChoiceInput!){result:financialChoices(input:$i)}',
    { i: { kind: 'jobs', purpose: 'create', id: linkedId, first: 1 } }, 0, !!linkedId);
  const usedLink = useRef('');
  const [readyJob, setReadyJob] = useState<BillingJob>();
  const search = useSearchValue(link.search);
  const filters = { search, status: link.status };
  const page = useBillingPage<BillingInvoice>('invoices', filters, revision);
  const totals = useBillingRead<InvoiceTotals>(totalsQuery, { input: filters }, revision);
  const depositClient = useBillingChoice<BillingClient>({ kind: 'clients', purpose: 'deposit' }, revision, false);
  const client = createClient.id;
  const createJob = useBillingChoice<BillingJob>(
    { kind: 'jobs', purpose: 'create', clientId: client },
    revision,
    false,
    source === 'job' && !!client
  );
  const ready = useBillingPage<BillingJob>('choices', { kind: 'jobs', purpose: 'ready' }, revision, true, 1);
  useEffect(() => {
    if (readyJob && client === readyJob.clientId && source === 'job') {
      createJob.select(readyJob.id);
      setReadyJob(undefined);
    }
  }, [readyJob, client, source, createJob.select]);
  useEffect(() => {
    const job = linked?.data?.items[0];
    if (!job || job.id === usedLink.current) return;
    usedLink.current = job.id;
    const url = new URL(window.location.href);
    url.searchParams.delete('new');
    url.searchParams.delete('job');
    window.history.replaceState(window.history.state, '', url);
    setSource('job');
    createClient.select(job.clientId);
    setReadyJob(job);
    document.getElementById('new-invoice')?.scrollIntoView();
  }, [linked, createClient.select]);
  const filtered = search === link.search ? (page.data?.items ?? []) : [];
  const inPage = filtered.find((row) => row.id === link.invoice);
  const detail = useBillingRead<BillingInvoice | null>(
    invoiceQuery,
    { id: link.invoice },
    revision,
    !!link.invoice && !!page.data && !inPage
  );
  const exact = detail?.data;
  const matches =
    exact &&
    (link.status === 'all' ||
      link.status === exact.state ||
      (link.status === 'past due' && exact.pastDue) ||
      (link.status === 'partially paid' && partiallyPaid(exact))) &&
    (exact.number + ' ' + (exact.clientName ?? '')).toLowerCase().includes(link.search.trim().toLowerCase());
  // A bookmarked or explicitly selected invoice remains the sole target of every financial action.
  const invoice = link.invoice ? (inPage ?? exact) : filtered[0];
  const outsideFilters = !!link.invoice && !!exact && !inPage && !matches;
  const credits = useBillingChoice<BillingCredit>(
    { kind: 'credits', clientId: invoice?.clientId, currency: invoice?.currency },
    revision,
    true,
    !!invoice?.canCredit && invoice.state === 'issued'
  );
  const h = meta ?? page.data ?? createClient.page.data;
  const metrics = totals?.data
    ? [
        { label: 'Overdue', tone: 'late', card: totals.data.overdue },
        { label: 'Open, not yet due', tone: 'neutral', card: totals.data.open },
        { label: 'Payments received, last 30 days', tone: 'done', card: totals.data.recent },
      ]
    : [];
  if (!h)
    return (
      <>
        {page.error || createClient.error ? (
          <Alert>{page.error ?? createClient.error}</Alert>
        ) : (
          <p role="status">{t('Loading billing…')}</p>
        )}
      </>
    );
  const invoiceCurrency = source === 'job' && createJob.selected ? createJob.selected.currency : h.currency;
  return (
    <>
      <div className="invoice-metrics" aria-label={t('Invoice totals')}>
        {metrics.map(({ label, tone, card }) => (
          <section key={label}>
            <strong>
              <i className="metric-dot" data-tone={tone} />
              {t(label)}
            </strong>
            <b>
              {(card.amounts.length ? card.amounts : [{ currency: h.currency, amountMinor: '0' }]).map((a) => (
                <span key={a.currency}>{amount(a.amountMinor, a.currency)}</span>
              ))}
            </b>
            <small>
              {card.count} {t(card.count === 1 ? 'invoice' : 'invoices')}
            </small>
          </section>
        ))}
      </div>
      <Alert>
        {page.error ||
          totals?.error ||
          detail?.error ||
          linked?.error ||
          (linked?.data && !linked.data.items.length ? t('The selected job is unavailable.') : '') ||
          ready.error ||
          credits.error ||
          createClient.error ||
          depositClient.error}
      </Alert>
      {!!ready.data?.items[0] && (
        <div className="ops-banner">
          <strong>
            {ready.data.totalCount}{' '}
            {t(ready.data.totalCount === 1 ? 'job is ready to invoice' : 'jobs are ready to invoice')}
          </strong>
          <a
            href="#new-invoice"
            onClick={() => {
              const first = ready.data!.items[0];
              setSource('job');
              createClient.select(first.clientId);
              setReadyJob(first);
            }}
          >
            {t('Review and bill')}
          </a>
        </div>
      )}
      <div className="invoice-desk">
        <section className="wf-card invoice-list">
          <h2>{t('Issued invoices')}</h2>
          <div className="wf-fields">
            <label>
              {t('Find invoice')}
              <input
                value={link.search}
                onChange={(e) => changed({ search: e.target.value })}
                placeholder={t('Invoice number or customer')}
              />
            </label>
            <label>
              {t('Status')}
              <select value={link.status} onChange={(e) => changed({ status: e.target.value })}>
                {['all', 'draft', 'issued', 'partially paid', 'past due', 'paid', 'written_off', 'void'].map((x) => (
                  <option value={x} key={x}>
                    {x === 'partially paid' ? t('Partially paid') : systemValue(x.replace('_', ' '))}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {!page.loading && page.data && !filtered.length && !link.search && link.status==='all' && <p>
            {t('Create your first invoice to start tracking payments.')} <a href="#new-invoice">{t('New invoice')}</a></p>}
          {filtered.length ? (
            <div className="wf-scroll">
              <table>
                <thead>
                  <tr>
                    <th>{t('Invoice')}</th>
                    <th>{t('Customer')}</th>
                    <th>{t('Amount')}</th>
                    <th>{t('Outstanding')}</th>
                    <th>{t('Status')}</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((i) => (
                    <tr key={i.id} data-selected={invoice?.id === i.id}>
                      <td>
                        <button onClick={() => changed({ invoice: i.id })}>{i.number}</button>
                      </td>
                      <td>{i.clientName}</td>
                      <td>{amount(i.totalMinor, i.currency)}</td>
                      <td>{amount(i.outstandingMinor, i.currency)}</td>
                      <td>
                        <span
                          className="ops-pill"
                          data-tone={i.pastDue ? 'late' : i.state === 'paid' ? 'done' : 'neutral'}
                        >
                          {i.pastDue
                            ? t('Past due')
                            : partiallyPaid(i)
                              ? t('Partially paid')
                              : systemValue(i.state)}
                          {i.pastDue && partiallyPaid(i) ? ' · ' + t('Partially paid') : ''}
                        </span>
                        {i.isProgress ? t(' · Progress') : ''}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p role="status">
              {t(
                page.loading || link.search !== search
                  ? 'Loading invoices…'
                  : 'No invoices match the current filters.'
              )}
            </p>
          )}
          {page.data && totals?.data && search === link.search && (
            <small className="billing-range">
              {totals.data.totalCount ? (page.pageNumber - 1) * 25 + 1 : 0}–
              {(page.pageNumber - 1) * 25 + filtered.length} / {totals.data.totalCount}
            </small>
          )}
          <BillingPager page={page} label={t('Invoice pages')} />
        </section>
        {invoice ? (
          <aside className="wf-card invoice-focus" aria-label={t('Selected invoice')}>
            <small>
              {t('Invoice')} {invoice.number}
            </small>
            <h2>{amount(invoice.totalMinor, invoice.currency)}</h2>
            <strong>{invoice.clientName}</strong>
            {outsideFilters && (
              <div>
                <p>{t('The selected invoice is outside the current filters.')}</p>
                <button type="button" onClick={() => changed({ invoice: '' })}>
                  {t('Clear selected invoice')}
                </button>
              </div>
            )}
            <dl>
              <dt>{t('Due')}</dt>
              <dd>{invoice.dueOn}</dd>
              <dt>{t('Outstanding')}</dt>
              <dd>{amount(invoice.outstandingMinor, invoice.currency)}</dd>
            </dl>
            <InvoiceFocus key={invoice.id} invoice={invoice} revision={revision} run={run}
              open={sendId===invoice.id} setOpen={open=>setSendId(open?invoice.id:'')}/>
      <RecordBusinessUnit kind="invoice" id={invoice.id}/>
      <RecordCustomFields entityKind="invoice" entityId={invoice.id}/>
            <InvoiceHistory key={invoice.id} invoice={invoice} today={h.today} run={run} refresh={revision} onPaymentChanged={onPaymentChanged} />
            <Link href={'/invoices/' + invoice.id + '/tax'}>{t('Invoice tax details')}</Link>
          </aside>
        ) : (
          <aside className="wf-card">
            <h2>{t('Invoice details')}</h2>
            <p>
              {t(
                link.invoice
                  ? detail?.data === null
                    ? 'Invoice unavailable.'
                    : 'Loading invoice…'
                  : 'No invoices match the current filters.'
              )}
            </p>
          </aside>
        )}
      </div>
      <Link href="/settings/taxes">{t('Tax settings')}</Link>
      {invoice?.state === 'issued' && invoice.canRecord && (
        <CashEntry
          key={invoice.id}
          invoice={invoice}
          customer={invoice.clientName ?? ''}
          today={h.today}
          drafts={cashDrafts.current}
          run={run}
        />
      )}
      {invoice?.state === 'issued' && invoice.canCredit && !!credits.selected && (
        <form
          className="wf-card"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            void run(
              () =>
                mutate('applyFinancialCredit', 'FinancialCredit', {
                  invoiceId: invoice.id,
                  creditId: val(f, 'credit'),
                  amountMinor: minor(val(f, 'amount'), invoice.currency),
                  appliedOn: val(f, 'day'),
                }),
              t('Customer credit applied.')
            );
          }}
        >
          <h2>
            {t('Apply customer credit · ')}
            {invoice.number}
          </h2>
          <div className="wf-fields">
            <BillingPicker
              choice={credits}
              label={t('Credit')}
              name="credit"
              required
              format={(c) => c.kind + ' · ' + amount(c.availableMinor, c.currency)}
            />
            <label>
              {t('Credit amount')}
              <input required name="amount" type="number" min=".01" step="any" />
            </label>
            <label>
              {t('Applied on')}
              <input required name="day" type="date" defaultValue={h.today} />
            </label>
          </div>
          <button>{t('Apply credit')}</button>
        </form>
      )}
      {!createClient.error && (
        <form
          id="new-invoice" onChange={()=>setReview(undefined)}
          className="wf-card"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            let issuedInvoice=false;
            void run(async () => {
              const input = {
                clientId: client,
                ...(source === 'job' && { jobId: createJob.id, requireUnbilledJob: true }),
                issuedOn: val(f, 'issued'),
                dueOn: val(f, 'due') || undefined,
                taxProfileId: val(f, 'taxProfile') || undefined,
                term:
                  val(f, 'term') === 'month_end'
                    ? { mode: 'month_end' }
                    : val(f, 'term')
                      ? { mode: 'net', days: Number(val(f, 'term')) }
                      : undefined,
                currency: invoiceCurrency,
                allowPartial: f.has('partial'),
                allowCard: f.has('card'),
                allowAch: f.has('ach'),
                discountBps: val(f,'documentPercent') ? Math.round(Number(val(f,'documentPercent'))*100) : undefined,
                discountMinor: val(f, 'discount') ? minor(val(f, 'discount'), invoiceCurrency) : '0',
                lines:
                  source === 'manual'
                    ? lines.map((l) => ({
                        description: l.description,
                        quantity: l.quantity,
                        unitPriceMinor: minor(l.price, invoiceCurrency),
                        discountMinor:l.fixedDiscount ? minor(l.fixedDiscount,invoiceCurrency) : undefined,
                        discountBps:l.percentDiscount ? Math.round(Number(l.percentDiscount)*100) : undefined,
                        catalogItemId:l.catalogItemId, taxable: l.taxable ?? defaultTaxable,
                      }))
                    : undefined,
              };
              const signature=JSON.stringify(input);
              if (!review || review.signature !== signature) {
                const preview=await mutate<Preview>('previewOfficeInvoice','FinancialIssue',input);
                setReview({preview,signature});
                return;
              }
              const issued=await mutate<{id:string}>('issueFinancialInvoice','FinancialIssue',input);
              issuedInvoice=true;
              changed({invoice:issued.id,search:'',status:'all'});
              setSendId(issued.id);setReview(undefined);
              if (source === 'job') createJob.select('');
              setLines([blankLine]);
            }, () => issuedInvoice ? t('Invoice issued.') : t('Review the invoice before issuing.'));

          }}
        >
          <h2>{t('New invoice')}</h2>
          {!createClient.selected && <p>{t('Choose a customer to continue.')}</p>}
          <div className="wf-fields">
            <BillingPicker choice={createClient} label={t('Customer')} required format={(c) => c.name} />
            <InvoiceTaxSelect />
            <label>
              {t('Invoice source')}
              <select value={source} onChange={(e) => setSource(e.target.value)}>
                <option value="manual">{t('Standalone invoice')}</option>
                <option value="job">{t('Current job line items')}</option>
              </select>
            </label>
            {source === 'job' && (
              <BillingPicker
                choice={createJob}
                label={t('Job')}
                required
                blank={t('Choose a job')}
                format={(j) => j.title}
              />
            )}
          </div>
          {source === 'manual' && (
            <>
              <CatalogItemPicker invoice clientId={client} currency={invoiceCurrency} onAdd={item=>{
                setReview(undefined);
                setLines(rows=>[...(rows.length===1 && !rows[0].description && !rows[0].price ? [] : rows),
                  {...blankLine,description:item.name,catalogItemId:item.id,price:major(item.unitPriceMinor,invoiceCurrency),taxable:item.taxable}]);
              }}/>
              {lines.map((l, n) => (
                <div className="wf-fields" key={n}>
                  <label>
                    {t('Item description')}
                    <input
                      required
                      value={l.description}
                      onChange={(e) =>
                        setLines(lines.map((x, k) => (k === n ? { ...x, description: e.target.value } : x)))
                      }
                    />
                  </label>
                  <label>
                    {t('Quantity')}
                    <input
                      required
                      type="number"
                      step=".0001"
                      min=".0001"
                      value={l.quantity}
                      onChange={(e) =>
                        setLines(lines.map((x, k) => (k === n ? { ...x, quantity: e.target.value } : x)))
                      }
                    />
                  </label>
                  <label>
                    {t('Unit price (')}
                    {invoiceCurrency})
                    <input
                      required
                      type="number"
                      step="any"
                      value={l.price}
                      onChange={(e) =>
                        setLines(lines.map((x, k) => (k === n ? { ...x, price: e.target.value } : x)))
                      }
                    />
                  </label>
                  <label>{t('Line discount (')}{invoiceCurrency})<input type="number" min="0" step="any" value={l.fixedDiscount}
                    onChange={e=>setLines(lines.map((x,k)=>k===n?{...x,fixedDiscount:e.target.value,percentDiscount:''}:x))}/></label>
                  <label>{t('Line discount (%)')}<input type="number" min="0" max="100" step=".01" value={l.percentDiscount}
                    onChange={e=>setLines(lines.map((x,k)=>k===n?{...x,percentDiscount:e.target.value,fixedDiscount:''}:x))}/></label>
                  <label>
                    <input
                      type="checkbox"
                      checked={l.taxable ?? defaultTaxable}
                      onChange={(e) =>
                        setLines(lines.map((x, k) => (k === n ? { ...x, taxable: e.target.checked } : x)))
                      }
                    />{' '}
                    {t('Taxable')}
                  </label>
                  {lines.length > 1 && (
                    <button type="button" onClick={() => setLines(lines.filter((_, k) => k !== n))}>
                      {t('Remove item')}
                    </button>
                  )}
                </div>
              ))}
              <button
                type="button"
                onClick={() => setLines([...lines, blankLine])}
              >
                {t('Add line')}
              </button>
            </>
          )}
          <div className="wf-fields">
            <label>
              {t('Issue date')}
              <input name="issued" defaultValue={h.today} type="date" required />
            </label>
            <label>
              {t('Payment term')}
              <select name="term" defaultValue="">
                <option value="">{t('Use client default')}</option>
                <option value="0">{t('Due on receipt')}</option>
                {[7, 15, 30, 45, 60].map((days) => (
                  <option key={days} value={days}>
                    {t('Net ')}
                    {days}
                  </option>
                ))}
                <option value="month_end">{t('End of month')}</option>
              </select>
            </label>
            <label>
              {t('Due date')}
              <input name="due" type="date" aria-describedby="invoice-term-hint" />
              <small id="invoice-term-hint">{t('Leave blank to apply the customer’s payment terms.')}</small>
            </label>
            <label>{t('Invoice discount (%)')}<input name="documentPercent" type="number" min="0" max="100" step=".01" onChange={e=>{if(e.target.value) (e.currentTarget.form!.elements.namedItem('discount') as HTMLInputElement).value='';}}/></label>
            <label>
              {t('Invoice discount (')}
              {invoiceCurrency})<input name="discount" type="number" step="any" min="0" onChange={e=>{if(e.target.value) (e.currentTarget.form!.elements.namedItem('documentPercent') as HTMLInputElement).value='';}} />
            </label>
          </div>
          <div className="wf-fields">
            <label>
              <input key={String(canAcceptCard)} name="card" type="checkbox" disabled={!canAcceptCard} defaultChecked={canAcceptCard} />
              {t(' Allow card payment')}
              {!canAcceptCard && <small><Link href="/settings/payments">{t('Activate a payment gateway to accept cards.')}</Link></small>}
            </label>
            <label>
              <input name="ach" type="checkbox" />
              {t(' Allow ACH')}
            </label>
            <label>
              <input name="partial" type="checkbox" />
              {t(' Allow customer partial payments')}
            </label>
          </div>
          {review && <section><h3>{t('Review & Preview')}</h3>
            <InvoiceLines lines={review.preview.lines} currency={invoiceCurrency}/>
            <dl>{([['Subtotal','subtotalMinor'],['Discount','discountMinor'],['Tax','taxMinor'],['Deposits applied','depositMinor'],['Grand total','totalMinor'],['Amount due','outstandingMinor']] as const)
              .map(([label,key])=><div key={key}><dt>{t(label)}</dt><dd>{amount(review.preview[key],invoiceCurrency)}</dd></div>)}</dl>
          </section>}
          <button disabled={!createClient.selected || (source === 'job' && !createJob.selected)}>
            {review ? t('Issue invoice to') + ' ' + createClient.selected?.name : t('Review & Preview')}
          </button>
        </form>
      )}
      {!depositClient.error && (
        <form
          className="wf-card"
          onSubmit={(e) => {
            e.preventDefault();
            const form = e.currentTarget;
            const f = new FormData(form);
            void run(
              async () => {
                await mutate('recordFinancialDeposit', 'FinancialDeposit', {
                  clientId: val(f, 'client'),
                  method: val(f, 'method'),
                  currency: h.currency,
                  receivedOn: val(f, 'day'),
                  amountMinor: minor(val(f, 'amount'), h.currency),
                  reference: val(f, 'reference'),
                });
                // Keep the selected customer and receipt method for the next entry.
                (form.elements.namedItem('amount') as HTMLInputElement).value = '';
                (form.elements.namedItem('reference') as HTMLInputElement).value = '';
              },
              t('Deposit recorded.')
            );
          }}
        >
          <h2>{t('Customer deposit')}</h2>
          {!depositClient.selected && <p>{t('Choose a customer to continue.')}</p>}
          <div className="wf-fields">
            <BillingPicker
              choice={depositClient}
              label={t('Billing customer')}
              name="client"
              required
              format={(c) => c.name}
            />
            <label>
              {t('Amount received')}
              <input required type="number" min=".01" step="any" name="amount" />
            </label>
            <label>
              {t('Received on')}
              <input type="date" required name="day" defaultValue={h.today} />
            </label>
            <label>
              {t('Receipt method')}
              <select name="method">
                <option value="cash">{t('Cash')}</option>
                <option value="check">{t('Check')}</option>
                <option value="bank_transfer">{t('Bank transfer')}</option>
              </select>
            </label>
            <label>
              {t('Reference')}
              <input name="reference" />
            </label>
          </div>
          <button disabled={!depositClient.selected}>{depositClient.selected ? t('Record deposit for') + ' ' + depositClient.selected.name : t('Record customer deposit')}</button>
        </form>
      )}
    </>
  );
}
function Statements({ h, revision }: { h: BillingMeta; revision: number }) {
  const { t } = useWebLocale();
  const customers = useBillingChoice<BillingClient>({ kind: 'clients', purpose: 'statement' }, revision);
  const key = customers.id;
  const [choiceCurrency, setChoiceCurrency] = useState({ client: '', currency: '' });
  const currency = choiceCurrency.client === key ? choiceCurrency.currency : h.currency;
  const [statement, setStatement] = useState<Statement>(),
    [trial, setTrial] = useState<{ currency: string; debitsMinor: string; creditsMinor: string }[]>(),
    [err, setErr] = useState('');
  useEffect(() => {
    let active = true;
    setErr('');
    if (key)
      graph<{ financialStatement: Statement }>(
        'query($id:ID!,$c:String!){financialStatement(clientId:$id,currency:$c)}',
        { id: key, c: currency }
      )
        .then((r) => {
          if (active) setStatement(r.financialStatement);
        })
        .catch((e) => {
          if (active) setErr(message(e));
        });
    return () => {
      active = false;
    };
  }, [key, currency, revision]);
  const currencies = [...new Set([h.currency,currency,...(statement?.clientId === key ? statement.availableCurrencies : [])])];
  return (
    <>
      <section className="wf-card">
        <h2>{t('Customer statement')}</h2>
        <BillingPicker choice={customers} label={t('Customer')} format={(c) => c.name} />
        <label>{t('Currency')} <select value={currency} onChange={e => setChoiceCurrency({client:key, currency:e.target.value})}>
          {currencies.map(c => <option key={c}>{c}</option>)}</select></label>
        <Alert>{err}</Alert>
        {!err && statement && statement.currency === currency && statement.clientId === key && customers.selected && (
          <>
            <h3>
              {t('Balance ')}
              {amount(statement.balanceMinor, statement.currency)}
            </h3>
            <StatementExport key={key + currency} clientId={key} today={h.today} currency={statement.currency} />
            <div className="wf-scroll">
              <table>
                <thead>
                  <tr>
                    <th>{t('Date')}</th>
                    <th>{t('Activity')}</th>
                    <th>{t('Change')}</th>
                    <th>{t('Balance')}</th>
                  </tr>
                </thead>
                <tbody>
                  {statement.lines.map((l) => (
                    <tr key={l.id}>
                      <td>{l.date}</td>
                      <td>{l.memo}</td>
                      <td>{amount(l.changeMinor, statement.currency)}</td>
                      <td>{amount(l.balanceMinor, statement.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>
      <section className="wf-card">
        <h2>{t('Ledger reconciliation')}</h2>
        <button
          onClick={() =>
            graph<{ receivablesTrialBalance: NonNullable<typeof trial> }>('{receivablesTrialBalance}')
              .then((v) => setTrial(v.receivablesTrialBalance))
              .catch((e) => setErr(message(e)))
          }
        >
          {t('Check trial balance')}
        </button>
        {trial?.map((c) => (
          <p key={c.currency}>
            {c.currency}
            {t(' · Debits ')}
            {amount(c.debitsMinor, c.currency)}
            {t(' · Credits')} {amount(c.creditsMinor, c.currency)}
          </p>
        ))}
      </section>
    </>
  );
}
