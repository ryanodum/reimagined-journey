import { NextRequest } from 'next/server';
import { apiOrigin, staffCookie } from '../../../../../lib/origin';

type Route = { params: Promise<{ operation?: string[] }> };
async function relay(req: NextRequest, { params }: Route) {
  const [key, ...extra] = (await params).operation ?? [];
  if (extra.length || (key && !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(key)))
    return new Response(null, { status: 404 });
  const cookie = req.cookies.get(staffCookie)?.value;
  if (!cookie) return new Response(null, { status: 401 });
  const writing = req.method === 'POST';
  if (
    writing &&
    (!key ||
      req.headers.get('origin') !== (process.env.FSM_WEB_ORIGIN ?? req.nextUrl.origin) ||
      req.headers.get('sec-fetch-site') === 'cross-site')
  )
    return new Response(null, { status: 403 });
  const url = new URL('/v1/staff-operations' + (key ? '/' + key : ''), apiOrigin());
  if (!key) url.searchParams.set('family', req.nextUrl.searchParams.get('family') ?? '');
  const headers = new Headers({ authorization: 'Bearer ' + cookie });
  const expectedActor = req.headers.get('x-fieldwork-expected-actor');
  if (expectedActor !== null) headers.set('x-fieldwork-expected-actor', expectedActor);
  if (writing) {
    for (const name of ['content-type', 'x-invoice-filename', 'content-length']) {
      const value = req.headers.get(name);
      if (value) headers.set(name, value);
    }
  }
  const init: RequestInit & { duplex?: 'half' } = {
    method: req.method,
    headers,
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(writing ? 120000 : 20000),
  };
  if (writing) {
    init.body = req.body;
    init.duplex = 'half';
  }
  try {
    const res = await fetch(url, init);
    return new Response(res.body, {
      status: res.status,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  } catch {
    return Response.json(
      { error: { message: 'Operation status is temporarily unavailable. Check again before resubmitting.' } },
      { status: 503 }
    );
  }
}
export const GET = relay;
export const POST = relay;
