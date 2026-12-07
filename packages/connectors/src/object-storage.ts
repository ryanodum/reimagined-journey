import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';

export type StorageDriver = 'postgres' | 'simulator' | 's3';
export interface ObjectUpload {
  bytes: AsyncIterable<Buffer>;
  size: number;
  sha256: string;
}
type Range = { start: number; end: number };
export interface ObjectStoragePort {
  put(key: string, upload: ObjectUpload): Promise<void>;
  get(key: string, range?: Range): Promise<Buffer>;
  delete(key: string): Promise<void>;
}

export function storageDriver(): StorageDriver {
  const mode = process.env.FSM_STORAGE_MODE ?? 'postgres';
  if (mode === 's3' || mode === 'simulator' || mode === 'postgres') return mode;
  throw new Error('Invalid FSM_STORAGE_MODE');
}
export function globalStorageLimit() {
  const value = process.env.FSM_MAX_TOTAL_STORAGE_BYTES;
  if (value !== undefined && (!/^\d{1,19}$/.test(value) || BigInt(value) > 9223372036854775807n))
    throw new Error('Invalid FSM_MAX_TOTAL_STORAGE_BYTES');
  return value;
}
const hash = (data: string) => createHash('sha256').update(data).digest('hex');
const mac = (key: string | Buffer, value: string) => createHmac('sha256', key).update(value).digest();
function segments(key: string) {
  const parts = key.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || /[\\\x00-\x1f]/.test(p)))
    throw new Error('Invalid object key');
  return parts;
}
async function* verified(upload: ObjectUpload) {
  let size = 0;
  const digest = createHash('sha256');
  for await (const part of upload.bytes) {
    size += part.length;
    if (size > upload.size) throw new Error('Object exceeds declared size');
    digest.update(part);
    yield part;
  }
  if (size !== upload.size || digest.digest('hex') !== upload.sha256)
    throw new Error('Object digest mismatch');
}

export function objectStorage(
  driver: Exclude<StorageDriver, 'postgres'>,
  env = process.env
): ObjectStoragePort {
  if (driver === 'simulator') {
    const root = env.FSM_STORAGE_DIRECTORY ?? join(tmpdir(), 'fsm-object-storage');
    // Hash the logical key so platform-specific path rules cannot change its identity.
    const path = (key: string) => join(root, hash(segments(key).join('/')));
    return {
      async put(key, upload) {
        const target = path(key),
          temporary = target + '.' + randomUUID();
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        try {
          const file = await open(temporary, 'wx', 0o600);
          try {
            await file.writeFile(verified(upload));
          } finally {
            await file.close();
          }
          await rename(temporary, target);
        } finally {
          await rm(temporary, { force: true });
        }
      },
      async get(key, range) {
        const file = await open(path(key), 'r');
        try {
          if (!range) return await file.readFile();
          const parts: Buffer[] = [];
          for await (const part of file.createReadStream({ ...range, autoClose: false })) parts.push(part);
          return Buffer.concat(parts);
        } finally {
          await file.close();
        }
      },
      async delete(key) {
        await rm(path(key), { force: true });
      }
    };
  }
  const {
    FSM_STORAGE_ENDPOINT: endpoint,
    FSM_STORAGE_BUCKET: bucket,
    FSM_STORAGE_REGION: region,
    FSM_STORAGE_ACCESS_KEY_ID: access,
    FSM_STORAGE_SECRET_ACCESS_KEY: secret
  } = env;
  if (!endpoint || !bucket || !region || !access || !secret)
    throw new Error('Incomplete S3 storage configuration');
  const origin = new URL(endpoint);
  if (
    (origin.protocol !== 'https:' &&
      !(origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname))) ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    segments(bucket).length !== 1
  )
    throw new Error('Invalid S3 endpoint or bucket');
  async function request(method: string, key: string, upload?: ObjectUpload, range?: Range) {
    const encode = (s: string) =>
      encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    const url = new URL(origin);
    url.pathname = url.pathname.replace(/\/$/, '') + '/' + [bucket!, ...segments(key)].map(encode).join('/');
    const stamp = new Date().toISOString().replace(/[-:]|\.\d{3}/g, ''),
      day = stamp.slice(0, 8);
    const digest = upload?.sha256 ?? hash('');
    const headers: Record<string, string> = {
      host: url.host,
      'x-amz-date': stamp,
      'x-amz-content-sha256': digest
    };
    if (range) headers.range = 'bytes=' + range.start + '-' + range.end;
    const names = Object.keys(headers).sort(),
      signed = names.join(';');
    const canonical = [
      method,
      url.pathname,
      '',
      names.map((k) => k + ':' + headers[k] + '\n').join(''),
      signed,
      digest
    ].join('\n');
    const scope = day + '/' + region + '/s3/aws4_request';
    const signingKey = mac(mac(mac(mac('AWS4' + secret, day), region!), 's3'), 'aws4_request');
    const signature = mac(
      signingKey,
      ['AWS4-HMAC-SHA256', stamp, scope, hash(canonical)].join('\n')
    ).toString('hex');
    headers.authorization =
      'AWS4-HMAC-SHA256 Credential=' +
      access +
      '/' +
      scope +
      ', SignedHeaders=' +
      signed +
      ', Signature=' +
      signature;
    if (upload) headers['content-length'] = String(upload.size);
    const options: RequestInit & { duplex?: 'half' } = {
      method,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(120000)
    };
    if (upload) {
      options.body = Readable.toWeb(Readable.from(verified(upload))) as ReadableStream<Uint8Array>;
      options.duplex = 'half';
    }
    const response = await fetch(url, options);
    if (
      (!response.ok && !(method === 'DELETE' && response.status === 404)) ||
      (range && response.status !== 206)
    ) {
      await response.body?.cancel();
      throw new Error('S3 ' + method + ' failed (' + response.status + ')');
    }
    return response;
  }
  return {
    async put(key, upload) {
      await (await request('PUT', key, upload)).body?.cancel();
    },
    async get(key, range) {
      return Buffer.from(await (await request('GET', key, undefined, range)).arrayBuffer());
    },
    async delete(key) {
      await (await request('DELETE', key)).body?.cancel();
    }
  };
}
