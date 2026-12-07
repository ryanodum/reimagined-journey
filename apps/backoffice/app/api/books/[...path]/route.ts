import { proxyFailure, proxyFetch } from '../../../../../../packages/contracts/src/proxy-fetch';
import { signedIngressHeaders } from '../../../../../../packages/contracts/src/ingress';
import { NextRequest, NextResponse } from 'next/server';
const name = 'fw_bookkeeper',
  identifier = /^[0-9a-f]{8}-[0-9a-f-]{27}$/i;
const allow = new Set([
  'setup',
  'tasks/resolve',
  'transactions/categorize',
  'transactions/escalate',
  'months/open',
  'months/reconcile',
  'months/close',
  'messages',
  'reports/view',
  'reports/export',
  'catch-up',
]);
async function proxy(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params,
    action = path.join('/'),
    write = req.method === 'POST',
    source =
      !write &&
      path.length === 5 &&
      path[2] === 'expense-documents' &&
      identifier.test(path[3] ?? '') &&
      path[4] === 'source';
  const publicOrigin = process.env.FSM_BACKOFFICE_ORIGIN ?? req.nextUrl.origin;
  if (write && (req.headers.get('origin') !== publicOrigin || req.headers.get('sec-fetch-site') === 'cross-site'))
    return NextResponse.json({ error: { message: 'Origin rejected.' } }, { status: 403 });
  if (
    !(
      (write && ['login', 'logout'].includes(action)) ||
      (!write && action === 'cases') ||
      (path[0] === 'cases' &&
        identifier.test(path[1] ?? '') &&
        (source || (!write && path.length === 2) || (write && allow.has(path.slice(2).join('/')))))
    )
  )
    return NextResponse.json({ error: { message: 'Unknown operator action.' } }, { status: 404 });
  const credential = req.cookies.get(name)?.value;
  if (action !== 'login' && !credential)
    return NextResponse.json({ error: { message: 'Sign in as an assigned bookkeeper.' } }, { status: 401 });
  const origin = new URL(process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:4100');
  const target = new URL('/v1/bookkeepers/' + action, origin);
  const r = await proxyFetch(target, {
    method: req.method,
    cache: 'no-store',
    redirect: 'error',
    headers: {
      ...signedIngressHeaders(req.headers, req.method, target.pathname),
      ...(credential ? { authorization: 'Bearer ' + credential } : {}),
      ...(write ? { 'content-type': 'application/json' } : {}),
    },
    body: write ? await req.text() : undefined,
  });
  if (action === 'login' && r.ok) {
    let b: { accessToken: string; expiresAt: string };
    try {
      b = await r.json();
    } catch (error) {
      return proxyFailure(error);
    }
    const reply = NextResponse.json({ signedIn: true });
    reply.cookies.set(name, b.accessToken, {
      httpOnly: true,
      sameSite: 'strict',
      secure: new URL(publicOrigin).protocol === 'https:',
      path: '/api/books',
      expires: new Date(b.expiresAt),
    });
    return reply;
  }
  if (source && r.ok)
    return new NextResponse(r.body, {
      status: r.status,
      headers: {
        'content-type': 'application/octet-stream',
        'content-disposition': r.headers.get('content-disposition') ?? 'attachment',
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  const out = new NextResponse(r.body, {
    status: r.status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
  if (action === 'logout') out.cookies.set(name, '', { maxAge: 0, path: '/api/books' });
  return out;
}
export const GET = proxy,
  POST = proxy;
