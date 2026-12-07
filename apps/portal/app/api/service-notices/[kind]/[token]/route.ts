import { signedIngressHeaders } from '../../../../../../../packages/contracts/src/ingress';
import { NextRequest } from 'next/server';
type Params = { params: Promise<{ kind: string; token: string }> };
async function proxy(req: NextRequest, ctx: Params) {
  const { kind, token } = await ctx.params;
  if (!['survey', 'appointment','reschedule'].includes(kind) || !/^[0-9a-f]{64}$/.test(token))
    return new Response(null, { status: 404 });
  let payload: string | undefined;
  if (req.method === 'POST') {
    let origin;
    try {
      origin = new URL(req.headers.get('origin') ?? '');
    } catch {
      return new Response(null, { status: 403 });
    }
    if (!['http:', 'https:'].includes(origin.protocol) || origin.host !== req.headers.get('host'))
      return new Response(null, { status: 403 });
    if (!req.headers.get('content-type')?.startsWith('application/json'))
      return new Response(null, { status: 415 });
    const reader = req.body?.getReader();
    if (!reader) return new Response(null, { status: 400 });
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 20000) {
        await reader.cancel();
        return new Response(null, { status: 413 });
      }
      chunks.push(part.value);
    }
    payload = Buffer.concat(chunks).toString('utf8');
  }
  const path=kind==='reschedule'?'/public/appointment-reschedule/'+token:'/public/service-notices/'+kind+'/'+token;
  const origin = process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:4000';
  try {
    const upstream = await fetch(new URL(path,origin), {
      method: req.method,
      body: payload,
      headers: {
        'content-type': 'application/json',
        ...signedIngressHeaders(
          req.headers,
          req.method,
          path
        ),
      },
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(10000),
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'no-store,private',
        'referrer-policy': 'no-referrer',
      },
    });
  } catch {
    return Response.json({ error: 'Service unavailable. Try again shortly.' }, { status: 503 });
  }
}
export const GET = proxy;
export const POST = proxy;
