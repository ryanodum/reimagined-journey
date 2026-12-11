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
export function signedMinor(value: unknown): bigint {
  if (typeof value === 'string' && value.startsWith('-')) return -minor(value.slice(1));
  return minor(value);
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
  optionId?: string | null;
  id: string;
  quantity: string;
  unitPriceMinor: string;
  unitCostMinor?: string;
  taxBps?: number;
  componentRateUnits?: number[];
  discountBps?: number;
  discountFixedMinor?: string | null;
  taxExempt?: boolean;
  isOptional?: boolean;
  isPreselected?: boolean;
  isSelected?: boolean;
}
export interface QuotePriceOptions {
  memberDiscount?: import('./membership-discounts.ts').DiscountRule[] | null;
  selectedOptionId?: string | null;
  selectedOptionalIds?: string[];
  depositMode?: 'none' | 'fixed' | 'percent';
  depositAmountMinor?: string | null;
  depositBps?: number | null;
  globalDiscountBps?: number;
  globalDiscountFixedMinor?: string | null;
  discountOrder?: 'exempt_first' | 'proportional';
}
export function memberSavings(items:{id:string;gross:bigint;eligible:boolean}[],rules:NonNullable<QuotePriceOptions['memberDiscount']>) {
  // Choose one membership per purchase. Explicit commercial discounts take precedence.
  let memberAmounts = items.map(()=>0n), memberTotal=0n, memberName:string|null=null, membershipId:string|null=null;
  for(const rule of rules) {
      let fixed=BigInt(rule.fixedMinor);
      const amounts=items.map(l=>{
        if(!l.eligible || l.gross<=0n) return 0n;
        const percentage=round(l.gross*BigInt(rule.rates[l.id] ?? 0),basis);
        const available=rule.eligibleIds.includes(l.id) ? (fixed<l.gross?fixed:l.gross) : 0n;
        if(percentage>=available) return percentage;
        fixed-=available;
        return available;
      });
      const total=amounts.reduce((a,b)=>a+b,0n);
      if(total>memberTotal) { memberAmounts=amounts; memberTotal=total; memberName=rule.name; membershipId=rule.membershipId; }
  }
  return {memberAmounts,memberTotal,memberName,membershipId};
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
      [...override].some((id) => !items.some((x) => x.id === id && !x.optionId && x.isOptional))
    )
      bad('Select only optional lines on this quote.');
  }
  let subtotal = 0n,
    discount = 0n,
    tax = 0n,
    cost = 0n;
  const grossValues = items.map((i) =>
    round(signedMinor(i.unitPriceMinor) * quantityUnits(i.quantity), scale),
  );
  const selections = items.map(
    (i) => i.optionId ? i.optionId === options.selectedOptionId : !i.isOptional || (override ? override.has(i.id) : (i.isSelected ?? i.isPreselected ?? false)),
  );
  const {memberAmounts,memberTotal,memberName,membershipId}=memberSavings(items.map((l,i)=>({id:l.id,gross:grossValues[i],
    eligible:selections[i] && !l.discountBps && !minor(l.discountFixedMinor ?? '0')})),
    options.globalDiscountBps || minor(options.globalDiscountFixedMinor ?? '0') ? [] : options.memberDiscount ?? []);
  const discounts = commercialDiscounts(
    items.map((l, i) => ({
      gross: grossValues[i]!,
      selected: selections[i]!,
      lineBps: l.discountBps ?? 0,
      fixed: minor(l.discountFixedMinor ?? '0')+memberAmounts[i],
      exempt: l.taxExempt ?? !(l.componentRateUnits?.some((rate) => rate > 0) || l.taxBps),
    })),
    {
      bps: options.globalDiscountBps ?? 0,
      fixed: minor(options.globalDiscountFixedMinor ?? '0'),
      order: options.discountOrder ?? 'proportional',
    },
    bad,
  );
  const lines = items.map((item, i) => {
    const q = quantityUnits(item.quantity),
      gross = grossValues[i]!,
      lineCost = round(minor(item.unitCostMinor ?? '0') * q, scale);
    const selected = selections[i]!,
      off = discounts[i]!.line + discounts[i]!.global;
    const lineTax = item.componentRateUnits
      ? item.componentRateUnits.reduce(
          (sum, rate) => sum + round((gross - off) * BigInt(rate), 10000000n),
          0n,
        )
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
      costMinor: amount(lineCost), memberDiscountMinor:amount(memberAmounts[i]),
    };
  });
  const revenue = subtotal - discount,
    total = revenue + tax,
    profit = revenue - cost;
  if (total < 0n || revenue < 0n) bad('Discounts and credit lines exceed the selected work.');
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
    membershipId, memberName, memberDiscountMinor:amount(memberTotal),
    subtotalMinor: amount(subtotal),
    discountMinor: amount(discount),
    taxMinor: amount(tax),
    totalMinor: amount(total),
    costMinor: amount(cost),
    profitMinor: amount(profit),
    marginBps: ratio !== null && Number.isSafeInteger(Number(ratio)) ? Number(ratio) : null,
    marginBpsExact: ratio?.toString() ?? null,
    depositMinor: amount(deposit),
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
    unitPriceMinor: amount(round(rawPrice, scale * basis)),
  };
}

