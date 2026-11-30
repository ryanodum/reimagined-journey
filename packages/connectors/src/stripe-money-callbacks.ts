import type { MoneyEvent } from './money-services.ts';
type ObjectValue = Record<string, unknown>;
function record(v: unknown): ObjectValue | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as ObjectValue) : undefined;
}
function key(v: unknown) {
  return typeof v === 'string' ? v : typeof record(v)?.id === 'string' ? (record(v)!.id as string) : '';
}
function minor(v: unknown) {
  return typeof v === 'number' && Number.isSafeInteger(v) ? String(Math.abs(v)) : undefined;
}
/** Translate Stripe's actual signed webhook shapes. Other events are acknowledged without side effects. */
export function stripeMoneyEvent(raw: unknown, external: string): MoneyEvent | null {
  const env = record(raw),
    o = record(record(env?.data)?.object);
  if (!env || !o || env.account !== external || typeof env.id !== 'string' || typeof env.created !== 'number')
    return null;
  const at = new Date(env.created * 1000).toISOString(),
    id = key(o.id),
    base = { eventId: env.id, at, ref: id, currency: 'USD' };
  if (typeof o.currency === 'string' && o.currency.toLowerCase() !== 'usd') return null;
  if (env.type === 'treasury.received_credit.created' && o.status === 'succeeded')
    return {
      ...base,
      type: 'treasury_credit',
      entityRef: key(o.financial_account),
      amountMinor: minor(o.amount),
    };
  if (typeof env.type === 'string' && env.type.startsWith('treasury.outbound_transfer.')) {
    const type = (
      {
        posted: 'transfer_settled',
        failed: 'transfer_failed',
        canceled: 'transfer_failed',
        returned: 'transfer_returned',
      } as const
    )[String(o.status) as 'posted'];
    return type ? { ...base, type, amountMinor: minor(o.amount) } : null;
  }
  if (env.type === 'issuing_authorization.request') {
    const pending = record(o.pending_request),
      merchant = record(o.merchant_data),
      category = String(merchant?.category ?? '');
    return {
      ...base,
      type: 'authorize',
      entityRef: key(o.card),
      amountMinor: minor(pending?.amount),
      category,
      atm: category === 'automated_cash_disburse',
    };
  }
  if (env.type === 'issuing_authorization.updated' && o.status === 'reversed')
    return { ...base, type: 'reverse', entityRef: key(o.card), amountMinor: minor(o.amount ?? 0) };
  if (env.type === 'issuing_transaction.created' && o.type === 'capture')
    return {
      ...base,
      type: 'capture',
      ref: key(o.authorization),
      entityRef: key(o.card),
      amountMinor: minor(o.amount),
    };
  return null;
}
