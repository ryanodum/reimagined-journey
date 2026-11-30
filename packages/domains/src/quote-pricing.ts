/** All prices cross the JSON boundary as decimal minor-unit strings. Quantities allow up to six fractional places. */
export class QuotePricingError extends Error {
  code: 'INVALID_INPUT' | 'CONFLICT' | 'NOT_FOUND' | 'FORBIDDEN';
  constructor(code: QuotePricingError['code'], message: string) {
    super(message);
    this.code = code;
  }
}
export function bad(message: string): never {
  throw new QuotePricingError('INVALID_INPUT', message);
}
const limit = 9223372036854775807n,
  scale = 1000000n,
  basis = 10000n;
export function minor(value: unknown): bigint {
  if (typeof value !== 'string' || !/^\d{1,19}$/.test(value) || BigInt(value) > limit)
    bad('Enter a nonnegative minor-unit amount that fits the ledger.');
  return BigInt(value);
}
export function amount(value: bigint): string {
  if (value > limit || value < -limit) bad('The calculated amount exceeds the ledger range.');
  return value.toString();
}
export function quantityUnits(value: unknown): bigint {
  if (typeof value !== 'string' || !/^\d{1,15}(\.\d{1,6})?$/.test(value))
    bad('Enter a positive quantity with up to six decimal places.');
  const [whole, frac = ''] = value.split('.');
  const result = BigInt(whole) * scale + BigInt(frac.padEnd(6, '0'));
  if (result <= 0n) bad('Enter a positive quantity.');
  return result;
}
export function bps(value: unknown, max = 10000): bigint {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max)
    bad('A percentage is outside its supported range.');
  return BigInt(value);
}
function round(value: bigint, divisor: bigint): bigint {
  const sign = value < 0n ? -1n : 1n,
    absolute = value * sign;
  return sign * ((absolute + divisor / 2n) / divisor);
}
export function markedUpPrice(cost: string, markup: number) {
  return amount(round(minor(cost) * (basis + bps(markup, 10000000)), basis));
}
export interface PricingLine {
  id: string;
  quantity: string;
  unitPriceMinor: string;
  unitCostMinor?: string;
  taxBps?: number;
  componentRateUnits?: number[];
  discountBps?: number;
  isOptional?: boolean;
  isPreselected?: boolean;
  isSelected?: boolean;
}
export interface QuotePriceOptions {
  selectedOptionalIds?: string[];
  depositMode?: 'none' | 'fixed' | 'percent';
  depositAmountMinor?: string | null;
  depositBps?: number | null;
  globalDiscountBps?: number;
}
export function priceQuote(items: PricingLine[], options: QuotePriceOptions = {}) {
  if (items.length > 100) bad('A quote supports at most 100 line items.');
  const seen = new Set<string>();
  for (const item of items) {
    if (!item.id || seen.has(item.id)) bad('Every quote line needs a unique ID.');
    seen.add(item.id);
  }
  let override: Set<string> | undefined;
  if (options.selectedOptionalIds !== undefined) {
    if (!Array.isArray(options.selectedOptionalIds)) bad('Supply an array of optional line IDs.');
    override = new Set(options.selectedOptionalIds);
    if (
      override.size !== options.selectedOptionalIds.length ||
      [...override].some((id) => !items.some((x) => x.id === id && x.isOptional))
    )
      bad('Select only optional lines on this quote.');
  }
  let subtotal = 0n,
    discount = 0n,
    tax = 0n,
    cost = 0n;
  const global = bps(options.globalDiscountBps ?? 0);
  const lines = items.map((item) => {
    const q = quantityUnits(item.quantity),
      gross = round(minor(item.unitPriceMinor) * q, scale),
      lineCost = round(minor(item.unitCostMinor ?? '0') * q, scale);
    const selected =
      !item.isOptional ||
      (override ? override.has(item.id) : (item.isSelected ?? item.isPreselected ?? false));
    const local = bps(item.discountBps ?? 0);
    // Sequential percentage discounts share a single rounding boundary for the line.
    const off = round(gross * (basis * basis - (basis - local) * (basis - global)), basis * basis);
    const lineTax = item.componentRateUnits
      ? item.componentRateUnits.reduce((sum, rate) => sum + round((gross - off) * BigInt(rate), 10000000n), 0n)
      : round((gross - off) * bps(item.taxBps ?? 0), basis);
    if (selected) {
      subtotal += gross;
      discount += off;
      tax += lineTax;
      cost += lineCost;
    }
    return {
      id: item.id,
      selected,
      subtotalMinor: amount(gross),
      discountMinor: amount(off),
      taxMinor: amount(lineTax),
      totalMinor: amount(gross - off + lineTax),
      costMinor: amount(lineCost)
    };
  });
  const revenue = subtotal - discount,
    total = revenue + tax,
    profit = revenue - cost;
  let deposit = 0n;
  switch (options.depositMode ?? 'none') {
    case 'none':
      if (options.depositBps != null || options.depositAmountMinor != null)
        bad('Remove the unused deposit amount.');
      break;
    case 'percent':
      if (options.depositAmountMinor != null) bad('Choose one deposit method.');
      deposit = round(total * bps(options.depositBps), basis);
      break;
    case 'fixed':
      if (options.depositBps != null) bad('Choose one deposit method.');
      deposit = minor(options.depositAmountMinor);
      if (deposit > total) deposit = total;
      break;
    default:
      bad('Unknown deposit method.');
  }
  const ratio = revenue ? round(profit * basis, revenue) : null;
  return {
    lines,
    subtotalMinor: amount(subtotal),
    discountMinor: amount(discount),
    taxMinor: amount(tax),
    totalMinor: amount(total),
    costMinor: amount(cost),
    profitMinor: amount(profit),
    marginBps: ratio !== null && Number.isSafeInteger(Number(ratio)) ? Number(ratio) : null,
    marginBpsExact: ratio?.toString() ?? null,
    depositMinor: amount(deposit)
  };
}
export interface AssemblyComponent {
  name: string;
  kind: 'material' | 'labor';
  quantity: string;
  unitCostMinor: string;
  markupBps: number;
}
export function priceAssembly(components: AssemblyComponent[]) {
  if (!components.length || components.length > 100)
    bad('An assembly requires between 1 and 100 components.');
  let rawCost = 0n,
    rawPrice = 0n;
  for (const component of components) {
    const extended = quantityUnits(component.quantity) * minor(component.unitCostMinor);
    rawCost += extended;
    rawPrice += extended * (basis + bps(component.markupBps, 10000000));
  }
  return {
    unitCostMinor: amount(round(rawCost, scale)),
    unitPriceMinor: amount(round(rawPrice, scale * basis))
  };
}
