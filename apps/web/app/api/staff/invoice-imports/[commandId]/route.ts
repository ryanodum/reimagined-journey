import { NextRequest } from 'next/server';
import { apiOrigin, staffCookie } from '../../../../../lib/origin';
export async function POST(req: NextRequest, { params }: { params: Promise<{ commandId: string }> }) {
  const { commandId } = await params;
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(commandId))
    return new Response(null, { status: 404 });
  if (
    req.headers.get('origin') !== (process.env.FSM_WEB_ORIGIN ?? req.nextUrl.origin) ||
    req.headers.get('sec-fetch-site') === 'cross-site'
  )
    return new Response(null, { status: 403 });
  const token = req.cookies.get(staffCookie)?.value;
  if (!token) return new Response(null, { status: 401 });
  const headers = new Headers({ authorization: 'Bearer ' + token, 'content-type': 'text/csv' });
  if(req.headers.get('x-invoice-filename'))headers.set('x-invoice-filename',req.headers.get('x-invoice-filename')!);
  if (req.headers.get('content-length')) headers.set('content-length', req.headers.get('content-length')!);
  const init: RequestInit & { duplex: 'half' } = {
    method: 'POST',
    body: req.body,
    duplex: 'half',
    redirect: 'error',
    headers,
    cache: 'no-store',
    signal: AbortSignal.timeout(120000)
  };
  try {
    const res = await fetch(apiOrigin() + '/v1/invoice-imports/' + commandId + '/file', init);
    return new Response(res.body, {
      status: res.status,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff'
      }
    });
  } catch {
    return Response.json({ error: { message: 'The upload could not be completed.' } }, { status: 503 });
  }
}
