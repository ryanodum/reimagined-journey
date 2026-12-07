import { NextRequest } from 'next/server';
import { apiOrigin, staffCookie } from '../../../../lib/origin';
export const dynamic = 'force-dynamic';
export async function HEAD(req: NextRequest) {
  const token = req.cookies.get(staffCookie)?.value;
  if (!token) return new Response(null, { status: 401 });
  const response = await fetch(new URL('/v1/me', apiOrigin()), {
    headers: { authorization: 'Bearer ' + token },
    cache: 'no-store',
    redirect: 'error',
    signal: req.signal,
  });
  await response.body?.cancel();
  return new Response(null, { status: response.status, headers: { 'cache-control': 'no-store' } });
}
export async function GET(req: NextRequest) {
  const token = req.cookies.get(staffCookie)?.value;
  if (!token) return new Response(null, { status: 401 });
  let upstream: Response;
  try {
    upstream = await fetch(new URL('/v1/events/stream', apiOrigin()), {
      headers: { authorization: 'Bearer ' + token },
      signal: req.signal,
      cache: 'no-store',
      redirect: 'error',
    });
  } catch (error) {
    if (req.signal.aborted) return new Response(null, { status: 204 });
    throw error;
  }
  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      'content-type': upstream.headers.get('content-type') ?? 'text/event-stream',
      'cache-control': 'private, no-store, no-transform',
      'x-accel-buffering': 'no',
    },
  });
}
