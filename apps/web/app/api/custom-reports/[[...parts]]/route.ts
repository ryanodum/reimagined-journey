import { NextRequest, NextResponse } from 'next/server';
import { apiOrigin, staffCookie } from '../../../../lib/origin';
async function forward(req: NextRequest, ctx: { params: Promise<{ parts?: string[] }> }) {
  const path = (await ctx.params).parts?.join('/') ?? '',
    write = req.method === 'POST',
    session = req.cookies.get(staffCookie)?.value;
  if (!session) return NextResponse.json({ error: { message: 'Sign in to continue.' } }, { status: 401 });
  if (
    !(write ? /^(generate|publish|refresh)$/ : /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})?$/i).test(
      path,
    )
  )
    return new NextResponse(null, { status: 404 });
  const origin = process.env.FSM_WEB_ORIGIN
    ? new URL(process.env.FSM_WEB_ORIGIN).origin
    : req.nextUrl.protocol + '//' + req.headers.get('host');
  if (write && (req.headers.get('origin') !== origin || req.headers.get('sec-fetch-site') === 'cross-site'))
    return NextResponse.json(
      { error: { message: 'Submit reports from the staff workspace.' } },
      { status: 403 },
    );
  const headers = new Headers({ Authorization: 'Bearer ' + session });
  if (write) headers.set('Content-Type', 'application/json');
  const url = new URL(apiOrigin() + '/v1/reports/custom' + (path ? '/' + path : ''));
  for (const k of ['page', 'view'])
    if (req.nextUrl.searchParams.has(k)) url.searchParams.set(k, req.nextUrl.searchParams.get(k)!);
  const body = write ? await req.text() : undefined;
  if (body && body.length > 12000) return new NextResponse(null, { status: 413 });
  try {
    const out = await fetch(url, {
      method: req.method,
      headers,
      body,
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(306000),
    });
    return new NextResponse(out.body, {
      status: out.status,
      headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store' },
    });
  } catch {
    return NextResponse.json({ error: { message: 'The report service is unavailable.' } }, { status: 503 });
  }
}
export const GET = forward;
export const POST = forward;
