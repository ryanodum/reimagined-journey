import { createHash, createHmac } from 'node:crypto';
import { fail, row, str, scalar, equal, ProviderError, type Credential, type Wire } from './partner-rails.ts';
import { readFile } from 'node:fs/promises';
export interface CameraAddress {
  street_address_1: string;
  city: string;
  state: string;
  postal_code: string;
  country: string;
}
export interface CameraImage {
  id: string;
  project: string;
  revision: string;
  capturedAt: string;
  description: string;
  lat: number | null;
  lon: number | null;
  original: string;
  annotated?: string;
}
export interface CameraPort {
  project(address: CameraAddress, name: string): Promise<string>;
  photos(project: string, page: number): Promise<CameraImage[]>;
  bytes(uri: string): Promise<{ bytes: Buffer; mimeType: string }>;
}
const trim = (s: unknown) => str(s).trim().toLowerCase();
const addressKeys = ['street_address_1', 'city', 'state', 'postal_code', 'country'] as const;
export function sameAddress(a: Wire, b: CameraAddress) {
  return addressKeys.every((k) => trim(a[k]) === trim(b[k]));
}
export const cameraSignature = (token: string, body: Buffer, sig: string) =>
  !!sig && equal(sig, createHmac('sha1', token).update(body).digest('base64'));
