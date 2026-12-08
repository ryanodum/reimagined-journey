import { proxyFailure, proxyFetch } from '../../../../../../packages/contracts/src/proxy-fetch';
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
  if (!['login', 'confirmLogin', 'logout', 'graphql', 'switch'].includes(action))
    return new NextResponse(null, { status: 404 });
  const token = req.cookies.get(cookie)?.value;
  if (!['login', 'confirmLogin'].includes(action) && !token)
    return NextResponse.json({ error: 'Sign in to Central.' }, { status: 401, headers: cache });
  const body = await req.json(),
    path =
      action === 'confirmLogin'
        ? '/v1/security/confirm-login'
        : action === 'switch'
          ? '/v1/session/switch-location'
          : action === 'login' || action === 'logout'
            ? '/v1/session/' + action
            : '/api/graphql/2026-11-01';
  const payload = body;
  const headers = new Headers({ 'content-type': 'application/json' });
  const trusted = req.cookies.get('fw_central_owner_device')?.value;
  if (trusted && ['login', 'switch'].includes(action)) headers.set('x-fieldwork-device-trust', trusted);
  if (token) headers.set('authorization', 'Bearer ' + token);
  const forwarded = signedIngressHeaders(req.headers, 'POST', path);
  if (forwarded) for (const [k, v] of Object.entries(forwarded)) headers.set(k, v);
  const upstream = await proxyFetch(new URL(path, origin), {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    cache: 'no-store',
    redirect: 'error',
  });
  let data;
  try {
    data = upstream.status === 204 ? null : await upstream.json();
  } catch (error) {
    return proxyFailure(error);
  }
  const cred = ['login', 'confirmLogin', 'switch'].includes(action) ? data : null;
  const out =
    data === null
      ? new NextResponse(null, { status: upstream.status, headers: cache })
      : NextResponse.json(cred?.accessToken ? { ok: true, workspaceId: cred.accessToken.split('.')[1] } : data, {
          status: upstream.status,
          headers: cache,
        });
  if (cred?.deviceProof)
    out.cookies.set('fw_central_owner_device', cred.deviceProof, {
      httpOnly: true,
      sameSite: 'strict',
      path: '/api/central',
      maxAge: 2592000,
      secure: req.nextUrl.protocol === 'https:',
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
