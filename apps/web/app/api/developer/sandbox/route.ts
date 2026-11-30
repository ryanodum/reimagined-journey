import { cookies } from 'next/headers';
import { apiOrigin, staffCookie } from '../../../../lib/origin';
export async function POST(request: Request) {
  if (!(await cookies()).get(staffCookie)?.value)
    return Response.json({ error: 'Authentication required.' }, { status: 401 });
  const origin = request.headers.get('origin');
  if (origin && new URL(origin).origin !== new URL(request.url).origin)
    return Response.json({ error: 'Unrecognized origin.' }, { status: 403 });
  const bearer = request.headers.get('authorization');
  if (!bearer?.startsWith('Bearer fw_a.'))
    return Response.json({ error: 'Open a sandbox session first.' }, { status: 401 });
  const body = await request.text();
  if (body.length > 50000)
    return Response.json({ error: 'Operation exceeds the request limit.' }, { status: 413 });
  const schema = new URL(request.url).searchParams.get('schema') === '1';
  const upstream = await fetch(
    apiOrigin() + (schema ? '/api/developer/schema/2026-11-01' : '/api/developer/graphql/2026-11-01'),
    {
      method: schema ? 'GET' : 'POST',
      headers: { authorization: bearer, 'content-type': 'application/json' },
      body: schema ? undefined : body,
      cache: 'no-store',
      signal: AbortSignal.timeout(20000),
    },
  );
  return new Response(upstream.body, {
    status: upstream.status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}
