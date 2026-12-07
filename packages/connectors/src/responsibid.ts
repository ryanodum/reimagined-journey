import { createHash } from 'node:crypto';
import { fail, row, str, ProviderError, type Credential } from './partner-rails.ts';
import type { PartnerSimulator } from './partner-simulator.ts';
export interface BidPerson {
  first: string;
  last: string;
  email: string;
  phone: string;
}
export interface Handoff {
  bid: string;
  contactId: string;
  propertyId: string;
  person: BidPerson;
  address: { street: string; city: string; region: string; postal: string; country: string };
  title: string;
  status: string;
  lines: { description: string; quantity: string; unitPriceMinor: string }[];
  booking: { day: string; localTime: string; durationMinutes: number } | null;
}
const clean = (v: unknown, limit: number) => str(v).slice(0, limit);
const identifier = (v: unknown) =>
  /^[-\w]{1,100}$/.test(String(v ?? '')) ? String(v) : fail('Missing provider record identifier.');
const countries: Record<string, string> = {
  US: 'US',
  USA: 'US',
  'UNITED STATES': 'US',
  CA: 'CA',
  CAN: 'CA',
  CANADA: 'CA',
  GB: 'GB',
  GBR: 'GB',
  UK: 'GB',
  'UNITED KINGDOM': 'GB',
  AU: 'AU',
  AUS: 'AU',
  AUSTRALIA: 'AU',
};
function cents(value: string) {
  const s = value.replaceAll(',', '');
  if (!/^\d{1,13}(\.\d{1,2})?$/.test(s)) return fail('The bid contains an unsupported package price.');
  const [n, f = ''] = s.split('.');
  return (BigInt(n) * 100n + BigInt(f.padEnd(2, '0'))).toString();
}
export function readBid(value: unknown): Handoff {
  const root = row(value),
    b = row(root.CompanyBid),
    c = row(root.Contact),
    p = row(root.Property);
  const status = clean(b.status, 80);
  if (!status || ['declined', 'cancelled', 'deleted'].includes(status.toLowerCase()))
    return fail('The proposal is unavailable for transfer.');
  const services = root.SelectedServices;
  if (typeof services !== 'string' || services.length > 150 * 602) return fail('Invalid selected service lines.');
  const rows = services.split('\n');
  if (rows.some(line => line.length > 600)) return fail('A selected service line exceeds 600 characters.');
  const raw = rows.map((l) => l.trim())
    .filter(Boolean);
  if (!raw.length || raw.length > 150) return fail('The partner did not send selected service lines.');
  const lines = raw.map((l) => {
    const marker = Math.max(l.lastIndexOf('$'), l.lastIndexOf('£'));
    const description = l.slice(0, marker).trimEnd();
    if (marker <= 0 || !/\s/.test(l[marker - 1]) || !description || description.length > 500)
      return fail('Read a selected service name and package price from each line.');
    return {description,quantity:'1',unitPriceMinor:cents(l.slice(marker + 1).trim())};
  });
  const total = lines.reduce((s, l) => s + BigInt(l.unitPriceMinor), 0n);
  if (total !== BigInt(cents(String(root.SelectedServicesTotalAmount))))
    return fail('Selected services do not reconcile to the quoted total.');
  const person = {
    first: clean(c.first_name, 80),
    last: clean(c.last_name, 80),
    email: clean(c.email, 240).toLowerCase(),
    phone: clean(c.phone1, 45),
  };
  const country = countries[str(c.country).toUpperCase()];
  if (!country || !(person.first || person.last) || str(p.contact_id) !== String(c.id))
    return fail('A contact, supported country and associated service property are required.');
  let booking: Handoff['booking'] = null;
  if (b.booking_date) {
    const day = str(b.booking_date),
      time = str(b.booking_arrival_start_time),
      hours = Number(b.job_duration_hours ?? 0),
      mins = Number(b.job_duration_minutes ?? 0),
      duration = hours * 60 + mins;
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
      !/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(time) ||
      !Number.isInteger(duration) ||
      duration < 1 ||
      duration > 1440
    )
      return fail('Review the scheduled visit and duration in CrewCal.');
    booking = { day, localTime: time.slice(0, 5), durationMinutes: duration };
  }
  return {
    bid: identifier(b.bidId),
    contactId: identifier(c.id),
    propertyId: identifier(p.id),
    person,
    address: {
      street: clean(p.street1, 200),
      city: clean(p.city, 120),
      region: clean(p.state, 90),
      postal: clean(p.zip, 30),
      country,
    },
    title: clean(b.bid_name, 180) || 'ResponsiBid ' + String(b.bidId),
    status,
    lines,
    booking,
  };
}
export function contactHash(p: BidPerson) {
  return createHash('sha256')
    .update(JSON.stringify([p.first, p.last, p.email, p.phone.replace(/[^0-9+]/g, '')]))
    .digest();
}
export interface BidContactPort {
  update(ref: string, person: BidPerson, key: string): Promise<void>;
}
export class BidSandbox implements BidContactPort {
  private store: PartnerSimulator;
  constructor(store: PartnerSimulator) {
    this.store = store;
  }
  async update(ref: string, person: BidPerson, key: string) {
    await this.store.write('contact/' + ref, { person, key });
  }
}
interface ContactContract {
  method: 'PUT' | 'PATCH';
  path: string;
  fields: { first: string; last: string; email: string; phone: string };
}
/** Deploy the approved contact update operation and its field names from the linked vendor API reference. */
function vendorContract(): ContactContract {
  let value;
  try {
    value = JSON.parse(process.env.FSM_RESPONSIBID_CONTACT_UPDATE ?? '');
  } catch {
    return fail('Configure the approved ResponsiBid contact update operation.');
  }
  const q = row(value),
    path = str(q.path),
    f = row(q.fields),
    names = ['first', 'last', 'email', 'phone'];
  if (
    !['PUT', 'PATCH'].includes(String(q.method)) ||
    !/^\/api\/v1\/(?:[a-zA-Z0-9_-]+\/)+\{id\}$/.test(path) ||
    names.some((n) => !/^[A-Za-z][A-Za-z0-9_]{0,64}$/.test(str(f[n]))) ||
    new Set(names.map((n) => f[n])).size !== 4
  )
    return fail('Invalid ResponsiBid account contact schema.');
  return q as unknown as ContactContract;
}
export class BidContactLive implements BidContactPort {
  private c: Credential;
  private transport: typeof fetch;
  constructor(c: Credential, transport: typeof fetch = fetch) {
    this.c = c;
    this.transport = transport;
  }
  async update(ref: string, p: BidPerson, key: string) {
    const q = vendorContract(),
      url =
        'https://api-connect.bids.responsibid.com' +
        q.path.replace('{id}', encodeURIComponent(identifier(ref)));
    const options: RequestInit = {
      method: q.method,
      headers: {
        Authorization: 'Bearer ' + this.c.access,
        'Content-Type': 'application/json',
        'Idempotency-Key': key,
      },
      body: JSON.stringify(
        Object.fromEntries((Object.keys(q.fields) as (keyof BidPerson)[]).map((k) => [q.fields[k], p[k]])),
      ),
      redirect: 'error',
      signal: AbortSignal.timeout(14000),
    };
    let response: Response;
    try {
      response = await this.transport(url, options);
    } catch {
      throw new ProviderError('transient', 'ResponsiBid did not respond.');
    }
    await response.body?.cancel();
    if (response.ok) return;
    const status = response.status;
    const category = [401, 403].includes(status)
      ? 'authorization'
      : [409, 412].includes(status)
        ? 'conflict'
        : status === 408 || status === 429 || status >= 500
          ? 'transient'
          : 'invalid';
    throw new ProviderError(category, 'ResponsiBid did not accept the contact update (' + status + ').');
  }
}
