export interface Service {
  id: string;
  name: string;
  description?: string | null;
  durationMinutes: number;
  quantityAllowed: boolean;
  unitPriceMinor: number | string;
  currency: string;
}
export interface Question {
  id: string;
  label: string;
  kind: 'text' | 'number' | 'area' | 'date' | 'boolean' | 'single' | 'multiple' | 'images';
  required?: boolean;
  choices?: string[];
}
export interface PublishedForm {
  id: string;
  name: string;
  businessName: string;
  country?:string;
  contact?:string|null;
  logoAssetId?: string | null;
  version: number;
  accentColor?: string | null;
  timezone: string;
  bookingType: 'request' | 'assessment' | 'service';
  approvalRequired: boolean;
  pages: { heading: string; questions: Question[] }[];
  services: Service[];
}
export interface Address {
  line: string;
  city: string;
  region: string;
  postalCode: string;
  country: string;
  latitude: string;
  longitude: string;
}
export interface Slot {
  startsAt: string;
  endsAt: string;
  travelSeconds: number | null;
}
export type Answer = string | number | boolean | string[] | { value: number; unit: string };
export interface Receipt {
  requestId: string;
  receiptToken?: string;
  status: string;
  services?: {name:string;quantity:number;unitDurationMinutes:number;unitPriceMinor:string;currency:string}[];
  booking?: { startsAt: string | null; endsAt?: string | null; timezone: string | null };
}
export { today } from '../../../packages/i18n/src/local-day';
export class PublicCommandError extends Error {
  readonly code: string;
  readonly mapCenter?:{latitude:number;longitude:number};
  constructor(code: string, message: string,mapCenter?:{latitude:number;longitude:number}) {

    super(message);
    this.code = code;
    this.mapCenter=mapCenter;
  }
}
export async function publicCommand<T>(
  token: string,
  op: string,
  data: unknown,
  signal?: AbortSignal
): Promise<T> {
  const response = await fetch('/api/book/' + encodeURIComponent(token) + '/' + op, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    signal,
    cache: 'no-store'
  });
  const body = await response.json().catch(() => null);
  if (!response.ok)
    throw new PublicCommandError(
      body?.error?.code ?? 'UNAVAILABLE',
      body?.error?.message ??
        (response.status === 409
          ? 'That appointment is no longer available. Choose another time.'
          : 'The request could not be processed.'),body?.mapCenter
    );
  return body as T;
}
export function encodeFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(new Error('A selected photo could not be read.'));
    reader.readAsDataURL(file);
  });
}

export function timezoneLabel(zone:string) {
  try { return new Intl.DateTimeFormat('en-US',{timeZone:zone,timeZoneName:'longGeneric'})
    .formatToParts(new Date()).find(part=>part.type==='timeZoneName')?.value ?? zone;
  } catch { return zone; }
}
export function formatMoney(minor: string | number, currency: string): string {
  const formatter = new Intl.NumberFormat('en-US', { style: 'currency', currency });
  const digits = formatter.resolvedOptions().maximumFractionDigits ?? 2;
  const scale = 10n ** BigInt(digits);
  const amount = BigInt(minor);
  return formatter
    .formatToParts(amount / scale)
    .map((part) =>
      part.type === 'fraction' ? (amount % scale).toString().padStart(digits, '0') : part.value
    )
    .join('');
}
