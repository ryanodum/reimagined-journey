import { NextRequest, NextResponse } from 'next/server';
import { signedIngressHeaders } from '../../../../../../packages/contracts/src/ingress';
const cookie = 'fsm_central_access',
  cache = { 'cache-control': 'private, no-store' };
export async function POST(req: NextRequest, { params }: { params: Promise<{ action: string }> }) {
  const { action } = await params,
    origin = process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:4000';
  if (
    req.headers.get('origin') &&
    req.headers.get('origin') !== req.nextUrl.origin &&
    req.headers.get('origin') !== process.env.FSM_CENTRAL_ORIGIN
  )
    return NextResponse.json({ error: 'Cross-origin request denied.' }, { status: 403 });
  if (!['login', 'logout', 'graphql', 'switch'].includes(action))
    return new NextResponse(null, { status: 404 });
  const token = req.cookies.get(cookie)?.value;
  if (action !== 'login' && !token)
    return NextResponse.json({ error: 'Sign in to Central.' }, { status: 401, headers: cache });
  const body = await req.json(),
    path = action === 'login' || action === 'logout' ? '/v1/session/' + action : '/api/graphql/2026-11-01';
  const payload =
    action === 'switch'
      ? {
          query: 'mutation($t:ID!){switchBusinessAccount(tenantId:$t){accessToken expiresAt}}',
          variables: { t: body.tenantId },
        }
      : body;
  const headers = new Headers({ 'content-type': 'application/json' });
  if (token) headers.set('authorization', 'Bearer ' + token);
  const forwarded = signedIngressHeaders(req.headers, 'POST', path);
  if (forwarded) for (const [k, v] of Object.entries(forwarded)) headers.set(k, v);
  const upstream = await fetch(new URL(path, origin), {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    cache: 'no-store',
    redirect: 'error',
  });
  const data = upstream.status === 204 ? null : await upstream.json();
  const cred = action === 'login' ? data : action === 'switch' ? data?.data?.switchBusinessAccount : null;
  const out =
    data === null
      ? new NextResponse(null, { status: upstream.status, headers: cache })
      : NextResponse.json(cred?.accessToken ? { ok: true } : data, {
          status: upstream.status,
          headers: cache,
        });
  if (cred?.accessToken)
    out.cookies.set(cookie, cred.accessToken, {
      httpOnly: true,
      sameSite: 'strict',
      secure: process.env.NODE_ENV === 'production',
      path: '/',
      expires: new Date(cred.expiresAt),
    });
  if (action === 'logout' || upstream.status === 401) out.cookies.delete(cookie);
  return out;
}
