import type { Credential, Wire } from './partner-rails.ts';
import { ProviderError } from './partner-rails.ts';

import type { MarketingPartner } from './partner-marketing-catalog.ts';
export type { MarketingPartner } from './partner-marketing-catalog.ts';
export type MarketingAction = 'contact' | 'customer_mail' | 'neighbor_mail' | 'review';
export interface Person {
  clientId: string;
  contactId: string;
  name: string;
  email: string | null;
  phone: string | null;
  address: { line: string; city: string; region: string; postal: string; country: string } | null;
}
export interface MarketingDispatch {
  key: string;
  action: MarketingAction;
  sourceId: string;
  template: string;
  count: number;
  person: Person;
}
export interface DispatchResult {
  reference: string;
  state: 'accepted' | 'enrolled' | 'simulated';
  personId?: string;
}
export interface MarketingPort {
  dispatch(input: MarketingDispatch, priorPersonId?: string): Promise<DispatchResult>;
}
const base = 'https://api.nicejob.com';
const required = (name: string) => process.env[name] || invalid('Missing ' + name + '.');
function invalid(message: string): never {
  throw new ProviderError('invalid', message);
}
const obj = (v: unknown): Wire => (typeof v === 'object' && !!v && !Array.isArray(v) ? (v as Wire) : {});
function value(v: unknown, label: string) {
  if (typeof v !== 'string' || !v.trim()) return invalid('Missing ' + label + '.');
  return v.trim();
}
export async function providerJson(url: URL | string, options: RequestInit): Promise<Wire> {
  let r: Response;
  try {
    r = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(10000) });
  } catch {
    throw new ProviderError('transient', 'Provider did not confirm the request.');
  }
  if (!r.ok) {
    await r.body?.cancel();
    throw new ProviderError(
      [401, 403].includes(r.status)
        ? 'authorization'
        : r.status >= 500 || r.status === 429
          ? 'transient'
          : 'invalid',
      'Provider response ' + r.status + '.',
    );
  }
  const reader = r.body?.getReader();
  if (!reader) return invalid('Provider returned an empty response.');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 512_000) {
        await reader.cancel();
        return invalid('Provider returned an oversized response.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  let body: Wire;
  try {
    body = obj(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch {
    return invalid('Provider returned invalid JSON.');
  }
  if (body.error) throw new ProviderError('invalid', 'Provider rejected the request.');
  return obj(body.data ?? body);
}
export function marketingConsent(provider: MarketingPartner, uri: string, state: string) {
  if (provider === 'sendjim') return null;
  const url = new URL('/oauth/authorize', base);
  url.search = new URLSearchParams({
    client_id: required('FSM_NICEJOB_CLIENT_ID'),
    redirect_uri: uri,
    response_type: 'code',
    state,
    scope: provider === 'nicejob' ? 'company people enrollments' : 'company',
  }).toString();
  return url.href;
}
const token = (body: Wire) =>
  providerJson(base + '/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ...body,
      client_id: required('FSM_NICEJOB_CLIENT_ID'),
      client_secret: required('FSM_NICEJOB_CLIENT_SECRET'),
    }),
  });
