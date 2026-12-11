'use client';
import { useWorkspaceGraph } from './WorkspaceActor';
import { useFinancialRefresh } from './billing/FinancialRefresh';
import { useRef,useState } from 'react';
import { formatMinor } from '../lib/format-minor';
import {major} from './quotes/model';
import { message } from '../lib/staff';
import { useWebLocale } from './WebLocale';

export interface TaxWarning {
  mappingId: string;
  warningVersion: string;
  connectionId: string;
  invoiceId: string;
  number: string;
  currency?: string | null;
  localTaxMinor?: string | null;
  remoteTaxMinor: string | null;
  remoteTotalMinor: string | null;
  taxDiscrepancyMinor: string | null;
  taxVerification: 'unverified' | null;
}
export function InvoiceTaxWarnings({ warnings, busy, onDismiss }: {
  warnings: TaxWarning[];
  busy: boolean;
  onDismiss: (warning: TaxWarning) => void;
}) {
  const { locale, t } = useWebLocale();
  if (!warnings.length) return null;
  return (
    <section className="ab-card" aria-label={t('Tax reconciliation')}>
      <h2>{t('Review invoice tax')}</h2>
      {warnings.map((w) => {
        const money = (minor: string | null | undefined) =>
          minor != null && /^-?\d+$/.test(minor) && w.currency && /^[A-Z]{3}$/i.test(w.currency)
            ? formatMinor(minor, w.currency, locale === 'es' ? 'es-US' : 'en-US')
            : t('Amount unavailable');
        const unreadable = [
          w.remoteTaxMinor == null && t('tax amount'),
          w.remoteTotalMinor == null && t('invoice total'),
        ].filter(Boolean).join(', ');
        return (
          <div className="alert" key={w.mappingId}>
            <strong>{w.number || w.invoiceId}</strong>
            {w.taxVerification === 'unverified' && (
              <p>{t('Invoice synced. Review the missing or unreadable amounts in QuickBooks ({amounts}).')
                .replace('{amounts}', unreadable)}</p>
            )}
            {w.remoteTaxMinor != null && w.taxDiscrepancyMinor != null && w.taxDiscrepancyMinor !== '0' && (
              <p>{t('QuickBooks recalculated tax differs by {difference} (Fieldwork {local}, QuickBooks {remote}).')
                .replace('{difference}', money(w.taxDiscrepancyMinor))
                .replace('{local}', money(w.localTaxMinor))
                .replace('{remote}', money(w.remoteTaxMinor))}</p>
            )}
            <button type="button" className="secondary" disabled={busy} onClick={() => onDismiss(w)}
              aria-label={t('Dismiss tax warning for {invoice}').replace('{invoice}', w.number || w.invoiceId)}>
              {t('Dismiss')}
            </button>
          </div>
        );
      })}
    </section>
  );
}

