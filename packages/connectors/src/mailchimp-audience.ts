import { createHash } from 'node:crypto';
import { fail, ProviderError, row, str, type Credential, type Wire } from './partner-rails.ts';
export interface AudienceMember {
  email: string;
  name: string;
  tags: string[];
  priorTags: string[];
  consent: boolean;
  known: boolean;
}
export interface AudiencePort {
  lists(): Promise<{ id: string; name: string }[]>;
  apply(listId: string, member: AudienceMember): Promise<void>;
}
export function emailId(email: string) {
  return createHash('md5').update(email.trim().toLowerCase()).digest('hex');
}
const login = 'https://login.mailchimp.com';
export function mailConsent(state: string, redirect: string) {
  const u = new URL('/oauth2/authorize', login);
  u.search = new URLSearchParams({
    response_type: 'code',
    client_id: process.env.FSM_MAILCHIMP_CLIENT_ID ?? fail('Configure Mailchimp OAuth client ID.'),
    redirect_uri: redirect,
    state,
  }).toString();
  return u.href;
}
async function json(url: string, init: RequestInit, optional404 = false): Promise<Wire> {
  let r: Response;
  try {
    r = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(18000) });
  } catch {
    throw new ProviderError('transient', 'Mailchimp did not respond.');
  }
  if (optional404 && r.status === 404) {
    await r.body?.cancel();
    return {};
  }
  if (!r.ok) {
    await r.body?.cancel();
    throw new ProviderError(
      r.status === 401 || r.status === 403
        ? 'authorization'
        : r.status === 429 || r.status >= 500
          ? 'transient'
          : 'invalid',
      'Mailchimp response ' + r.status + '.',
    );
  }
  if (r.status === 204) return {};
  return row(await r.json());
}
export async function mailToken(code: string, redirect: string): Promise<Credential> {
  const t = await json(login + '/oauth2/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: process.env.FSM_MAILCHIMP_CLIENT_ID ?? fail('Configure Mailchimp client ID.'),
        client_secret: process.env.FSM_MAILCHIMP_CLIENT_SECRET ?? fail('Configure Mailchimp client secret.'),
        redirect_uri: redirect,
        code,
      }),
    }),
    access = str(t.access_token) || fail('Mailchimp token missing.');
  const m = await json(login + '/oauth2/metadata', { headers: { Authorization: 'OAuth ' + access } }),
    dc = str(m.dc);
  if (!/^[a-z]{2}[0-9]{1,3}$/.test(dc)) return fail('Invalid Mailchimp data center.');
  return {
    access,
    account: String(m.account_id ?? '') || fail('No Mailchimp account selected.'),
    expiresAt: 0,
    base: 'https://' + dc + '.api.mailchimp.com/3.0',
  };
}
export class MailchimpAudience implements AudiencePort {
  readonly c: Credential;
  constructor(c: Credential) {
    this.c = c;
  }
  private request(path: string, method = 'GET', body?: unknown, optional404 = false) {
    return json(
      this.c.base + path,
      {
        method,
        headers: { Authorization: 'Bearer ' + this.c.access, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      optional404,
    );
  }
  async lists() {
    const rows: { id: string; name: string }[] = [];
    for (let offset = 0; ; offset += 100) {
      const result = await this.request(
        '/lists?count=100&offset=' + offset + '&fields=lists.id,lists.name,total_items',
      );
      const page = Array.isArray(result.lists) ? result.lists.map(row) : [];
      for (const l of page) if (str(l.id)) rows.push({ id: str(l.id), name: str(l.name) });
      if (page.length < 100 || offset + page.length >= Number(result.total_items)) return rows;
    }
  }
  async apply(listId: string, m: AudienceMember) {
    const path = '/lists/' + encodeURIComponent(listId) + '/members/' + emailId(m.email);
    if (!m.consent) {
      if (m.known) await this.request(path, 'PATCH', { status: 'unsubscribed' }, true);
      return;
    }
    // Mailchimp owns unsubscribe history. status_if_new applies only on creation, so local sync cannot silently re-subscribe anyone.
    const [first, ...rest] = m.name.split(/\s+/);
    await this.request(path, 'PUT', {
      email_address: m.email,
      status_if_new: 'subscribed',
      merge_fields: { FNAME: first ?? '', LNAME: rest.join(' ') },
    });
    const next = new Set(m.tags),
      tags = [...next]
        .map((name) => ({ name, status: 'active' }))
        .concat(m.priorTags.filter((t) => !next.has(t)).map((name) => ({ name, status: 'inactive' })));
    if (tags.length) await this.request(path + '/tags', 'POST', { tags });
  }
}
export class LocalAudience implements AudiencePort {
  readonly read: (key: string) => Promise<Wire>;
  readonly write: (key: string, v: Wire) => Promise<unknown>;
  constructor(read: LocalAudience['read'], write: LocalAudience['write']) {
    this.read = read;
    this.write = write;
  }
  async lists() {
    return [
      { id: 'customers', name: 'Customers' },
      { id: 'subscribers', name: 'Subscribers' },
    ];
  }
  async apply(listId: string, m: AudienceMember) {
    if (!(await this.lists()).some((l) => l.id === listId)) return fail('Audience unavailable.');
    const k = 'audience/' + listId + '/' + emailId(m.email),
      old = await this.read(k);
    if (!m.consent && !m.known) return;
    const oldTags = Array.isArray(old.tags) ? old.tags.filter((s): s is string => typeof s === 'string') : [];
    await this.write(k, {
      email: m.email,
      name: m.name,
      status: !m.consent ? 'unsubscribed' : str(old.status) || 'subscribed',
      tags: m.consent
        ? [...new Set([...oldTags.filter((t) => !m.priorTags.includes(t)), ...m.tags])]
        : oldTags,
    });
  }
}
