import { ProviderError, type Credential, type Wire } from './partner-rails.ts';
import { zapierHook, providerJson, type Person } from './partner-marketing-rails.ts';
import type { CustomerPartner } from './customer-partner-catalog.ts';
export type CustomerPayload = {
  eventId: string;
  topic: 'contact.sync' | 'visit.completed';
  occurredAt: string;
  client: Person;
};
export interface CustomerPort {
  send(input: CustomerPayload): Promise<{ reference: string; state: 'accepted' | 'simulated' }>;
}
export function customerCredential(k: CustomerPartner, i: { account?: string; secret?: string }): Credential {
  const account = i.account?.trim();
  if (!account || account.length > 120) throw new ProviderError('invalid', 'Enter the licensed account label.');
  if (k === 'loyalas') return { access: 'inbound-only', account, base: '', expiresAt: 0 };
  return { access: zapierHook(i.secret).href, base: 'https://hooks.zapier.com', account, expiresAt: 0 };
}
export class LiveCustomerPort implements CustomerPort {
  private credential: Credential;
  private provider: 'hatch' | 'broadly';
  constructor(k: 'hatch' | 'broadly', c: Credential) {
    this.provider = k;
    this.credential = c;
  }
  async send(i: CustomerPayload) {
    if ((this.provider === 'hatch') !== (i.topic === 'contact.sync'))
      throw new ProviderError('invalid', 'Incorrect partner action.');
    const [first, ...rest] = i.client.name.trim().split(/\s+/);
    const record = {
      event_id: i.eventId,
      action: this.provider === 'hatch' ? 'create_contact' : 'create_customer_transaction',
      external_id: i.client.contactId,
      client_id: i.client.clientId,
      account: this.credential.account,
      occurred_at: i.occurredAt,
      first_name: first,
      last_name: rest.join(' '),
      email: i.client.email,
      phone: i.client.phone,
      address: i.client.address,
    };
    const r = await providerJson(zapierHook(this.credential.access), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(record),
    });
    if (r.status !== 'success') throw new ProviderError('invalid', 'The partner Zap declined the event.');
    return { state: 'accepted' as const, reference: String(r.id ?? r.request_id ?? i.eventId) };
  }
}
export class LocalCustomerPort implements CustomerPort {
  private save: (i: CustomerPayload) => Promise<void>;
  constructor(save: (i: CustomerPayload) => Promise<void>) {
    this.save = save;
  }
  async send(i: CustomerPayload) {
    await this.save(i);
    return { state: 'simulated' as const, reference: 'sandbox-' + i.eventId };
  }
}
export type HatchMessage = {
  eventId: string;
  contactId?: string;
  email?: string;
  channel: 'sms' | 'email';
  direction: 'inbound' | 'outbound';
  occurredAt: string;
  body: string;
};
export type LoyalReferral = {
  referralId: string;
  referrerEmail: string;
  name: string;
  email: string;
  phone?: string;
  description: string;
  credit?: string;
};
function txt(v: unknown, n: number, label: string) {
  if (typeof v !== 'string' || !v.trim() || v.length > n)
    throw new ProviderError('invalid', 'Enter a valid ' + label + '.');
  return v.trim();
}
function address(v: unknown) {
  const s = txt(v, 254, 'email').toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) throw new ProviderError('invalid', 'Enter a valid email.');
  return s;
}
export function normalizeHatch(i: Wire): HatchMessage {
  if (!['sms', 'email'].includes(String(i.channel)) || !['inbound', 'outbound'].includes(String(i.direction)))
    throw new ProviderError('invalid', 'Select email or SMS and a delivery direction.');
  const ts = new Date(txt(i.occurredAt, 45, 'timestamp'));
  if (!Number.isFinite(ts.valueOf())) throw new ProviderError('invalid', 'Invalid communication time.');
  if (!i.contactId && !i.email)
    throw new ProviderError('invalid', 'Provide the synchronized external contact ID or email.');
  return {
    eventId: txt(i.eventId, 160, 'Hatch message ID'),
    channel: i.channel as HatchMessage['channel'],
    direction: i.direction as HatchMessage['direction'],
    occurredAt: ts.toISOString(),
    body: txt(i.body, 9000, 'message body'),
    contactId: i.contactId ? txt(i.contactId, 40, 'contact ID') : undefined,
    email: i.email ? address(i.email) : undefined,
  };
}
function referralPhone(v: unknown): string | undefined {
  if (!v) return undefined;
  const digits = txt(v, 40, 'phone number').replace(/[^0-9]/g, '');
  if (digits.length < 10 || digits.length > 15)
    throw new ProviderError('invalid', 'Enter a valid referred contact phone number.');
  return (digits.length === 10 ? '+1' : '+') + digits;
}
export function normalizeReferral(i: Wire): LoyalReferral {
  const email = address(i.email),
    referrerEmail = address(i.referrerEmail);
  if (email === referrerEmail)
    throw new ProviderError('invalid', 'The referring and referred contacts must differ.');
  return {
    referralId: txt(i.referralId, 160, 'LoyalAs referral ID'),
    referrerEmail,
    name: txt(i.name, 200, 'customer name'),
    email,
    phone: referralPhone(i.phone),
    description: txt(i.description, 4000, 'work description'),
    credit: i.credit ? txt(i.credit, 120, 'stated credit') : undefined,
  };
}
