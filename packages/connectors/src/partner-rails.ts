import {measurementPartners} from './property-bid-catalog.ts';
import {customerPartners} from './customer-partner-catalog.ts';
import {marketingPartners} from './partner-marketing-catalog.ts';
import {marketingConsent,exchangeMarketing,niceRefresh} from './partner-marketing-rails.ts';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

export const partners = {
  companycam:{name:'CompanyCam',feature:'AP-118',scopes:['project:sync','photos:sync'],countries:[],connect:false},
  ...measurementPartners,
  zapier:{name:'Zapier',feature:'AP-112',scopes:['zaps:execute','events:read'],countries:[],connect:true},
  mailchimp:{name:'Mailchimp',feature:'AP-123',scopes:['audience:write'],countries:[],connect:true},quo:{name:'Quo',feature:'AP-116',scopes:['lead:ingest','phone:dial'],countries:[],connect:false},
  ...marketingPartners,...customerPartners,
  home_depot:{name:'The Home Depot',feature:'AP-134',scopes:['materials:read','quote:write'],countries:['US'],connect:false},
  ply:{name:'Ply',feature:'GAP-002',scopes:['materials:read','quote:write','stock:reserve','stock:receive'],countries:[],connect:false},
  docusign: {
    name: 'DocuSign',
    feature: 'AP-113',
    scopes: ['client:read', 'agreement:write'],
    countries: [],
    connect: true,
  },
  gusto: { name: 'Gusto', feature: 'AP-114', scopes: ['payroll:export'], countries: ['US'], connect: true },
  fleetsharp:{name:'FleetSharp',feature:'AP-120',scopes:['fleet:read'],countries:['US','CA'],connect:true},
  force:{name:'Force Fleet Tracking',feature:'AP-122',scopes:['fleet:read','arrival:share'],countries:['US'],connect:true},
  azuga: {
    name: 'Azuga Fleet',
    feature: 'AP-121',
    scopes: ['fleet:read'],
    countries: ['US', 'CA'],
    connect: true,
  },
  deep_lawn: {
    name: 'Deep Lawn',
    feature: 'AP-149',
    scopes: ['property:measure'],
    countries: ['US', 'CA'],
    connect: false,
  },
  google_local_services: {
    name: 'Google Local Services Ads',
    feature: 'AP-150',
    scopes: ['booking:publish'],
    countries: [],
    connect: false,
  },
  yelp: {
    name: 'Yelp Leads',
    feature: 'AP-127',
    scopes: ['lead:ingest'],
    countries: ['US', 'CA'],
    connect: false,
  },
  callrail: {
    name: 'CallRail',
    feature: 'AP-115',
    scopes: ['lead:ingest'],
    countries: ['US', 'CA', 'GB', 'AU'],
    connect: true,
  },
  angi: { name: 'Angi', feature: 'AP-126', scopes: ['lead:ingest'], countries: ['US'], connect: false },
  thumbtack: {
    name: 'Thumbtack',
    feature: 'AP-125',
    scopes: ['lead:ingest'],
    countries: ['US'],
    connect: false,
  },
} as const;
export type Partner = keyof typeof partners;
export type Mode = 'production' | 'simulator';
export type Wire = Record<string, unknown>;
export type Credential = {
  access: string;
  refresh?: string;
  secret?: string;
  userName?: string;
  businessPro?: boolean;
  billingCurrency?: 'USD'|'CAD';
  expiresAt: number;
  account: string;
  base: string;
};
export type EnvelopeInput = {
  key: string;
  message?: string;
  templateId: string;
  role: string;
  name: string;
  email: string;
  fields: Record<string, string>;
};
export type EnvelopeState = 'draft' | 'sent' | 'signed' | 'void' | 'declined';
export interface AgreementPort {
  draft(i: EnvelopeInput): Promise<string>;
  send(id: string): Promise<void>;
  inspect(id: string): Promise<EnvelopeState>;
  signedDocument(id: string): Promise<Buffer>;
}
export interface FleetPosition {
  vehicleId: string;
  name: string;
  observedAt: string;
  latitude: number;
  longitude: number;
  motion: string;
}
export interface FleetPort {
  latest(): Promise<FleetPosition[]>;
}
export interface PayrollEmployee {
  employeeId: string;
  jobId: string;
  hours: { regular: number; overtime: number; double: number };
  reimbursements: { id: string; amount: string }[];
  tips: string;
  commissions?: string;
}
export interface PayrollInput {
  payrollId: string;
  start: string;
  end: string;
  employees: PayrollEmployee[];
}
export interface PayrollPort {
  syncApproved(i: PayrollInput): Promise<string>;
}
export interface PartnerLead {
  id: string;
  name: string;
  email?: string;
  phone?: string;
  description: string;
  city?: string;
  postalCode?: string;
  category?: string;
  attribution?: { source?: string; medium?: string; campaign?: string; keyword?: string };
  recording?: string;
  addressLine?: string;
  region?: string;
}
export interface LeadPort {
  decode(body: Wire): PartnerLead | null;
}
export function row(x: unknown): Wire {
  return x && typeof x === 'object' && !Array.isArray(x) ? (x as Wire) : {};
}
export function list(x: unknown): Wire[] {
  return Array.isArray(x) ? x.map(row) : [];
}
export function str(x: unknown): string {
  return typeof x === 'string' ? x.trim() : '';
}
export function scalar(x: unknown): string {
  return typeof x === 'number' && Number.isFinite(x) ? String(x) : str(x);
}
export class ProviderError extends Error {
  readonly category: 'authorization' | 'invalid' | 'transient' | 'conflict';
  constructor(category: ProviderError['category'], message: string) {
    super(message);
    this.category = category;
  }
}
export function fail(message: string): never {
  throw new ProviderError('invalid', message);
}
const inDemo = () => process.env.FSM_PARTNER_VENDOR_SANDBOX === '1';
const env = (n: string) =>
  process.env['FSM_' + n] || fail('Configure provider installation credentials on the server.');
