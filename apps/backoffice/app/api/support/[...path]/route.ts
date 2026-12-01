import { signedIngressHeaders } from '../../../../../../packages/contracts/src/ingress';
import { NextRequest, NextResponse } from 'next/server';
const cookie = 'fw_support_operator',
  uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
async function proxy(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  const path = (await ctx.params).path,
    action = path.join('/'),
    write = req.method === 'POST',
    token = req.cookies.get(cookie)?.value;
  if (
    write &&
    req.headers.get('origin') !==
      (process.env.FSM_BACKOFFICE_ORIGIN
        ? new URL(process.env.FSM_BACKOFFICE_ORIGIN).origin
        : req.nextUrl.protocol + '//' + req.headers.get('host'))
  )
    return NextResponse.json({ error: { message: 'Origin rejected.' } }, { status: 403 });
  if (!(
    (write && ['login', 'logout', 'claim'].includes(action)) ||
    (!write && action === 'cases') ||
    (path[0] === 'cases' &&
      uuid.test(path[1] ?? '') &&
      ((!write && path.length === 2) ||
        (write &&
          ['message', 'preview/start', 'preview/read', 'map-import', 'training', 'close'].includes(
            path.slice(2).join('/'),
          ))))
  ))
    return NextResponse.json({ error: { message: 'Unknown action.' } }, { status: 404 });
  if (!token && action !== 'login')
    return NextResponse.json({ error: { message: 'Support sign-in required.' } }, { status: 401 });
  const target = new URL('/v1/support/' + action, process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:4000');
  if (action === 'cases' && !write) {
    for (const key of ['limit', 'before', 'beforeId']) {
      const value = req.nextUrl.searchParams.get(key);
      if (value !== null) target.searchParams.set(key, value);
    }
  }
  const result = await fetch(
    target,
    {
      method: req.method,
      headers: {
        ...signedIngressHeaders(req.headers, req.method, '/v1/support/' + action),
        ...(token ? { authorization: 'Bearer ' + token } : {}),
        ...(write ? { 'content-type': 'application/json' } : {}),
      },
      body: write ? await req.text() : undefined,
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    },
  );
  if (action === 'login' && result.ok) {
    const body = await result.json();
    const r = NextResponse.json({ signedIn: true });
    r.cookies.set(cookie, body.accessToken, {
      httpOnly: true,
      sameSite: 'strict',
      path: '/api/support',
      secure: req.nextUrl.protocol === 'https:',
      expires: new Date(body.expiresAt),
    });
    return r;
  }
  const r = new NextResponse(result.status === 204 ? null : await result.text(), {
    status: result.status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
  if (action === 'logout') r.cookies.set(cookie, '', { maxAge: 0, path: '/api/support' });
  return r;
}
export const GET = proxy,
  POST = proxy;
