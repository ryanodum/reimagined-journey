import { signedIngressHeaders } from '../../../../../../../packages/contracts/src/ingress';
type C = { params: Promise<{ host: string; action: string[] }> };
async function proxy(r: Request, { params }: C) {
  const { host, action } = await params;
  if (!/^[a-z0-9.-]{1,253}$/.test(host)) return new Response(null, { status: 404 });
  const s = action.join('/');
  let path = '';
  if (r.method === 'GET' && /^images\/[a-f0-9-]{36}$/.test(s))
    path = '/public/sites/' + host + '/image/' + action[1];
  else if (r.method === 'GET' && /^forms\/[a-f0-9]{64}$/.test(s)) path = '/public/forms/' + action[1];
  else if (
    r.method === 'POST' &&
    (/^(chat|chat\/messages)$/.test(s) || /^chat\/forms\/[a-f0-9]{64}\/requests$/.test(s))
  )
    path = '/public/sites/' + host + '/' + s;
  else return new Response(null, { status: 404 });
  const origin = r.headers.get('origin');
  if (r.method==='POST'){ let ok=false;try{const parsed=new URL(origin??'');ok=['http:','https:'].includes(parsed.protocol)&&parsed.host===r.headers.get('host')&&!parsed.username&&!parsed.password;}catch{}if(!ok)return new Response(null,{status:403}); }
  const h: Record<string, string> = { ...signedIngressHeaders(r.headers, r.method, path) };
  if (r.method === 'POST') h['content-type'] = 'application/json';
  if (r.headers.get('authorization')) h.authorization = r.headers.get('authorization')!;
  const options: RequestInit & { duplex?: 'half' } = {
    method: r.method,
    headers: h,
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(65000)
  };
  if (r.method === 'POST') {
    options.body = r.body;
    options.duplex = 'half';
  }
  try {
    const upstream = await fetch(
      new URL(path, process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:4000'),
      options
    );
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        'content-type': upstream.headers.get('content-type') ?? 'application/json',
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store'
      }
    });
  } catch {
    return Response.json({ error: 'Site service unavailable.' }, { status: 503 });
  }
}
export const GET = proxy;
export const POST = proxy;
