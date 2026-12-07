import { signedIngressHeaders } from '../../../../../packages/contracts/src/ingress';
export async function attribution(req: Request, host: string, id?: string) {
  if (!/^[a-z0-9.-]{1,253}$/.test(host) || (id && !/^[a-f0-9-]{36}$/i.test(id)))
    return new Response(null, { status: 404 });
  const origin = req.headers.get('origin');
  let sameOrigin = false;
  try {
    if (origin) {
      const source = new URL(origin);
      sameOrigin = ['https:', 'http:'].includes(source.protocol) && source.host === req.headers.get('host');
    }
  } catch {}
  if (!sameOrigin) return new Response(null, { status: 403 });
  if (!req.headers.get('content-type')?.includes('application/json'))
    return new Response(null, { status: 415 });
  if (Number(req.headers.get('content-length') ?? 0) > 4096) return new Response(null, { status: 413 });
  const r = req.body?.getReader();
  if (!r) return new Response(null, { status: 400 });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const q = await r.read();
      if (q.done) break;
      size += q.value.byteLength;
      if (size > 4096) {
        await r.cancel();
        return new Response(null, { status: 413 });
      }
      chunks.push(q.value);
    }
  } finally {
    r.releaseLock();
  }
  const originApi = new URL(process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:4000');
  const target=new URL('/public/sites/'+encodeURIComponent(host)+'/visits'+(id?'/'+id+'/receipt':''),originApi);
  const result = await fetch(target,{
      method:'POST',
      headers:{'content-type':'application/json',...signedIngressHeaders(req.headers,'POST',target.pathname)},
      body: Buffer.concat(chunks),
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(10000)
    }
  );
  return new Response(result.status === 204 ? null : result.body, {
    status: result.status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
  });
}