/** Fixed document discounts use whole minor units. Equal fractions retain line order. */
export function commercialDiscounts(
  lines: { gross: bigint; lineBps: number; fixed: bigint; exempt: boolean; selected: boolean }[],
  document: { bps: number; fixed: bigint; order: 'exempt_first' | 'proportional' },
  invalid: (reason: string) => never,
) {
  const scale = 10000n;
  const validBps = (n: number) => Number.isInteger(n) && n >= 0 && n <= 10000;
  if (!validBps(document.bps) || document.fixed < 0n || (document.bps && document.fixed))
    invalid('Choose one valid document discount.');
  const discounts = lines.map((l) => {
    if (
      !validBps(l.lineBps) ||
      l.fixed < 0n ||
      (l.lineBps && l.fixed) ||
      (l.gross <= 0n && (l.fixed > 0n || l.lineBps > 0)) ||
      (l.gross >= 0n && l.fixed > l.gross)
    )
      invalid('Choose one valid line discount within the line amount.');
    const line = l.fixed || (l.gross > 0n ? (l.gross * BigInt(l.lineBps) + 5000n) / scale : 0n);
    // Sequential percentage discounts keep the historical single rounding boundary.
    const combined =
      l.gross <= 0n
        ? 0n
        : l.fixed > 0n
          ? l.fixed + ((l.gross - l.fixed) * BigInt(document.bps) + 5000n) / scale
          : (l.gross * (scale * scale - (scale - BigInt(l.lineBps)) * (scale - BigInt(document.bps))) +
              (scale * scale) / 2n) /
            (scale * scale);
    return { line, global: combined - line };
  });
  const candidates = lines
    .map((l, i) => ({ i, exempt: l.exempt, amount: l.gross - discounts[i]!.line, selected: l.selected }))
    .filter((l) => l.selected && l.amount > 0n);
  function distribute(group: typeof candidates, remaining: bigint) {
    if (!remaining || !group.length) return remaining;
    const base = group.reduce((sum, l) => sum + l.amount, 0n),
      amount = remaining < base ? remaining : base;
    const shares = group.map((l) => ({
      i: l.i,
      floor: (amount * l.amount) / base,
      fraction: (amount * l.amount) % base,
    }));
    let extra = amount - shares.reduce((sum, l) => sum + l.floor, 0n);
    for (const l of shares.sort((a, b) =>
      a.fraction === b.fraction ? a.i - b.i : a.fraction > b.fraction ? -1 : 1,
    )) {
      discounts[l.i]!.global = l.floor + (extra > 0n ? 1n : 0n);
      if (extra > 0n) extra--;
    }
    return remaining - amount;
  }
  const remaining =
    document.order === 'proportional'
      ? distribute(candidates, document.fixed)
      : distribute(
          candidates.filter((l) => !l.exempt),
          distribute(
            candidates.filter((l) => l.exempt),
            document.fixed,
          ),
        );
  if (remaining) invalid('Document discount exceeds the available line values.');
  return discounts;
}
