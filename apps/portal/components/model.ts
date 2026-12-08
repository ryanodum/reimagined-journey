export interface Appointment {
  id: string;
  revision: number;
  kind: string;
  localDay: string;
  service?: string;
  startsAt: string | null;
  endsAt: string | null;
  timezone: string;
  property: string;
  staff: string[];
  portraits: { firstName: string; assetId: string }[];
  rescheduleRequested?:boolean;
  confirmed: boolean;
  arrivalWindowMinutes: number | null;
}
export interface HubRequest {
  id: string;
  summary: string;
  status: string;
  createdAt: string;
}
export interface Question {
  id: string;
  label: string;
  kind: string;
  required?: boolean;
  choices?: string[];
}
export interface HubForm {
  id: string;
  name: string;
  version: number;
  bookingType: string;
  timezone?: string;
  pages: { heading: string; questions: Question[] }[];
  services: { id: string; name: string; durationMinutes: number; quantityAllowed: boolean }[];
}
export interface DocumentSummary {
  currentRevision?: boolean; deliveredRevision?:number;
  dueOn?: string | null;
  issuedOn?: string | null;
  outstandingMinor?: string | null;
  pastDue?: boolean;
  subtotalMinor?:string|null;
  paidMinor?:string|null;
  discountMinor?: string | null;
  taxMinor?: string | null;
  lines?: { description: string; quantity: string | null; totalMinor: string }[];
  customFields?: { name: string; value: string | boolean; unit: string | null }[];
  id: string;
  number: string;
  status: string;
  currency: string;
  totalMinor: string | null;
}
export interface Overview {
  business: {
    name: string;
    contact: string | null;
    logoId: string | null;
    brandPrimary?: string | null;
    brandAccent?: string | null;
    quoteLabel?: string;
  };
  client: { id: string; name: string };
  contact: { id: string; name: string };
  preview: boolean;
  sharedQuoteId?: string;
  walletAvailable: boolean;
  membershipChoices?: {offers:{id:string;name:string;description:string;feeMinor:string;currency:string;renewalPeriod:string;renewalLabel:string;benefitLabel:string;benefitPeriod:string|null;benefits:{id:string;serviceName:string;includedQuantity:string}[]}[];methods:{id:string;name:string}[];canManage:boolean};
  memberships?: {autoCharge:boolean;reminders?:{id:string;benefitId:string;status:string;dueOn:string}[];autoRenew:boolean;id:string;name:string;state:string;renewsOn:string;priorityBooking:boolean;currency:string;discountCategoryName:string|null;discountMode:string;discountBps:number;discountFixedMinor:string;equipmentIds:string[];benefits:{id:string;serviceId:string;remainingQuantity:string;includedQuantity:string;serviceName:string}[]}[];
  waivers?: {
    id: string;
    kind: string;
    title: string;
    body: string;
    status: string;
    require_signature: boolean;
    invoice_number:string|null; through_date:string|null; amount_minor:string|null; currency:string|null; signed_at:string|null;
    signer_name: string | null;
  }[];
  changeOrders?: {id:string;title:string;number:string;scopeSummary:string;status:string;originalTotalMinor:string|null;revisedTotalMinor:string|null;totalDeltaMinor:string;currency:string;lines:{action:string;description:string;quantity:string;unitPriceMinor:string;originalUnitPriceMinor:string|null;originalLineTotalMinor:string|null;revisedUnitPriceMinor:string|null;revisedLineTotalMinor:string}[]}[];
  consumerFinancing?: { id: string; title: string; state: string; amountMinor: string }[];
  expiresAt: string;
  properties: { id: string; label: string; address: string }[];
  equipment?: {
    id: string;
    propertyId: string;
    model: string;
    manufacturer: string | null;
    equipmentType: string | null;
    serialNumber: string;
    installedOn: string | null;
    warrantyExpiresOn: string | null;
    history:{id:string;day:string;kind:string;description:string}[];
  }[];
  forms: HubForm[];
  requests: HubRequest[];
  upcoming: Appointment[];
  past: Appointment[];
  hasMoreUpcoming?:boolean;
  hasMorePast: boolean;
  referral: null | { tenantId: string; code: string; formToken: string; message: string };
  quotes: DocumentSummary[];
  invoices: DocumentSummary[];
  receipts: DocumentSummary[];
}
export function displayState(state: string) {
  return state.replaceAll('_', ' ');
}
export async function hubApi<T>(action: string, body?: unknown): Promise<T> {
  const result = await fetch(
    '/api/hub/' + action,
    body === undefined
      ? { cache: 'no-store' }
      : {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          cache: 'no-store',
        },
  );
  const data = result.status === 204 ? null : await result.json().catch(() => null);
  if (!result.ok)
    throw Object.assign(new Error(data?.error?.message ?? 'The request could not be completed.'), {
      code: data?.error?.code,
      status: result.status,
    });
  return data;
}
export function errorText(e: unknown) {
  return e instanceof Error ? e.message : 'The request could not be completed.';
}
export function stamp(
  iso: string,
  zone?: string,
  opts: Intl.DateTimeFormatOptions = { dateStyle: 'medium' },
) {
  return new Intl.DateTimeFormat('en-US', { ...opts, ...(zone ? { timeZone: zone } : {}) }).format(
    new Date(iso),
  );
}

export function cash(minor: string, currency: string) {
  const format = new Intl.NumberFormat('en-US', { style: 'currency', currency });
  const places = format.resolvedOptions().maximumFractionDigits ?? 2;
  const raw = BigInt(minor),
    absolute = raw < 0n ? -raw : raw;
  const unit = 10n ** BigInt(places);
  const parts = format.formatToParts(absolute / unit);
  return (
    (raw < 0n ? '−' : '') +
    parts
      .map((p) => (p.type === 'fraction' ? String(absolute % unit).padStart(places, '0') : p.value))
      .join('')
  );
}

export function initials(name: string) {
  return name
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word.charAt(0).toUpperCase())
    .join('');
}

export function contactLink(contact?: string | null) {
  const value = contact?.trim();
  if (!value) return null;
  if (/^[^\s@?]+@[^\s@?]+\.[^\s@?]+$/.test(value)) return 'mailto:' + value;
  if (/^[+\d(][\d() +.-]{5,}$/.test(value)) return 'tel:' + value.replace(/[^+\d]/g, '');
  return null;
}

export function calendarDay(date: string) {
  return stamp(date.slice(0, 10) + 'T12:00:00Z', 'UTC', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export function badgeText(color?: string | null) {
  if (!color || !/^#[0-9a-f]{6}$/i.test(color)) return undefined;
  const channels = [1, 3, 5]
    .map((i) => parseInt(color.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722 > 0.179 ? '#080808' : '#ffffff';
}
