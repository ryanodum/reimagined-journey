import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { fail, str, row, ProviderError, type Credential, type Wire } from './partner-rails.ts';
export type MeasureAddress = {
  addressLine: string;
  city: string;
  region: string;
  postalCode: string;
  country: string;
  latitude: number | null;
  longitude: number | null;
};
export type Measurements = {
  lawn: number;
  building: number;
  driveway: number;
  walkway: number;
  reference: string;
  asOf: string;
};
export interface MeasurementPort {
  measure(address: MeasureAddress, key: string): Promise<Measurements>;
}
export type Merchant = {
  id: string;
  name: string;
  line: string;
  city: string;
  state: string;
  postalCode: string;
  country: string;
  latitude: number;
  longitude: number;
  bookingUrl: string;
  phone?: string;
};
export interface AdsBookingPort {
  publish(merchants: Merchant[], generation: number): Promise<{ files: string[]; count: number }>;
}
type MeasurementContract = {
  base: string;
  path: string;
  method: 'GET' | 'POST';
  header: string;
  prefix?: string;
  inputs: Record<string, string>;
  outputs: Record<string, string>;
};
// Deep Lawn distributes account-specific API documentation through its Integrations tab.
// Deployment operators pin its documented operation, authentication header, result paths and units.
async function licensedContract(): Promise<MeasurementContract> {
  const file = process.env.FSM_DEEP_LAWN_CONTRACT;
  if (!file)
    return fail('Install the licensed Deep Lawn measurement contract before authorizing this account.');
  let contract: MeasurementContract;
  try {
    contract = JSON.parse(await readFile(file, 'utf8')) as MeasurementContract;
  } catch {
    return fail('Invalid licensed measurement contract.');
  }
  const origin = new URL(contract.base);
  if (
    origin.protocol !== 'https:' ||
    !(origin.hostname === 'deeplawn.com' || origin.hostname.endsWith('.deeplawn.com')) ||
    origin.username ||
    origin.password ||
    origin.port ||
    origin.pathname !== '/'
  )
    return fail('The licensed endpoint must be on the Deep Lawn service.');
  if (
    !/^\/[a-zA-Z0-9/_-]+$/.test(contract.path) ||
    !['POST', 'GET'].includes(contract.method) ||
    !['authorization', 'x-api-key', 'api-key'].includes(String(contract.header).toLowerCase())
  )
    return fail('Unsupported licensed operation or authentication type.');
  const valid = ['addressLine', 'city', 'region', 'postalCode', 'country', 'latitude', 'longitude'];
  if (
    !contract.inputs?.addressLine ||
    Object.keys(contract.inputs).some((x) => !valid.includes(x)) ||
    Object.values(contract.inputs).some((k) => !/^\w{1,80}$/.test(k))
  )
    return fail('Configure the documented address fields.');
  for (const k of ['lawn', 'building', 'driveway', 'walkway', 'reference'])
    if (!/^\/[\w/~-]{1,250}$/.test(contract.outputs?.[k] ?? ''))
      return fail('Supply trusted square-foot field pointers and a vendor measurement ID.');
  return contract;
}
export async function validateDeepLawnConfig() {
  await licensedContract();
}
export class DeepLawnLive implements MeasurementPort {
  private credential: Credential;
  constructor(c: Credential) {
    this.credential = c;
  }
  async measure(address: MeasureAddress, key: string) {
    const op = await licensedContract(),
      url = new URL(op.path, op.base),
      data: Record<string, unknown> = {};
    for (const [source, target] of Object.entries(op.inputs))
      data[target] = address[source as keyof MeasureAddress];
    const headers: Record<string, string> = {
      [op.header]: (op.prefix ?? '') + this.credential.access,
      accept: 'application/json',
    };
    if (op.method === 'GET') {
      for (const [k, v] of Object.entries(data)) if (v != null) url.searchParams.set(k, String(v));
    } else headers['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await fetch(url, {
        headers,
        method: op.method,
        redirect: 'error',
        signal: AbortSignal.timeout(22000),
        body: op.method === 'POST' ? JSON.stringify(data) : undefined,
      });
    } catch {
      throw new ProviderError('transient', 'Deep Lawn did not respond.');
    }
    if (!res.ok)
      throw new ProviderError(
        res.status === 429 || res.status >= 500
          ? 'transient'
          : res.status === 401 || res.status === 403
            ? 'authorization'
            : 'invalid',
        'Deep Lawn response ' + res.status + '.',
      );
    const bytes: Uint8Array[] = [];
    let count = 0;
    for await (const data of res.body as unknown as AsyncIterable<Uint8Array>) {
      count += data.length;
      if (count > 2_000_000) return fail('Measurement response exceeds the provider limit.');
      bytes.push(data);
    }
    const values = JSON.parse(Buffer.concat(bytes).toString());
    const at = (k: string) =>
      op.outputs[k]
        .slice(1)
        .split('/')
        .reduce((o, v) => row(o)[v.replaceAll('~1', '/').replaceAll('~0', '~')], values);
    const sqft = (k: string) => {
      const v = at(k);
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 500_000_000)
        return fail('Invalid square-foot estimate for ' + k + '.');
      return v;
    };
    return {
      lawn: sqft('lawn'),
      building: sqft('building'),
      driveway: sqft('driveway'),
      walkway: sqft('walkway'),
      reference: str(at('reference')) || fail('Provider did not return a reference.'),
      asOf: new Date().toISOString(),
    };
  }
}
export class DeepLawnSimulator implements MeasurementPort {
  async measure(a: MeasureAddress, key: string) {
    const hash = createHash('sha256').update(JSON.stringify(a)).digest(),
      v = hash.readUInt32BE();
    return {
      lawn: 3000 + (v % 9000),
      building: 800 + (v % 1600),
      driveway: 150 + (v % 600),
      walkway: 45 + (v % 120),
      reference: 'sim-' + hash.toString('hex').slice(0, 22),
      asOf: new Date().toISOString(),
    };
  }
}
export function feedFiles(merchants: Merchant[], generation: number): Record<string, string> {
  if (!Number.isSafeInteger(generation) || generation <= 0) return fail('Invalid feed generation time.');
  const files: Record<string, string> = {};
  const entries = merchants.map((m) => ({
    entity_id: m.id,
    name: m.name,
    telephone: m.phone || undefined,
    location: {
      latitude: m.latitude,
      longitude: m.longitude,
      address: {
        country: m.country,
        locality: m.city,
        region: m.state,
        postal_code: m.postalCode,
        street_address: m.line,
      },
    },
  }));
  const actions = merchants.map((m) => ({
    entity_id: m.id,
    link_id: m.id + '-booking',
    url: m.bookingUrl,
    actions: [{ appointment_info: {} }],
  }));
  for (const [name, rows] of [
    ['reservewithgoogle.entity', entries],
    ['reservewithgoogle.action.v2', actions],
  ] as const) {
    const data = name + '-' + generation + '.json',
      desc = name + '-' + generation + '.filesetdesc.json';
    files[data] = JSON.stringify({ data: rows });
    files[desc] = JSON.stringify({ generation_timestamp: generation, name, data_file: [data] });
  }
  return files;
}
const run = promisify(execFile);
export async function googleEnrollment(merchant: string) {
  const file = process.env.FSM_GOOGLE_LSA_ENROLLMENTS;
  if (!file) return fail('Configure the Google-approved merchant enrollment file.');
  let entries: unknown;
  try {
    entries = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fail('Invalid Google enrollment registry.');
  }
  if (!Array.isArray(entries) || !entries.includes(merchant))
    return fail('Google has not approved this merchant for Local Services Ads booking.');
  for (const k of [
    'FSM_GOOGLE_LSA_SFTP_USER',
    'FSM_GOOGLE_LSA_PRIVATE_KEY_FILE',
    'FSM_GOOGLE_LSA_KNOWN_HOSTS_FILE',
  ])
    if (!process.env[k]) return fail('Configure the Actions Center SFTP enrollment.');
}
export class GoogleActionsCenter implements AdsBookingPort {
  async publish(merchants: Merchant[], generation: number) {
    const files = feedFiles(merchants, generation),
      user = process.env.FSM_GOOGLE_LSA_SFTP_USER;
    if (!user || !/^[-a-zA-Z0-9_.]+$/.test(user))
      return fail('Configure the Google generic feed dropbox username.');
    const dir = await mkdtemp(join(tmpdir(), 'fieldwork-feeds-'));
    try {
      for (const [k, v] of Object.entries(files)) await writeFile(join(dir, k), v, { mode: 0o600 });
      const names = Object.keys(files);
      const batch = join(dir, 'upload');
      await writeFile(batch, names.map((f) => 'put ' + f + ' ' + f).join('\n') + '\n', { mode: 0o600 });
      await run(
        'sftp',
        [
          '-b',
          batch,
          '-P',
          '19321',
          '-i',
          process.env.FSM_GOOGLE_LSA_PRIVATE_KEY_FILE ?? '',
          '-o',
          'IdentitiesOnly=yes',
          '-o',
          'BatchMode=yes',
          '-o',
          'StrictHostKeyChecking=yes',
          '-o',
          'UserKnownHostsFile=' + process.env.FSM_GOOGLE_LSA_KNOWN_HOSTS_FILE,
          user + '@partnerupload.google.com',
        ],
        { cwd: dir, timeout: 55000, maxBuffer: 20000 },
      );
      return { files: names, count: merchants.length };
    } catch {
      throw new ProviderError('transient', 'Google feed delivery failed. Check enrollment and retry.');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
export class AdsFeedsSimulator implements AdsBookingPort {
  private save: (name: string, data: Wire) => Promise<void>;
  constructor(save: (name: string, data: Wire) => Promise<void>) {
    this.save = save;
  }
  async publish(merchants: Merchant[], generation: number) {
    const files = feedFiles(merchants, generation);
    for (const [name, data] of Object.entries(files)) await this.save(name, JSON.parse(data));
    return { files: Object.keys(files), count: merchants.length };
  }
}
