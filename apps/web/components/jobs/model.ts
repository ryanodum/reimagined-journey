import { graph } from '../../lib/staff';
export type Summary = {
  id: string;
  number: string;
  title: string;
  kind: string;
  status: string;
  version: number;
  clientId: string;
  clientName: string;
  propertyId: string;
  address: string;
  startsOn: string | null;
  endsOn: string | null;
  currency: string;
  quoteId: string | null;
  requestId: string | null;
};
export type Visit = {
  id: string;
  scheduleItemId: string;
  version: number;
  state: string;
  day: string | null;
  startsAt: string | null;
  tzid: string;
  durationMinutes: number;
  memberIds: string[];
  instructions: string;
  instructionOverride: string | null;
};
export type JobLine = {
  discountBps:number|null; discountFixedMinor:string|null;
  id: string;
  description: string;
  quantity: string;
  unitPriceMinor: string | null;
  unitCostMinor: string | null;
  sourceQuoteLineId: string | null;
  imageId: string | null;
};
export type Job = Summary & {
  globalDiscountBps:number|null;globalDiscountFixedMinor:string|null;
  tzid: string;
  instructions: string;
  jobType: string;
  memberIds: string[];
  arrivalWindowMinutes: number | null;
  visits: Visit[];
  lines: JobLine[];
  canEdit: boolean;
  canPrice: boolean;
  canCreateInvoice: boolean;
  canCost: boolean;
  canReadMargin:boolean;
  pattern: {
    rrule: string;
    startsOn: string;
    endsOn: string | null;
    through: string;
    fillError: string | null;
    retryAt: string | null;
    localTime: string | null;
    durationMinutes: number;
    tzid: string;
  } | null;
  billing: {
    mode: string;
    fixedAmountMinor: string | null;
    anchorDate: string;
    nextBillAt: string | null;
    rrule: string | null;
    tzid: string;
    autocollect: boolean;
  } | null;
};
export const summary =
  'id number title kind status version clientName clientId propertyId address startsOn endsOn currency quoteId requestId';
export const detail =
  summary +
  ' globalDiscountBps globalDiscountFixedMinor instructions jobType memberIds arrivalWindowMinutes tzid canEdit canPrice canCreateInvoice canCost canReadMargin lines{id description quantity unitPriceMinor unitCostMinor discountBps discountFixedMinor sourceQuoteLineId imageId} visits{id scheduleItemId version state day startsAt tzid durationMinutes memberIds instructions instructionOverride} pattern{rrule startsOn endsOn through localTime durationMinutes tzid fillError retryAt} billing{mode fixedAmountMinor anchorDate nextBillAt rrule tzid autocollect}';
export const queueOptions = [
  'all',
  'active',
  'unscheduled',
  'action_required',
  'requires_invoicing',
  'late',
  'ending_soon',
  'closed',
  'archived',
];
export async function readJob(id: string) {
  return (await graph<{ job: Job }>('query($id:ID!){job(id:$id){' + detail + '}}', { id })).job;
}
export async function writeJob(operation: string, inputType: string, input: object) {
  const result = await graph<Record<string, Job>>(
    'mutation($input:' + inputType + '!){' + operation + '(input:$input){' + detail + '}}',
    { input: { requestId: crypto.randomUUID(), ...input } },
  );
  return result[operation];
}
export function localDate(day?: string | null) {
  return day
    ? new Date(day + 'T12:00:00').toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      })
    : 'Unscheduled';
}
export function today() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
export function cadence(rule?: string | null) {
  return Object.fromEntries((rule ?? 'FREQ=WEEKLY;INTERVAL=1').split(';').map((s) => s.split('='))) as Record<
    string,
    string
  >;
}
