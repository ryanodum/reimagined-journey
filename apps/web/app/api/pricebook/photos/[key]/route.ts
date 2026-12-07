import { NextRequest } from 'next/server';
import { apiOrigin, staffCookie } from '../../../../../lib/origin';
import { signedIngressHeaders } from '../../../../../../../packages/contracts/src/ingress';
type Params = { params: Promise<{ key: string }> };
const id = /^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
async function relay(req: NextRequest, { params }: Params) {
  const { key } = await params,
    post = req.method === 'POST';
  if (post ? key !== 'upload' : !id.test(key)) return new Response(null, { status: 404 });
  const token = req.cookies.get(staffCookie)?.value;
  if (!token) return new Response(null, { status: 401 });
  const origin = process.env.FSM_WEB_ORIGIN ?? req.nextUrl.origin;
  if (post && (req.headers.get('origin') !== origin || req.headers.get('sec-fetch-site') === 'cross-site'))
    return new Response(null, { status: 403 });
  const path =
    '/v1/pricebook/photos/' +
    key +
    (req.nextUrl.searchParams.has('client')
      ? '?client=' + encodeURIComponent(req.nextUrl.searchParams.get('client')!)
      : '');
  const headers = new Headers({
    ...signedIngressHeaders(req.headers, req.method, path),
    authorization: 'Bearer ' + token,
  });
  if (post)
    for (const field of ['idempotency-key', 'content-type', 'x-file-name', 'content-length']) {
      const value = req.headers.get(field);
      if (value) headers.set(field, value);
    }
  try {
    const init: RequestInit & { duplex?: 'half' } = {
      method: req.method,
      cache: 'no-store',
      redirect: 'error',
      headers,
      signal: AbortSignal.timeout(120000),
    };
    if (post) {
      init.body = req.body;
      init.duplex = 'half';
    }
    const result = await fetch(apiOrigin() + path, init);
    const safe = new Headers({ 'cache-control': 'private,no-store', 'x-content-type-options': 'nosniff' });
    for (const name of ['content-type', 'content-disposition', 'retry-after']) {
      const v = result.headers.get(name);
      if (v) safe.set(name, v);
    }
    return new Response(result.body, { status: result.status, headers: safe });
  } catch {
    return new Response(null, { status: 503 });
  }
}
export const POST = relay;
export const GET = relay;