export const docAuth = () => (inDemo() ? 'https://account-d.docusign.com' : 'https://account.docusign.com');
export const gustoHost = () => (inDemo() ? 'https://api.gusto-demo.com' : 'https://api.gusto.com');
export const gustoVersion = '2026-06-15';
const azugaLogin = 'https://auth.azuga.com/azuga-as/oauth2/login/oauthtoken.json?loginType=1',
  azugaClient = '5decccae0a214939a77411a77eeff8fc';
export const redirectUri = (key: Partner) => {
  const u = new URL(env('WEB_ORIGIN'));
  if (u.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))
    return fail('Configure HTTPS for the staff OAuth redirect.');
  return u.origin + '/integrations/' + key;
};
export function consentUrl(key: Partner, state: string, verifier?: string) {
  const uri = redirectUri(key);
  if(key==='eagleview')return new URL((inDemo()?'https://sandbox.apicenter.eagleview.com':'https://apicenter.eagleview.com')+'/oauth2/v1/authorize?'+new URLSearchParams({response_type:'code',client_id:env('EAGLEVIEW_CLIENT_ID'),redirect_uri:uri,scope:'openid Order Download_Report offline_access',state})).href;
  if(key==='responsibid')return null;
  if(key==="sendjim"||key==="nicejob"||key==="nicejob_sites")return marketingConsent(key,uri,state);
  if(key==='mailchimp')return new URL('https://login.mailchimp.com/oauth2/authorize?'+new URLSearchParams({response_type:'code',client_id:env('MAILCHIMP_CLIENT_ID'),redirect_uri:uri,state})).href;
  if (key === 'yelp') {
    const url = new URL('https://biz.yelp.com/oauth2/authorize');
    url.search = new URLSearchParams({
      client_id: env('YELP_CLIENT_ID'),
      response_type: 'code',
      scope: 'leads r2r_get_businesses',
      state,
      redirect_uri: uri,
      code_challenge: hash(verifier ?? fail('Missing Yelp PKCE binding.')).toString('base64url'),
      code_challenge_method: 'S256',
    }).toString();
    return url.href;
  }
  if (key !== 'gusto' && key !== 'docusign') return null;
  const url = new URL(
    key === 'gusto' ? '/oauth/authorize' : '/oauth/auth',
    key === 'gusto' ? gustoHost() : docAuth(),
  );
  const p = {
    client_id: env(key.toUpperCase() + '_CLIENT_ID'),
    response_type: 'code',
    state,
    redirect_uri: uri,
    scope: key === 'docusign' ? 'signature' : 'payrolls:read payrolls:write',
  };
  url.search = new URLSearchParams(p).toString();
  return url.href;
}
async function request(url: string, options: RequestInit = {}, binary = false): Promise<Wire | Buffer> {
  let r: Response;
  try {
    r = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(22000) });
  } catch {
    throw new ProviderError('transient', 'The provider did not respond.');
  }
  if (!r.ok) {
    await r.body?.cancel();
    throw new ProviderError(
      [401, 403].includes(r.status)
        ? 'authorization'
        : r.status === 409
          ? 'conflict'
          : r.status === 429 || r.status >= 500
            ? 'transient'
            : 'invalid',
      'Provider response ' + r.status + '.',
    );
  }
  const max = binary ? 25_000_000 : 4_000_000;
  let length = 0;
  const chunks: Uint8Array[] = [];
  if (r.body)
    for await (const part of r.body as unknown as AsyncIterable<Uint8Array>) {
      length += part.length;
      if (length > max) return fail('Provider response exceeds the configured size limit.');
      chunks.push(part);
    }
  const b = Buffer.concat(chunks);
  if (binary) return b;
  if (!b.length) return {};
  try {
    return row(JSON.parse(b.toString()));
  } catch {
    return fail('Invalid provider response.');
  }
}
const json = (url: string, options?: RequestInit) => request(url, options) as Promise<Wire>;
const bearer = (access: string) => ({
  Authorization: 'Bearer ' + access,
  Accept: 'application/json',
  'Content-Type': 'application/json',
});
const gustoHeaders = (access: string) => ({ ...bearer(access), 'X-Gusto-API-Version': gustoVersion });
const token = (raw: Wire) => {
  const access = str(raw.access_token ?? raw.accessToken),
    refresh = str(raw.refresh_token ?? raw.refreshToken);
  if (!access) return fail('Provider authorization returned no access token.');
  return { access, refresh, expiresAt: Date.now() + Math.max(30, Number(raw.expires_in) || 1800) * 1000 };
};
export async function exchange(
  key: Partner,
  input: {
    code?: string;
    account?: string;
    secret?: string;
    userName?: string;
    password?: string;
    verifier?: string;
  },
): Promise<Credential> {
  if(key==='hatch'||key==='broadly'||key==='loyalas')return (await import('./customer-partner-rails.ts')).customerCredential(key,input);
  if(key==='eagleview'){const currency=str(input.account);if(currency!=='USD'&&currency!=='CAD')return fail('Confirm the currency of the connected EagleView billing account.');
    return {...await (await import('./roof-orders.ts')).eagleToken(input.code??fail('An EagleView authorization code is required.'),redirectUri(key)),billingCurrency:currency};}
  if(key==='responsibid'){const account=str(input.account);if(!account||account.length>160||!input.secret||input.secret.length<12)return fail('Enter the linked company account label and administrator-issued API token.');return{access:input.secret,base:'https://api-connect.bids.responsibid.com',expiresAt:0,account};}
  if(key==="sendjim"||key==="nicejob"||key==="nicejob_sites")return exchangeMarketing(key,input,redirectUri(key));
  if(key==='companycam'){if(!input.account||!input.secret||input.secret.length<20||!input.password)return fail('Supply the CompanyCam organization ID, access token and webhook signing token.');await json('https://api.companycam.com/v2/projects?per_page=1',{headers:{Authorization:'Bearer '+input.password}});return {access:input.password,secret:input.secret,account:input.account,expiresAt:0,base:'https://api.companycam.com/v2'};}
  if(key==='zapier')return {access:'',account:input.account||'Zapier',expiresAt:0,base:''};
  if(key==='mailchimp')return (await import('./mailchimp-audience.ts')).mailToken(input.code??fail('Mailchimp code is required.'),redirectUri(key));
  if(key==='quo'){if(!input.account||!input.secret||input.secret.length<20||!input.password)return fail('Provide the Quo phone number ID, API key and webhook signing secret.');return {access:input.password,secret:input.secret,account:input.account,expiresAt:0,base:'https://api.openphone.com/v1'};}
  if (key === 'yelp') {
    const api = await import('./yelp-leads.ts');
    const t = await api.yelpToken(
      input.code ?? fail('Enter the Yelp OAuth code.'),
      input.verifier ?? fail('Missing Yelp PKCE binding.'),
      redirectUri(key),
    );
    const account = input.account ?? fail('Select the claimed Yelp business.');
    await api.approveYelpBusiness(t.access, account);
    return { ...t, account, base: 'https://api.yelp.com' };
  }
  if(key==='home_depot'||key==='ply'){(await import('./material-supply.ts')).supplierContract(key);if(!input.secret||!input.account)return fail('Supply the approved vendor account and credential.');return {access:input.secret,account:input.account,base:'',expiresAt:0};}
  if(key==='fleetsharp'||key==='force'){await (await import('./licensed-fleet.ts')).fleetContract(key);if(!input.secret||!input.account)return fail('Enter the fleet account and its vendor-issued API credential.');return {access:input.secret,account:input.account,base:'',expiresAt:0};}
  if (key === 'deep_lawn') {
    await (await import('./property-advertising.ts')).validateDeepLawnConfig();
    if (!input.secret || !input.account) return fail('Provide the licensed Deep Lawn account and API key.');
    return { access: input.secret, account: input.account, base: '', expiresAt: 0 };
  }
  if (key === 'google_local_services') {
    const account = input.account || fail('Provide the approved Google merchant identifier.');
    await (await import('./property-advertising.ts')).googleEnrollment(account);
    return { access: '', account, base: '', expiresAt: 0 };
  }
  if (key === 'thumbtack' || key === 'angi' || key === 'callrail') {
    if (!input.secret || input.secret.length < 32 || !input.account)
      return fail('Enter the provider business ID and webhook verification secret.');
    return { account: input.account, secret: input.secret, access: '', base: '', expiresAt: 0 };
  }
  if (key === 'azuga') {
    const data = await json(azugaLogin, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userName: input.userName, password: input.password, clientId: azugaClient }),
    });
    const t = token(data.access_token ? data : row(data.data ?? data.result));
    return {
      ...t,
      userName: input.userName,
      account: input.userName || fail('Azuga account required.'),
      base: 'https://services.azuga.com/azuga-ws-oauth/v3',
    };
  }
  const t = await callOAuth(key, 'authorization_code', input.code ?? fail('Authorization code is required.'));
  if (key === 'gusto') {
    const details = await json(gustoHost() + '/v1/token_info', { headers: gustoHeaders(t.access) }),
      resource = row(details.resource);
    if (
      resource.type !== 'Company' ||
      !str(resource.uuid) ||
      !str(details.scope).split(' ').includes('payrolls:write')
    )
      return fail('Authorize a company with payroll write access.');
    return { ...t, account: str(resource.uuid), base: gustoHost() };
  }
  const who = await json(docAuth() + '/oauth/userinfo', { headers: bearer(t.access) }),
    acct =
      list(who.accounts).find((a) =>
        input.account ? a.account_id === input.account : a.is_default === true,
      ) ?? (!input.account ? list(who.accounts)[0] : undefined);
  if (!acct) return fail('The signed-in user cannot access the selected DocuSign account.');
  const u = new URL(str(acct.base_uri));
  if (u.protocol !== 'https:' || !u.hostname.endsWith('.docusign.net') || u.username || u.password || u.port)
    return fail('Unsupported DocuSign resource server.');
  if (!input.secret || input.secret.length < 24) return fail('Enter the DocuSign Connect HMAC key.');
  const details = await json(
    u.origin + '/restapi/v2.1/accounts/' + encodeURIComponent(str(acct.account_id)),
    { headers: bearer(t.access) },
  );
  const businessPro = /business pro|enterprise/i.test(str(details.planName));
  return { ...t, account: str(acct.account_id), base: u.origin, secret: input.secret, businessPro };
}
async function callOAuth(
  key: 'docusign' | 'gusto',
  grant: 'authorization_code' | 'refresh_token',
  value: string,
) {
  const client = env(key.toUpperCase() + '_CLIENT_ID'),
    secret = env(key.toUpperCase() + '_CLIENT_SECRET');
  const params = new URLSearchParams({
    grant_type: grant,
    [grant === 'refresh_token' ? 'refresh_token' : 'code']: value,
    redirect_uri: redirectUri(key),
  });
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (key === 'docusign')
    headers.Authorization = 'Basic ' + Buffer.from(client + ':' + secret).toString('base64');
  else {
    params.set('client_id', client);
    params.set('client_secret', secret);
  }
  return token(
    await json((key === 'docusign' ? docAuth() : gustoHost()) + '/oauth/token', {
      method: 'POST',
      headers,
      body: params,
    }),
  );
}
export async function refresh(key: Partner, c: Credential) {
  if (!c.expiresAt || c.expiresAt > Date.now() + 60_000) return c;
  if (c.refresh&&(key==='nicejob'||key==='nicejob_sites'))return {...c,...await niceRefresh(c.refresh)};
  if(c.refresh&&key==='eagleview')return (await import('./roof-orders.ts')).eagleToken(c.refresh,redirectUri(key),c);
  if (!c.refresh) throw new ProviderError('authorization', 'Reconnect the provider account.');
  if (key === 'yelp') {
    const token = await (await import('./yelp-leads.ts')).yelpToken(c.refresh);
    return { ...c, ...token };
  }
  if (key === 'azuga') {
    const url = new URL('https://auth.azuga.com/azuga-as/oauth2/oauthtoken/refresh');
    url.search = new URLSearchParams({
      userName: c.userName ?? c.account,
      clientId: azugaClient,
      refresh_token: c.refresh,
      access_token: c.access,
    }).toString();
    const raw = await json(url.href);
    return { ...c, ...token(raw.access_token ? raw : row(raw.data ?? raw.result)) };
  }
  if (key === 'gusto' || key === 'docusign') {
    const next = await callOAuth(key, 'refresh_token', c.refresh);
    return { ...c, ...next, refresh: next.refresh || c.refresh };
  }
  return c;
}
function vaultKey() {
  const b = Buffer.from(env('PARTNER_VAULT_KEY'), 'base64');
  if (b.length !== 32) return fail('Install a 32-byte provider vault key.');
  return b;
}
export function seal(t: string, c: string, v: Credential) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', vaultKey(), iv);
  cipher.setAAD(Buffer.from(t + '/' + c));
  return Buffer.concat([iv, cipher.update(JSON.stringify(v)), cipher.final(), cipher.getAuthTag()]);
}
export function unseal(t: string, c: string, b: Buffer): Credential {
  const cipher = createDecipheriv('aes-256-gcm', vaultKey(), b.subarray(0, 12));
  cipher.setAAD(Buffer.from(t + '/' + c));
  cipher.setAuthTag(b.subarray(-16));
  return JSON.parse(
    Buffer.concat([cipher.update(b.subarray(12, -16)), cipher.final()]).toString(),
  ) as Credential;
}
export const hash = (v: string | Buffer) => createHash('sha256').update(v).digest();
export function hmac(key: string | Buffer, raw: Buffer | string) {
  return createHmac('sha256', key).update(raw).digest('base64');
}
export function equal(a: string, b: string) {
  const x = hash(a),
    y = hash(b);
  return !!a && !!b && timingSafeEqual(x, y);
}
export class DocuSign implements AgreementPort {
  private cred: Credential;
  constructor(c: Credential) {
    this.cred = c;
  }
  private url(path: string) {
    return (
      this.cred.base + '/restapi/v2.1/accounts/' + encodeURIComponent(this.cred.account) + '/envelopes' + path
    );
  }
  async draft(i: EnvelopeInput) {
    // transaction_ids is the documented transaction-ID lookup on the envelopes list. A transport retry checks before creation.
    const found = await json(this.url('?transaction_ids=' + encodeURIComponent(i.key)), {
      headers: bearer(this.cred.access),
    });
    const prior = list(found.envelopes)[0];
    if (prior && str(prior.envelopeId)) return str(prior.envelopeId);
    const result = await json(this.url(''), {
      method: 'POST',
      headers: bearer(this.cred.access),
      body: JSON.stringify({
        transactionId: i.key,
        status: 'created',
        ...(i.message?{emailBlurb:i.message}:{}),
        templateId: i.templateId,
        templateRoles: [
          {
            roleName: i.role,
            name: i.name,
            email: i.email,
            tabs: { textTabs: Object.entries(i.fields).map(([tabLabel, value]) => ({ tabLabel, value })) },
          },
        ],
      }),
    });
    return str(result.envelopeId) || fail('DocuSign returned no envelope ID.');
  }
  async send(id: string) {
    if ((await this.inspect(id)) !== 'draft') return;
    await json(this.url('/' + encodeURIComponent(id)), {
      method: 'PUT',
      headers: bearer(this.cred.access),
      body: JSON.stringify({ status: 'sent' }),
    });
  }
  async inspect(id: string) {
    return envelopeState(
      str((await json(this.url('/' + encodeURIComponent(id)), { headers: bearer(this.cred.access) })).status),
    );
  }
  async signedDocument(id: string) {
    return request(
      this.url('/' + encodeURIComponent(id) + '/documents/combined'),
      { headers: { Authorization: 'Bearer ' + this.cred.access, Accept: 'application/pdf' } },
      true,
    ) as Promise<Buffer>;
  }
}
export function envelopeState(status: string): EnvelopeState {
  const map: Record<string, EnvelopeState> = {
    created: 'draft',
    sent: 'sent',
    delivered: 'sent',
    completed: 'signed',
    declined: 'declined',
    voided: 'void',
  };
  return map[status.toLowerCase()] ?? fail('Unknown agreement status.');
}
export class Azuga implements FleetPort {
  private cred: Credential;
  constructor(c: Credential) {
    this.cred = c;
  }
  async latest() {
    const o = await json(this.cred.base + '/vehicles/latestlocation', {
      method: 'POST',
      headers: bearer(this.cred.access),
      body: '{}',
    });
    if (!Array.isArray(o.data)) return fail('Invalid Azuga vehicle page.');
    return list(o.data).map((a) => {
      const ms = Number(a.dateAndTime);
      if (!Number.isSafeInteger(ms) || ms <= 0) return fail('Missing vehicle observation time.');
      const latitude = Number(a.lat),
        longitude = Number(a.lng);
      if (
        !Number.isFinite(latitude) ||
        !Number.isFinite(longitude) ||
        Math.abs(latitude) > 90 ||
        Math.abs(longitude) > 180
      )
        return fail('Invalid reported position.');
      return {
        vehicleId: str(a.trackeeId) || fail('Missing vehicle identifier.'),
        name: str(a.trackeeName),
        observedAt: new Date(ms).toISOString(),
        latitude,
        longitude,
        motion: Number(a.speed) > 0 ? 'moving' : Number(a.idling) > 0 ? 'idling' : 'stopped',
      };
    });
  }
}
export class Thumbtack implements LeadPort {
  decode(o: Wire): PartnerLead | null {
    const topic = str(o.eventType ?? o.type ?? o.event);
    if (topic !== 'NegotiationCreatedV4') return null;
    const e = row(o.data),
      customer = row(e.customer),
      req = row(e.request),
      location = row(req.location),
      category = str(row(req.category).name ?? req.categoryName ?? e.categoryName);
    const id = scalar(e.negotiationID),
      name = [str(customer.firstName), str(customer.lastName)].filter(Boolean).join(' ');
    if (!id || !name) return fail('A lead must include its negotiation and customer identity.');
    return {
      id,
      name,
      email: str(customer.email) || undefined,
      phone: str(customer.phoneNumber ?? customer.phone) || undefined,
      description:
        str(req.description ?? req.details ?? e.customerMessage) || category || 'Thumbtack service request',
      city: str(location.city) || undefined,
      postalCode: str(location.zipCode) || undefined,
      category,
    };
  }
}
export class Gusto implements PayrollPort {
  private cred: Credential;
  constructor(c: Credential) {
    this.cred = c;
  }
  async syncApproved(i: PayrollInput) {
    const url =
        this.cred.base +
        '/v1/companies/' +
        encodeURIComponent(this.cred.account) +
        '/payrolls/' +
        encodeURIComponent(i.payrollId),
      headers = gustoHeaders(this.cred.access);
    if (i.employees.length > 100)
      return fail('Export a group of up to 100 mapped employees per payroll update.');
    const prepared = await json(url + '/prepare', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ employee_uuids: i.employees.map((x) => x.employeeId) }),
    });
    const range = row(prepared.pay_period);
    if (range.start_date !== i.start || range.end_date !== i.end || prepared.processed === true)
      return fail('Select an unprocessed payroll with matching dates.');
    const comps = i.employees.map((e) => {
      const current = list(prepared.employee_compensations).find((c) => c.employee_uuid === e.employeeId);
      if (!current || !str(current.version))
        return fail('Mapped employee is unavailable on the prepared payroll.');
      const sums: Record<string, number> = {
        'Regular Hours': e.hours.regular,
        Overtime: e.hours.overtime,
        'Double Overtime': e.hours.double,
      };
      const hourly = list(current.hourly_compensations).map((a) => ({ ...a }));
      for (const [type, seconds] of Object.entries(sums)) {
        let target = hourly.find((x) => x.name === type && x.job_uuid === e.jobId);
        if (!target && seconds > 0) {
          target = { name: type, job_uuid: e.jobId };
          hourly.push(target);
        }
        if (target) target.hours = (seconds / 3600).toFixed(3);
      }
      const fixed = list(current.fixed_compensations).map((a) => ({ ...a }));
      const tip = fixed.find((x) => x.name === 'Paycheck Tips');
      const commission=fixed.find(v=>v.name==='Commission');
      if(e.commissions && e.commissions!=='0.00'){
        if(commission) commission.amount=e.commissions??'0.00';
        else fixed.push({name:'Commission',amount:e.commissions});
      }
      if (tip || e.tips !== '0.00') {
        if (tip) tip.amount = e.tips;
        else fixed.push({ name: 'Paycheck Tips', amount: e.tips });
      }
      const reimburse = list(current.reimbursements).filter(
        (x) => !e.reimbursements.some((r) => x.description === 'Fieldwork ' + r.id),
      );
      reimburse.push(
        ...e.reimbursements.map((r) => ({ description: 'Fieldwork ' + r.id, amount: r.amount })),
      );
      return {
        employee_uuid: e.employeeId,
        version: current.version,
        hourly_compensations: hourly,
        fixed_compensations: fixed,
        reimbursements: reimburse,
      };
    });
    await json(url, { method: 'PUT', headers, body: JSON.stringify({ employee_compensations: comps }) });
    return i.payrollId;
  }
}

export { json as jsonRequest, bearer as bearerHeaders, token as tokenResponse };