function decodePhoto(v: unknown): CameraImage {
  const p = row(v),
    id = scalar(p.id),
    project = scalar(p.project_id),
    uris = Array.isArray(p.uris) ? p.uris.map(row) : [],
    variant = (name: string) => {
      const u = uris.find((a) => a.type === name);
      return str(u?.url ?? u?.uri);
    };
  const original = variant('original'),
    annotated = variant('original_annotation'),
    s = Number(p.captured_at),
    coordinates = row(p.coordinates);
  if (!id || !project || !original || !Number.isFinite(s) || s <= 0 || s > 253402300799)
    return fail('The photo lacks a valid identity, timestamp, or original.');
  const lat = coordinates.lat ?? coordinates.latitude,
    lon = coordinates.lon ?? coordinates.longitude,
    l = Number(lat),
    g = Number(lon);
  if (
    (lat == null) !== (lon == null) ||
    (lat != null && (!Number.isFinite(l) || !Number.isFinite(g) || Math.abs(l) > 90 || Math.abs(g) > 180))
  )
    return fail('Invalid photo coordinates.');
  const revision = createHash('sha256')
    .update(
      JSON.stringify([scalar(p.hash), p.updated_at ?? p.created_at, s, p.description, lat, lon, !!annotated]),
    )
    .digest('hex');
  return {
    id,
    project,
    revision,
    capturedAt: new Date(s * 1000).toISOString(),
    description: str(p.description)
      .replace(/<[^>]+>/g, ' ')
      .slice(0, 1000),
    lat: lat == null ? null : l,
    lon: lon == null ? null : g,
    original,
    annotated: annotated || undefined,
  };
}
const fileLimit = 50_000_000;
async function bounded(r: Response, limit: number) {
  const size = Number(r.headers.get('content-length') || 0);
  if (size > limit) {
    await r.body?.cancel();
    return fail('Provider response exceeds the permitted size.');
  }
  const reader = r.body?.getReader();
  if (!reader) return fail('Provider sent no body.');
  const parts: Buffer[] = [];
  let total = 0;
  for (;;) {
    const v = await reader.read();
    if (v.done) break;
    total += v.value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return fail('Provider response exceeds the permitted size.');
    }
    parts.push(Buffer.from(v.value));
  }
  return Buffer.concat(parts, total);
}
async function response(url: string, init: RequestInit) {
  let r: Response;
  try {
    r = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(24000) });
  } catch {
    throw new ProviderError('transient', 'CompanyCam did not respond.');
  }
  if (!r.ok) {
    await r.body?.cancel();
    throw new ProviderError(
      r.status === 401 || r.status === 403
        ? 'authorization'
        : r.status === 429 || r.status >= 500
          ? 'transient'
          : 'invalid',
      'CompanyCam response ' + r.status + '.',
    );
  }
  return r;
}
export class CompanyCamera implements CameraPort {
  readonly auth: Credential;
  constructor(auth: Credential) {
    this.auth = auth;
  }
  private async call(path: string, method = 'GET', body?: unknown) {
    const r = await response('https://api.companycam.com/v2' + path, {
      method,
      headers: {
        Authorization: 'Bearer ' + this.auth.access,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return JSON.parse((await bounded(r, 4_000_000)).toString()) as unknown;
  }
  async project(addr: CameraAddress, name: string) {
    for (let page = 1; ; page++) {
      const found = await this.call(
        '/projects?status=active&per_page=50&page=' +
          page +
          '&query=' +
          encodeURIComponent(addr.street_address_1),
      );
      if (!Array.isArray(found)) return fail('CompanyCam project list was invalid.');
      const exact = found.map(row).find((p) => sameAddress(row(p.address), addr));
      if (exact) return scalar(exact.id) || fail('The project lacks a reference.');
      if (found.length < 50) break;
    }
    const made = row(await this.call('/projects', 'POST', { name, address: addr }));
    return scalar(made.id) || fail('CompanyCam did not confirm project creation.');
  }
  async photos(project: string, page: number) {
    const v = await this.call(
      '/projects/' + encodeURIComponent(project) + '/photos?per_page=10&page=' + page,
    );
    if (!Array.isArray(v)) return fail('CompanyCam photo list was invalid.');
    return v.map(decodePhoto).filter((p) => p.project === project);
  }
  async bytes(uri: string) {
    const u = new URL(uri);
    const approved = (process.env.FSM_COMPANYCAM_MEDIA_HOSTS ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (
      u.protocol !== 'https:' ||
      u.username ||
      u.password ||
      u.port ||
      !(
        u.hostname.endsWith('.companycam.com') ||
        u.hostname === 'companycam.imgix.net' ||
        approved.includes(u.hostname)
      )
    )
      return fail('The photo CDN has not been approved on this deployment.');
    const r = await response(u.href, {}),
      mimeType = (r.headers.get('content-type') || '').split(';')[0];
    if (!['image/jpeg', 'image/png', 'image/heic', 'image/heif'].includes(mimeType!)) {
      await r.body?.cancel();
      return fail('Unsupported original photo format.');
    }
    return { mimeType: mimeType!, bytes: await bounded(r, fileLimit) };
  }
}
export class LocalCamera implements CameraPort {
  readonly read: (key: string) => Promise<Wire | null>;
  readonly write: (key: string, v: Wire) => Promise<void>;
  constructor(read: LocalCamera['read'], write: LocalCamera['write']) {
    this.read = read;
    this.write = write;
  }
  async project(address: CameraAddress, name: string) {
    const id = createHash('sha256')
      .update(JSON.stringify(addressKeys.map((k) => trim(address[k]))))
      .digest('hex')
      .slice(0, 20);
    if (!(await this.read('project/' + id))) await this.write('project/' + id, { id, name, address });
    return id;
  }
  async add(
    project: string,
    v: { id: string; capturedAt: string; description: string; lat: number; lon: number; annotation: boolean },
  ) {
    if (!(await this.read('project/' + project))) return fail('Choose a linked simulator project.');
    const prior = await this.read('photos/' + project),
      photos = Array.isArray(prior?.photos) ? prior.photos.map(row) : [];
    const snap = {
      id: v.id,
      project_id: project,
      hash: v.id,
      created_at: Math.floor(new Date(v.capturedAt).getTime() / 1000),
      captured_at: Math.floor(new Date(v.capturedAt).getTime() / 1000),
      description: v.description,
      coordinates: { lat: v.lat, lon: v.lon },
      uris: [
        { type: 'original', url: 'simulator://camera/' + v.id },
        ...(v.annotation
          ? [{ type: 'original_annotation', url: 'simulator://camera/' + v.id + '/annotation' }]
          : []),
      ],
    };
    decodePhoto(snap);
    await this.write('photos/' + project, { photos: [snap, ...photos.filter((p) => p.id !== v.id)] });
    return snap;
  }
  async photos(project: string, page: number) {
    const p = await this.read('photos/' + project);
    return (Array.isArray(p?.photos) ? p.photos : []).slice((page - 1) * 10, page * 10).map(decodePhoto);
  }
  async bytes(uri: string) {
    const annotated = uri.endsWith('/annotation');
    const bytes = await readFile(
      new URL(
        annotated ? '../fixtures/project-inspection-annotated.jpg' : '../fixtures/project-inspection.jpg',
        import.meta.url,
      ),
    );
    return { bytes, mimeType: 'image/jpeg' };
  }
}
