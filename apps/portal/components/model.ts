export interface Appointment {
  id: string;
  revision: number;
  kind: string;
  localDay: string;
  startsAt: string | null;
  endsAt: string | null;
  timezone: string;
  property: string;
  staff: string[];
  portraits: { firstName: string; assetId: string }[];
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
  customFields?: { name: string; value: string | boolean; unit: string | null }[];
  id: string;
  number: string;
  status: string;
  currency: string;
  totalMinor: string | null;
}
export interface Overview {
  business: { name: string; contact: string | null; logoId: string | null; brandPrimary?: string | null; brandAccent?: string | null; quoteLabel?: string };
  client: { id: string; name: string };
  contact: { id: string; name: string };
  preview: boolean;
  walletAvailable: boolean;
  consumerFinancing?: {id:string;title:string;state:string;amountMinor:string}[];
  expiresAt: string;
  properties: { id: string; label: string; address: string }[];
  forms: HubForm[];
  requests: HubRequest[];
  upcoming: Appointment[];
  past: Appointment[];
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
          cache: 'no-store'
        }
  );
  const data = result.status === 204 ? null : await result.json().catch(() => null);
  if (!result.ok)
    throw Object.assign(new Error(data?.error?.message ?? 'The request could not be completed.'), {
      code: data?.error?.code,
      status: result.status
    });
  return data;
}
export function errorText(e: unknown) {
  return e instanceof Error ? e.message : 'The request could not be completed.';
}
export function stamp(
  iso: string,
  zone?: string,
  opts: Intl.DateTimeFormatOptions = { dateStyle: 'medium' }
) {
  return new Intl.DateTimeFormat('en-US', { ...opts, ...(zone ? { timeZone: zone } : {}) }).format(
    new Date(iso)
  );
}
