import { graph } from '../../lib/staff';
export interface RecordName {
  id: string;
  name: string;
}
export interface Job {
  id: string;
  title: string;
  jobType: string;
  kind: string;
  memberIds: string[];
  canCost: boolean;
}
export interface Period {
  id: string;
  start: string;
  end: string;
  cadence: string;
  status: string;
}
export interface Entry {
  id: string;
  visitId?: string | null;
  memberId: string;
  jobId: string | null;
  category: string;
  source: string;
  startedAt: string;
  endedAt: string | null;
  approvedAt: string | null;
  paidAt: string | null;
  version: number;
  note: string;
  payable: boolean;
}
export interface Summary extends Period {
  time: {
    memberId: string;
    name: string;
    regularSeconds: number;
    overtimeSeconds: number;
    doubleSeconds: number;
    breakSeconds: number;
    unapproved: number;
    running: number;
  }[];
  extras: { memberId: string; kind: string; amountMinor: string }[];
}
export interface Margin {
  postedCostMinor?: string | null;
  estimatedRevenueMinor?: string | null;
  asOf: string;
  revenueMinor: string;
  materialMinor: string;
  laborMinor: string;
  expensesMinor: string;
  profitMinor: string;
  marginBps: number | null;
  thresholdBps: number | null;
  below: boolean;
}
export interface Home {
  crewClockEnabled: boolean | null;
  locationConfig: null | { mode: string; radiusM: number };
  viewerId: string;
  timezone: string;
  currency: string;
  members: RecordName[];
  jobs: Job[];
  periods: Period[];
  categories: { id: string; code: string; label: string; enabled: boolean; payable: boolean }[];
  expenses: RecordName[];
  approvals: { id: string; title: string; amountMinor: string; expenseOn: string }[];
  qbo: { id: string; account: string }[];
  visits: { id: string; title: string }[];
  tips: { id: string; jobId: string; amountMinor: string; date: string }[];
  reminders: { id: string; subject: string; body: string }[];
  canPrepare: boolean;
  canSetRates: boolean;
  canSetThresholds: boolean;
  canCost: boolean;
  canApprove: boolean;
  canConfirm: boolean;
  canExpense: boolean;
  canExpenseCategory: boolean;
  canSetOvertime: boolean;
  canConfigureCategories: boolean;
}
export type Action = (work: () => Promise<unknown>, success: string) => Promise<void>;
export const uid = () => crypto.randomUUID();
export const today = () => new Date().toLocaleDateString('en-CA');
export function amount(value: string, currency: string) {
  const currencyFormat = new Intl.NumberFormat(undefined, { style: 'currency', currency });
  const [units, subunits = ''] = value.split('.');
  const precision = subunits.replace(/0+$/, '');
  const digits = (currencyFormat.resolvedOptions().maximumFractionDigits ?? 2) + precision.length;
  const formatter = precision.length ? new Intl.NumberFormat(undefined, {
    style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits,
  }) : currencyFormat;
  const n = BigInt(units + precision),
    absolute = n < 0n ? -n : n,
    scale = 10n ** BigInt(digits);
  const parts = formatter.formatToParts(
    n < 0n ? (absolute >= scale ? -(absolute / scale) : -0) : absolute / scale
  );
  return parts
    .map((p) => (p.type === 'fraction' ? (absolute % scale).toString().padStart(digits, '0') : p.value))
    .join('');
}
export function minor(value: string, currency: string) {
  const digits =
    new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
  const parts = value.replace(/^-/, '').split('.');
  if (!/^-?\d+(\.\d+)?$/.test(value) || (parts[1]?.length ?? 0) > digits)
    throw Error('Amount must use the decimal places supported by ' + currency + '.');
  const units = BigInt(parts[0]) * 10n ** BigInt(digits) + BigInt((parts[1] ?? '').padEnd(digits, '0') || '0');
  return (value.startsWith('-') ? -units : units).toString();
}
export const val = (f: FormData, n: string) => String(f.get(n) ?? '');
export const num = (f: FormData, n: string) => (val(f, n) === '' ? null : Number(val(f, n)));
export const iso = (s: string) => new Date(s).toISOString();
export async function mutate<T = unknown>(
  name: string,
  type: string,
  input: Record<string, unknown>,
  fields = '',
  request = graph
) {
  const result = await request<Record<string, T>>(
    'mutation($i:' + type + '!){' + name + '(input:$i)' + (fields ? ' {' + fields + '}' : '') + '}',
    { i: { commandId: uid(), ...input } }
  );
  return result[name];
}
