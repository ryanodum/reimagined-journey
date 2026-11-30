import { signedIngressHeaders } from '../../../../../../packages/contracts/src/ingress';
import { NextRequest, NextResponse } from 'next/server';
import { apiOrigin, graphPath, staffCookie } from '../../../../lib/origin';

const paths: Record<string, string> = {
  login: '/v1/session/login',
  logout: '/v1/session/logout',
  graphql: graphPath,
  invite: '/v1/team/invitations',
  invitationList:'/v1/team/invitations/list',
  invitationPreview: '/v1/team/invitations/preview',
  invitationAccept: '/v1/team/invitations/accept',
};
const cacheHeaders = { 'cache-control': 'private, no-store' };

function error(message: string, status: number) {
  return NextResponse.json({ error: { message } }, { status, headers: cacheHeaders });
}

export async function POST(request: NextRequest, context: { params: Promise<{ action: string }> }) {
  const { action } = await context.params;
  if (!Object.hasOwn(paths, action)) return error('Unknown action.', 404);
  const origin = request.headers.get('origin');
  const host = request.headers.get('host');
  const expectedOrigin = process.env.FSM_WEB_ORIGIN
    ? new URL(process.env.FSM_WEB_ORIGIN).origin
    : request.nextUrl.protocol + '//' + host;
  let sameOrigin = false;
  try {
    sameOrigin = !!origin && new URL(origin).origin === expectedOrigin;
  } catch {
    sameOrigin = false;
  }
  if (!sameOrigin || request.headers.get('sec-fetch-site') === 'cross-site')
    return error('This action requires the staff workspace.', 403);
  if (!request.headers.get('content-type')?.startsWith('application/json'))
    return error('Send a JSON request.', 415);

  const token = request.cookies.get(staffCookie)?.value;
  const publicAction=['login','invitationPreview','invitationAccept'].includes(action);
  if (!publicAction && !token) return error('Sign in to continue.', 401);
  const headers = new Headers({ ...signedIngressHeaders(request.headers, 'POST', paths[action]), 'content-type': 'application/json' });
  if (!publicAction && token) headers.set('authorization', 'Bearer ' + token);
  const maxBytes = action === 'graphql' ? 3500000 : 128000;
  if (Number(request.headers.get('content-length') ?? 0) > maxBytes)
    return error('Request is too large.', 413);
  const reader = request.body?.getReader();
  if (!reader) return error('Send a JSON request.', 400);
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    total += chunk.value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return error('Request is too large.', 413);
    }
    chunks.push(chunk.value);
  }
  const body = Buffer.concat(chunks).toString('utf8');
  let result: Response;
  try {
    result = await fetch(apiOrigin() + paths[action], {
      method: 'POST',
      headers,
      body,
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    return error('The workspace service is unavailable. Try again.', 503);
  }
  if ((action === 'login'||action==='invitationAccept') && result.ok) {
    const { accessToken, expiresAt } = (await result.json()) as { accessToken: string; expiresAt: string };
    const response = NextResponse.json({ ok: true }, { headers: cacheHeaders });
    response.cookies.set(staffCookie, accessToken, {
      path: '/',
      expires: new Date(expiresAt),
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
    });
    return response;
  }
  const response = new NextResponse(result.status === 204 ? null : await result.text(), {
    status: result.status,
    headers: { ...cacheHeaders, 'content-type': 'application/json' },
  });
  if (
    (action === 'logout' && (result.ok || result.status === 401)) ||
    (action === 'graphql' && result.status === 401)
  )
    response.cookies.delete(staffCookie);
  return response;
}