const auth = (jwt: string) => ({ authorization: 'Bearer ' + jwt, 'content-type': 'application/json' });
export async function niceRefresh(refresh: string) {
  const raw = await token({ grant_type: 'refresh_token', refresh_token: refresh });
  return {
    access: value(raw.access_token, 'NiceJob access token'),
    refresh: typeof raw.refresh_token === 'string' ? raw.refresh_token : refresh,
    expiresAt: Date.now() + Math.min(86400, Number(raw.expires_in) || 86400) * 1000,
  };
}
export function zapierHook(raw: unknown) {
  let u: URL;
  try {
    u = new URL(value(raw, 'Zapier catch-hook URL'));
  } catch {
    return invalid('Enter the HTTPS catch hook for the configured Zap.');
  }
  if (
    u.protocol !== 'https:' ||
    u.host !== 'hooks.zapier.com' ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    !/^\/hooks\/catch\/[0-9]+\/[a-zA-Z0-9_-]+\/?$/.test(u.pathname)
  )
    return invalid('Use a connected Zap with an HTTPS hooks.zapier.com catch hook.');
  return u;
}
export async function exchangeMarketing(
  k: MarketingPartner,
  i: { code?: string; account?: string; secret?: string },
  uri: string,
): Promise<Credential> {
  if (k === 'sendjim') {
    const url = zapierHook(i.secret);
    return {
      access: url.href,
      base: 'https://hooks.zapier.com',
      account: value(i.account, 'SendJim account label'),
      expiresAt: 0,
    };
  }
  const first = await token({
    grant_type: 'authorization_code',
    code: value(i.code, 'NiceJob authorization code'),
    redirect_uri: uri,
  });
  const pair = await niceRefresh(value(first.refresh_token, 'NiceJob refresh token'));
  const company = await providerJson(base + '/v2/company', { headers: auth(pair.access) });
  return { ...pair, base, account: value(company.id, 'authorized NiceJob company') };
}
export class ProductionMarketing implements MarketingPort {
  credential: Credential;
  provider: 'sendjim' | 'nicejob';
  constructor(provider: 'sendjim' | 'nicejob', credential: Credential) {
    this.provider = provider;
    this.credential = credential;
  }
  async dispatch(i: MarketingDispatch, priorPersonId?: string): Promise<DispatchResult> {
    const p = i.person;
    if (this.provider === 'sendjim') {
      if (i.action === 'review' || !p.address || p.address.country !== 'US')
        return invalid('SendJim requires a deliverable US address.');
      const accepted = await providerJson(zapierHook(this.credential.access), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          event: i.action,
          event_id: i.key,
          source_id: i.sourceId,
          template: i.template,
          neighbor_count: i.action === 'neighbor_mail' ? i.count : 0,
          customer_id: p.clientId,
          contact_id: p.contactId,
          name: p.name,
          email: p.email,
          phone: p.phone,
          address: p.address,
        }),
      });
      if (accepted.status !== 'success') return invalid('Zapier did not accept the SendJim event.');
      return { reference: String(accepted.id ?? accepted.request_id ?? i.key), state: 'accepted' };
    }
    if (i.action !== 'review' || (!p.email && !p.phone))
      return invalid('A NiceJob review requires an email or phone contact.');
    const send = (path: string, data: Wire) =>
      providerJson(base + '/v2/' + path, {
        method: 'POST',
        headers: auth(this.credential.access),
        body: JSON.stringify(data),
      });
    const [first, ...last] = p.name.trim().split(/\s+/);
    const person = await send(priorPersonId ? 'people/' + encodeURIComponent(priorPersonId) : 'people', {
      external_source_id: p.contactId,
      first_name: first,
      last_name: last.join(' '),
      ...(p.email ? { email: p.email } : {}),
      ...(p.phone ? { phone: p.phone } : {}),
    });
    const personId = value(person.id, 'NiceJob person ID');
    const enrolled = await send('campaign_enrollments', {
      person_id: personId,
      ...(i.template ? { campaign_id: i.template } : {}),
    });
    return { reference: value(enrolled.id, 'campaign enrollment ID'), state: 'enrolled', personId };
  }
}
export interface SimulatedDeliveryStore {
  save(key: string, payload: MarketingDispatch): Promise<void>;
}
export class SimulatedMarketing implements MarketingPort {
  store: SimulatedDeliveryStore;
  constructor(store: SimulatedDeliveryStore) {
    this.store = store;
  }
  async dispatch(i: MarketingDispatch): Promise<DispatchResult> {
    await this.store.save(i.key, i);
    return {
      reference: 'sandbox-' + i.key,
      state: 'simulated',
      ...(i.action === 'review' ? { personId: 'person-' + i.person.contactId } : {}),
    };
  }
}
