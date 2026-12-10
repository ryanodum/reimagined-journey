/** Serves an Expo web export and a same-origin, cookie-backed proxy for the mobile simulator. */
import { signedIngressHeaders } from '../../../packages/contracts/src/ingress.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat,readdir,readFile } from 'node:fs/promises';
import {createHash} from 'node:crypto';
import { isAbsolute, relative, resolve, extname } from 'node:path';
import { URL, fileURLToPath } from 'node:url';

import { pipeline } from 'node:stream/promises';
const root = process.env.FSM_EXPO_DIST ?? fileURLToPath(new URL('../dist/', import.meta.url));
const target = new URL(process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:4000');
const port = Number(process.env.FSM_MOBILE_PORT ?? 3180),
  host = process.env.FSM_MOBILE_HOST ?? '127.0.0.1';
const origin = new URL(process.env.FSM_MOBILE_ORIGIN ?? 'http://' + host + ':' + port);
const local = ['localhost', '127.0.0.1', '[::1]'];
if (
  !['http:', 'https:'].includes(target.protocol) ||
  (target.protocol !== 'https:' && !local.includes(target.hostname)) ||
  (origin.protocol !== 'https:' && !local.includes(origin.hostname))
)
  throw new Error('Configure HTTPS origins for remote services.');
const cookie = 'fieldwork_mobile',
  cookieFlags =
    '; HttpOnly; Path=/mobile-api; SameSite=Strict' + (origin.protocol === 'https:' ? '; Secure' : '');
const mimes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.map': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.wasm':'application/wasm',
};
function fail(res: ServerResponse, status: number, msg: string) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: { message: msg } }));
}
async function proxy(req: IncomingMessage, res: ServerResponse, path: string) {
  if (path === '/session' && req.method === 'GET') {
    const authenticated = (req.headers.cookie ?? '')
      .split('; ')
      .some((value) => value.startsWith(cookie + '=') && value.length > cookie.length + 1);
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'private, no-store' });
    const refreshable = (req.headers.cookie ?? '').split('; ').some(c => /^fw_mobile_refresh=fsr1\./.test(c));
    res.end(JSON.stringify({authenticated,refreshable}));
    return;
  }
  const media = /^\/v1\/quotes\/[\da-f-]{36}\/media\/(line|intro|gallery|attachment|[\da-f-]{36})$/i.exec(
    path
  );
  const allowed = new Map([
    ['/v1/session/login', 'POST'],
    ['/v1/session/refresh', 'POST'],
    ['/v1/security/verify-staff', 'POST'],
    ['/v1/security/confirm-login', 'POST'],
    ['/v1/credential/recover', 'POST'],
    ['/v1/credential/reset', 'POST'],
    ['/v1/session/switch-location', 'POST'],
    ['/v1/session/logout', 'POST'],
    ['/v1/me', 'GET'],
    ['/v1/field/session-expiry', 'GET'],
    ['/v1/session/invited-language', 'GET'],
    ['/api/graphql/2026-11-01', 'POST'],
  ]);
  if (/^\/v1\/quotes\/[0-9a-f-]{36}\/document-logo$/i.test(path)) allowed.set(path, 'GET');
  const fieldAsset = /^\/v1\/(?:field-records|field\/sync)\/visit\/[a-f0-9-]{36}\/assets$/i.test(path);
  const fieldRead=/^\/v1\/field-records\/visit\/[a-f0-9-]{36}\/assets\/[a-f0-9-]{36}(?:\/preview)?$/i.test(path);
  const libraryRead=/^\/v1\/media-library\/[0-9a-f-]{36}$/i.test(path);
  const fieldInvoice=/^\/v1\/field\/visits\/[a-f0-9-]{36}\/collectible-invoices$/i.test(path);
  const card =
    /^\/v1\/field\/visits\/[a-f0-9-]{36}\/card-present(?:\/[a-f0-9-]{36}\/(?:refresh|cancel))?$/i.test(path);
  const query=new URL(req.url??'/',origin).searchParams;
  if(path==='/v1/field/snapshot'||path==='/v1/field/sync'||card||fieldAsset)allowed.set(path,'POST');if(fieldInvoice||fieldRead||libraryRead)allowed.set(path,'GET');
  const messageMedia=/^\/v1\/messages\/[a-f0-9-]{36}\/media\/[a-f0-9-]{36}$/i.test(path);
  const messageUpload=/^\/v1\/messages\/[a-f0-9-]{36}\/uploads\/[a-f0-9-]{36}$/i.test(path);
  if(messageMedia)allowed.set(path,'GET');if(messageUpload)allowed.set(path,'POST');
  const forward=new URL(path,target);if(messageMedia && query.get('history')==='1')forward.searchParams.set('history','1');if(fieldAsset)forward.searchParams.set('purpose',query.get('purpose')??'note');if(fieldInvoice)forward.searchParams.set('deviceId',query.get('deviceId')??'');
  if (/^\/v1\/field\/jobs\/[a-f0-9-]{36}\/invoice-preview$/i.test(path)) {
    allowed.set(path,'GET');
    forward.searchParams.set('day',query.get('day') ?? '');
  }
  if (/^\/v1\/field\/invoices\/[a-f0-9-]{36}\/signature-review$/i.test(path)) allowed.set(path,'GET');
  if (path === '/v1/field/snapshot' && query.has('contentHash')) {
    forward.searchParams.set('contentHash', query.get('contentHash')!);
  }
  if(fieldRead && path.endsWith('/preview') && query.get('size')==='offline') forward.searchParams.set('size','offline');
  if(libraryRead){forward.searchParams.set('origin',query.get('origin')??'');forward.searchParams.set('view',query.get('view')??'original');}
  const expenseFile=/^\/v1\/expenses\/uploads\/[a-f0-9-]{36}\/files\/(?:[1-9]|1[0-9]|2[0-5])$/i.test(path);
  if(path==='/v1/expenses/access')allowed.set(path,'GET');
  if(path==='/v1/expenses/workspace'){allowed.set(path,'GET');for(const k of ['q','jobId','offset'])if(query.has(k))forward.searchParams.set(k,query.get(k)!);}
  if(expenseFile||/^\/v1\/expenses\/(?:uploads|records|drafts\/[a-f0-9-]{36}|uploads\/[a-f0-9-]{36}\/submit)$/i.test(path))allowed.set(path,'POST');
  if(/^\/v1\/expenses\/records\/[a-f0-9-]{36}$/i.test(path))allowed.set(path,'PATCH');
  if(/^\/v1\/record-photos\/(?:quote|request|receipt|expense)\/[a-f0-9-]{36}\/[a-f0-9-]{36}\/preview$/i.test(path))allowed.set(path,'GET');
  const method = media ? (media[1].length === 36 ? 'GET' : 'POST') : allowed.get(path);
  if (!method || req.method !== method) return fail(res, 404, 'Unknown route.');
  if (
    method !== 'GET' &&
    (req.headers.origin !== origin.origin || req.headers['sec-fetch-site'] === 'cross-site')
  )
    return fail(res, 403, 'A same-origin request is required.');
  if (method !== 'GET' && !expenseFile && !media && !fieldAsset && !messageUpload && !/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? ''))
    return fail(res, 415, 'Send a JSON request.');
  const headers = new Headers({ accept: media||fieldRead||libraryRead||messageMedia ? '*/*' : 'application/json' });
  const source = signedIngressHeaders(
    {
      get(name) {
        const value = req.headers[name];
        return typeof value === 'string' ? value : null;
      },
    },
    method,
    path
  );
  for (const [name, value] of Object.entries(source)) headers.set(name, value);
  for (const k of ['idempotency-key','content-type','x-file-name','x-command-id','x-field-filename','x-field-mime'])
    if (typeof req.headers[k] === 'string') headers.set(k, req.headers[k]);
  const bearer = (req.headers.cookie ?? '')
    .split('; ')
    .find((c) => c.startsWith(cookie + '='))
    ?.slice(cookie.length + 1);
  if (!['/v1/session/login','/v1/session/refresh','/v1/security/confirm-login','/v1/credential/recover','/v1/credential/reset'].includes(path) && !bearer) return fail(res, 401, 'Sign in to continue.');
  const trusted=(req.headers.cookie??'').split('; ').find(c=>c.startsWith('fw_mobile_device='))?.slice('fw_mobile_device='.length);
  if(['/v1/session/login','/v1/session/switch-location'].includes(path)&&trusted)headers.set('x-fieldwork-device-trust',trusted);
  if (bearer) headers.set('authorization', 'Bearer ' + bearer);
  const max = messageUpload ? 5_000_000 : expenseFile?500000000:fieldAsset?(query.get('purpose')==='checklist'?49999999:500000000):media ? (media[1] === 'line' || media[1] === 'attachment' ? 100 : 25) * 1000000 : 1024 * 1024;
  if (Number(req.headers['content-length'] ?? 0) > max)
    return fail(res, 413, 'Request exceeds the upload limit.');
  const deadline = AbortSignal.timeout(
    expenseFile || fieldAsset || fieldRead || libraryRead ? 300000 : media ? 120000 : path === '/v1/field/snapshot' ? 60000 : 25000,
  );
  const disconnected = new AbortController();
  const cancel = () => {
    if (!res.writableFinished) disconnected.abort();
  };
  req.once('aborted', cancel);
  res.once('close', cancel);
  let exceeded = false;
  // Undici accepts an async iterable directly. Avoid Node/Web stream adapters that
  // can emit an unhandled error when the client disconnects or the upstream times out.
  async function* body() {
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > max) {
        exceeded = true;
        throw new Error('Request exceeds the upload limit.');
      }
      yield chunk;
    }
  }
  const options: RequestInit & { duplex?: 'half' } = {
    method,
    headers,
    redirect: 'error',
    signal: AbortSignal.any([deadline, disconnected.signal]),
  };
  if (method !== 'GET') {
    if (path === '/v1/session/refresh') {
      const refreshToken = (req.headers.cookie ?? '').split('; ').find(c => c.startsWith('fw_mobile_refresh='))?.slice('fw_mobile_refresh='.length);
      options.body = JSON.stringify({refreshToken});
      headers.set('content-type','application/json');
    } else options.body = body() as unknown as BodyInit;
    options.duplex = 'half';
  }
  try {
    const upstream = await fetch(forward.href, options);
    const upstreamDate = upstream.headers.get('date');
    if (upstreamDate) res.setHeader('date', upstreamDate);
    const wait = upstream.headers.get('retry-after');
    if (wait) res.setHeader('retry-after', wait);
    res.setHeader('cache-control', 'private, no-store');
    if (['/v1/session/login', '/v1/session/switch-location'].includes(path) && upstream.status === 202) {
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify(await upstream.json()));
      return;
    }
    if (
      (path === '/v1/session/refresh' || path === '/v1/session/login' ||
        path === '/v1/security/confirm-login' ||
        path === '/v1/session/switch-location') &&
      upstream.ok
    ) {
      const data = (await upstream.json()) as {
        refreshToken?: string;
        refreshExpiresAt?: string;
        accessToken: string;
        expiresAt: string;
        serverNow?: string;
        deviceProof?: string;
        viewer?: { memberId: string; tenantId: string; roleKey: string };
      };
      res.setHeader('Set-Cookie', [
        cookie + '=' + data.accessToken + '; Expires=' + new Date(data.refreshExpiresAt ?? data.expiresAt).toUTCString() + cookieFlags,
        'fw_mobile_refresh=' + (data.refreshToken ?? '') + (data.refreshExpiresAt ? '; Expires=' + new Date(data.refreshExpiresAt).toUTCString() : '; Max-Age=0') + cookieFlags,
        ...(data.deviceProof
          ? ['fw_mobile_device=' + data.deviceProof + '; Max-Age=2592000' + cookieFlags]
          : []),
      ]);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ expiresAt: data.expiresAt, refreshExpiresAt:data.refreshExpiresAt, serverNow: data.serverNow ?? upstream.headers.get('date') ?? new Date().toISOString(), viewer: data.viewer }));
      return;
    }
    if (path === '/v1/session/logout' || (path === '/v1/session/refresh' && upstream.status === 401))
      res.setHeader('Set-Cookie', [cookie + '=; Max-Age=0' + cookieFlags,'fw_mobile_refresh=; Max-Age=0'+cookieFlags]);
    res.writeHead(upstream.status, {
      'content-type': upstream.headers.get('content-type') ?? 'application/octet-stream',
      'x-content-type-options': 'nosniff',
    });
    if (upstream.body)
      await pipeline(
        async function* () {
          const reader = upstream.body!.getReader();
          try {
            for (;;) {
              const part = await reader.read();
              if (part.done) break;
              yield part.value;
            }
          } finally {
            await reader.cancel().catch(() => {});
            reader.releaseLock();
          }
        },
        res,
        { signal: options.signal! },
      );
    else res.end();
  } catch (error) {
    if (res.destroyed || disconnected.signal.aborted) return;
    if (!res.headersSent && exceeded) return fail(res, 413, 'Request exceeds the upload limit.');
    if (!res.headersSent && deadline.aborted)
      return fail(res, 504, 'The field service took too long to respond.');
    throw error;
  } finally {
    req.off('aborted', cancel);
    res.off('close', cancel);
  }
}
createServer(async (req, res) => {
  const closeOnError = () => { if (!res.destroyed) res.destroy(); };
  req.on('error', closeOnError);
  res.on('error', closeOnError);
  try {
    res.setHeader('cross-origin-embedder-policy','require-corp');res.setHeader('cross-origin-opener-policy','same-origin');
    const path = new URL(req.url ?? '/', origin).pathname;
    if(req.method==='GET'&&path==='/field-shell.json'){
      const files=['/',...(await readdir(root,{recursive:true})).filter(f=>typeof f==='string'&&/\.(?:js|wasm|css|woff2?|ttf|png|jpg)$/.test(f)&&!/(?:^|\/)(?:ios|android)(?:\/|$)/.test(f)&&f!=='field-sw.js').map(f=>'/'+f)];
      const version=createHash('sha256').update(files.join(',')).update(await readFile(resolve(root,'index.html'))).digest('hex').slice(0,24);
      res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify({version,files}));return;
    }
    if (path.startsWith('/mobile-api/')) {
      await proxy(req, res, path.slice('/mobile-api'.length));
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'Unsupported method.');
    const decoded = decodeURIComponent(path);
    if (decoded.includes('\0')) return fail(res, 400, 'Invalid path.');
    const file = resolve(root, '.' + (decoded === '/' ? '/index.html' : decoded)),
      rel = relative(root, file);
    if (rel.startsWith('..') || isAbsolute(rel)) return fail(res, 404, 'File unavailable.');
    const meta = await stat(file).catch(() => null);
    if (!meta?.isFile()) return fail(res, 404, 'File unavailable.');
    res.writeHead(200, {
      'content-type': mimes[extname(file)] ?? 'application/octet-stream',
      'content-length': meta.size,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'same-origin',
    });
    if (req.method === 'HEAD') res.end();
    else await pipeline(createReadStream(file), res);
  } catch {
    if (!res.headersSent) fail(res, 502, 'The field service is unavailable.');
    else res.destroy();
  }
}).listen(port, host, () => console.log('Fieldwork mobile simulator ' + origin.origin));
