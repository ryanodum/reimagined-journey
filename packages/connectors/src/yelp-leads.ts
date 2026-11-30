import { createPublicKey, verify } from 'node:crypto';
import {
  fail,
  ProviderError,
  list,
  row,
  str,
  type Wire,
  type Credential,
  type PartnerLead,
  jsonRequest,
  bearerHeaders,
  tokenResponse,
} from './partner-rails.ts';
export const yelpScope = 'leads r2r_get_businesses';
export async function yelpToken(value: string, verifier?: string, redirectUri?: string) {
  const form = new URLSearchParams({
    client_id: process.env.FSM_YELP_CLIENT_ID ?? fail('Configure the Yelp client ID.'),
    client_secret: process.env.FSM_YELP_CLIENT_SECRET ?? fail('Configure the Yelp client secret.'),
    grant_type: verifier ? 'authorization_code' : 'refresh_token',
    [verifier ? 'code' : 'refresh_token']: value,
  });
  if (verifier) {
    form.set('code_verifier', verifier);
    form.set('redirect_uri', redirectUri!);
  }
  const answer = await jsonRequest('https://api.yelp.com/oauth2/token/v4', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form,
  });
  if (verifier && !yelpScope.split(' ').every((k) => str(answer.scope).split(' ').includes(k)))
    return fail('Yelp must grant leads and claimed-business access.');
  return tokenResponse(answer);
}
export async function approveYelpBusiness(access: string, account: string) {
  const who = await jsonRequest('https://partner-api.yelp.com/token/v1/businesses', {
    headers: bearerHeaders(access),
  });
  const raw = who.businesses ?? who.business_ids;
  if (
    !Array.isArray(raw) ||
    !raw.some((b) =>
      typeof b === 'string' ? b === account : str(row(b).id ?? row(b).business_id) === account,
    )
  )
    return fail('The selected Yelp business is outside the authorization grant.');
}
export async function subscribeYelp(c: Credential, url: string) {
  if (!url.startsWith('https://')) return fail('Publish an HTTPS Yelp webhook URL.');
  const response = await jsonRequest('https://api.yelp.com/v3/webhooks', {
    method: 'POST',
    headers: bearerHeaders(c.access),
    body: JSON.stringify({
      webhook_url: url,
      webhook_type: 'leads_event',
      restricted_business_ids: [c.account],
    }),
  });
  const expiry = new Date(str(response.expiration_date));
  if (!str(response.webhook_id) || !Number.isFinite(expiry.getTime()))
    return fail('Yelp subscription response missing identifier or expiry.');
  return { id: str(response.webhook_id), expiresAt: expiry.toISOString() };
}
export async function unsubscribeYelp(c: Credential, id: string) {
  await jsonRequest('https://api.yelp.com/v3/webhooks/' + encodeURIComponent(id), {
    method: 'DELETE',
    headers: bearerHeaders(c.access),
  });
}
let cached: { expires: number; keys: Wire[] } = { expires: 0, keys: [] };
export async function verifyYelp(headers: Record<string, string | string[] | undefined>, bytes: Buffer) {
  const kid = str(headers['x-yelp-webhook-key-id']),
    delivery = str(headers['x-yelp-webhook-delivery-id']),
    signature = str(headers['x-yelp-webhook-signature']),
    client = process.env.FSM_YELP_CLIENT_ID;
  if (
    !kid ||
    !client ||
    !/^[-a-z0-9]{1,60}$/i.test(kid) ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(delivery) ||
    Buffer.from(signature, 'base64').length !== 64
  )
    return false;
  if (cached.expires < Date.now()) {
    const response = await jsonRequest('https://api.yelp.com/v3/webhooks/keys');
    cached = { expires: Date.now() + 60000, keys: list(response.keys) };
  }
  const key = cached.keys.find((v) => v.kid === kid && v.kty === 'OKP' && v.crv === 'Ed25519');
  if (!key) return false;
  try {
    return verify(
      null,
      Buffer.concat([Buffer.from(client + '.' + delivery + '.'), bytes]),
      createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: str(key.x) } }),
      Buffer.from(signature, 'base64'),
    );
  } catch {
    return false;
  }
}
export interface YelpLeadPort {
  get(id: string): Promise<PartnerLead>;
}
export function mapYelpLead(data: Wire, account: string, id: string): PartnerLead {
  if (data.id !== id || data.business_id !== account) return fail('The lead belongs to another business.');
  const project = row(data.project),
    name = str(row(data.user).display_name);
  if (!name) return fail('The lead has no consumer display name.');
  const response = list(project.survey_answers)
    .map(
      (q) =>
        str(q.question_text) +
        ' ' +
        (Array.isArray(q.answer_text) ? q.answer_text.map(str).join(', ') : str(q.answer_text)),
    )
    .filter(Boolean);
  return {
    id,
    name,
    phone: str(data.phone_number) || undefined,
    description: response.join('\n').slice(0, 7700) || str(project.job_type) || 'Yelp quote request',
    category: str(project.job_type) || undefined,
    attribution: { source: 'Yelp', medium: 'partner' },
  };
}
export class YelpLeads implements YelpLeadPort {
  private cred: Credential;
  constructor(c: Credential) {
    this.cred = c;
  }
  async get(id: string) {
    if (!/^[-_a-z0-9]{1,170}$/i.test(id)) return fail('Invalid Yelp lead ID.');
    const d = await jsonRequest('https://api.yelp.com/v3/leads/' + encodeURIComponent(id), {
      headers: bearerHeaders(this.cred.access),
    });
    return mapYelpLead(d, this.cred.account, id);
  }
}