export interface SettlementReceipt {
  id: string;
  principal: string;
  tip: string;
  fee: string;
  refunded: string;
  reference: string;
  currency: string;
  allocations: string[];
  allocationDetails?:{id:string;number:string;availableMinor:string}[];
  credits: string[];
  creditDetails?:{id:string;availableMinor:string}[];
  refundableTotal?:string;
  processor: boolean;
  availableTip?: string;
}
export interface Dispute {
  id: string;
  reference: string;
  paymentId: string;
  state: string;
  amount: string;
  fee: string;
  due: string;
  currency?: string;
  withheldMinor?: string;
  netFeeMinor?: string;
  ledgerBasis?: string;
  reviewMessage?: string;
}
function inMinor(value: string, currency: string) {
  const digits =
    new Intl.NumberFormat('en-US', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ??
    2;
  if (!/^\d+(?:\.\d+)?$/.test(value)) throw new Error('Enter a nonnegative currency amount.');
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length > digits) throw new Error('The amount has too many decimal places.');
  return String(BigInt(whole) * 10n ** BigInt(digits) + BigInt(fraction.padEnd(digits, '0') || 0));
}
export function RefundControl({
  receipt,
  refresh,
}: {
  receipt: SettlementReceipt;
  refresh: () => Promise<void>;
}) {
  const graph = useWorkspaceGraph();
  const activity = useFinancialRefresh(refresh);
  const request=useRef<{id:string;fingerprint:string}|null>(null);
  const sources = [
    ...receipt.allocations.map((id) => 'allocation/' + id),
    ...receipt.credits.map((id) => 'credit/' + id),
  ];
  const [chosen, select] = useState(sources[0] ?? ''),
    [principal, setPrincipal] = useState('0'),
    [tip, setTip] = useState('0'),
    [error, setError] = useState(''),
    [result, show] = useState(''),
    [busy, setBusy] = useState(false);
  const available=receipt.allocationDetails?.find(a=>'allocation/'+a.id===chosen)?.availableMinor ??
    receipt.creditDetails?.find(c=>'credit/'+c.id===chosen)?.availableMinor ?? (sources.length ? undefined : '0');
  if (!receipt.processor) return null;
  return (
    <details>
      <summary>Refund payment</summary>
      {activity.recovery}
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          show('');
          try {
            const [source, id] = chosen.split('/'),
              input = {
                paymentId: receipt.id,
                principalMinor: inMinor(principal, receipt.currency),
                tipMinor: inMinor(tip, receipt.currency),
                ...(source === 'allocation'
                  ? { allocationId: id }
                  : source === 'credit'
                    ? { creditId: id }
                    : {}),
              };
            const fingerprint=JSON.stringify(input);if(request.current?.fingerprint!==fingerprint)request.current={id:crypto.randomUUID(),fingerprint};
            const operation=source==='allocation'?'refundInvoiceAllocation':'requestRefund';
            const r=await graph<{refund:{state:string;reason?:string}}>('mutation($i:RefundRequestInput!){refund:'+operation+'(input:$i)}',{i:{...input,commandId:request.current.id}});
            if(r.refund.state!=='paused')request.current=null;
            if (r.refund.state !== 'paused') { setPrincipal('0'); setTip('0'); }
            show(
              r.refund.state === 'paused'
                ? (r.refund.reason==='awaiting_bank_deposit'?'Refund paused until the bank payment reaches the merchant.':'Refund paused at the processor balance limit.')
                : 'Refund submitted to the processor.',
            );
            await activity.refresh();
          } catch (e) {
            setError(message(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        {sources.length > 0 && (
          <label>
            Refund source
            <select value={chosen} onChange={(e) => select(e.target.value)}>
              {sources.map((s) => (
                <option key={s} value={s}>
                  {receipt.allocationDetails?.find(a=>'allocation/'+a.id===s)?.number??s.replace('/', ' · ')}
                </option>
              ))}
            </select>
          </label>
        )}
        {available!==undefined && receipt.availableTip!==undefined && <button type="button" className="secondary"
          onClick={()=>{
            const tip=BigInt(receipt.availableTip ?? '0');
            const room=receipt.refundableTotal ? BigInt(receipt.refundableTotal)-BigInt(available) : tip;
            setPrincipal(major(available,receipt.currency));
            setTip(major((room < tip ? room : tip).toString(),receipt.currency));
          }}>
          Use full remaining amount
        </button>}
        <label>
          Principal amount ({receipt.currency})
          <input
            inputMode="decimal"
            value={principal}
            onChange={(e) => setPrincipal(e.target.value)}
            required
          />
        </label>
        {Number(receipt.tip) > 0 && (
          <label>
            Tip amount ({receipt.currency})
            <input inputMode="decimal" value={tip} onChange={(e) => setTip(e.target.value)} required />
          </label>
        )}
        <button className="secondary" disabled={busy || activity.stale}>
          Submit refund
        </button>
      </form>
      {error && <p role="alert">{error}</p>}
      {result && <p role="status">{result}</p>}
    </details>
  );
}

export function DisputeControl({ dispute, refresh }: { dispute: Dispute; refresh: () => Promise<void> }) {
  const graph = useWorkspaceGraph();
  const activity = useFinancialRefresh(refresh);
  const [notice, setNotice] = useState('');
  const [description, change] = useState(''),
    [date, setDate] = useState(''),
    [customer, setCustomer] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  return (
    <details>
      <summary>
        {dispute.reference} · {dispute.state.replaceAll('_', ' ')}
      </summary>
      {activity.recovery}
      {notice && <p role="status">{notice}</p>}
      {['needs_response', 'inquiry_needs_response'].includes(dispute.state) && (
        <p>Evidence due {new Date(dispute.due).toLocaleString()}</p>
      )}
      {dispute.ledgerBasis === 'movements' && dispute.currency && dispute.withheldMinor !== undefined && (
        <p>
          Processor funds withheld{' '}
          {formatMinor(
            dispute.withheldMinor,
            dispute.currency,
            typeof navigator === 'undefined' ? 'en-US' : navigator.language,
          )}
        </p>
      )}
      {dispute.ledgerBasis === 'movements' &&
        dispute.currency &&
        dispute.netFeeMinor &&
        dispute.netFeeMinor !== '0' && (
          <p>
            Net processor fees{' '}
            {formatMinor(
              dispute.netFeeMinor,
              dispute.currency,
              typeof navigator === 'undefined' ? 'en-US' : navigator.language,
            )}
          </p>
        )}
      {dispute.ledgerBasis === 'legacy' && (
        <p role="status">This historical entry awaits the provider’s verified balance history.</p>
      )}
      <button
        type="button"
        className="secondary"
        disabled={busy || activity.stale}
        onClick={async () => {
          setBusy(true);
          setError('');
          try {
            await graph('mutation($i:RefreshDisputeInput!){refreshProcessorDispute(input:$i)}', {
              i: { commandId: crypto.randomUUID(), disputeId: dispute.id },
            });
            setNotice('Dispute status checked.');
            await activity.refresh();
          } catch (error) {
            setError(message(error));
          } finally {
            setBusy(false);
          }
        }}
      >
        Refresh from processor
      </button>
      {dispute.reviewMessage && <p role="status">{dispute.reviewMessage}</p>}
      {['needs_response', 'inquiry_needs_response'].includes(dispute.state) && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError('');
            try {
              await graph('mutation($i:DisputeEvidenceInput!){submitDisputeEvidence(input:$i)}', {
                i: {
                  commandId: crypto.randomUUID(),
                  disputeId: dispute.id,
                  description,
                  serviceDate: date || null,
                  customerName: customer || null,
                },
              });
              setNotice('Dispute evidence submitted.');
              change(''); setDate(''); setCustomer('');
              await activity.refresh();
            } catch (e) {
              setError(message(e));
            } finally {
              setBusy(false);
            }
          }}
        >
          <label>
            Service description
            <textarea
              maxLength={2000}
              required
              value={description}
              onChange={(e) => change(e.target.value)}
            />
          </label>
          <label>
            Customer name
            <input maxLength={200} value={customer} onChange={(e) => setCustomer(e.target.value)} />
          </label>
          <label>
            Service date
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          <button disabled={busy || activity.stale} className="secondary">
            Submit dispute evidence
          </button>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
    </details>
  );
}
