import { NextRequest, NextResponse } from 'next/server';
export function proxy(request: NextRequest) {
  const host = request.headers.get('host')?.split(':')[0].toLowerCase(),
    path = request.nextUrl.pathname,
    shared = new URL(process.env.FSM_SITES_ORIGIN ?? 'http://127.0.0.1:3101').hostname;
  // Next may replace Host with its internal server address during the rewrite.
  // Override the forwarded value on every path, including direct /site/ requests.
  const headers = new Headers(request.headers);
  headers.set('x-fsm-site-host', host ?? '');
  const forwarded = { request: { headers } };
  if (
    !host ||
    host === shared ||
    host === 'localhost' ||
    host === '127.0.0.1' ||
    !/^([a-z0-9-]+\.)+[a-z0-9-]+$/.test(host)
  )
    return NextResponse.next(forwarded);
  const u = new URL(request.url);
  if (path.startsWith('/site/')) {
    const prefix='/site/'+host;
    if (path===prefix || path.startsWith(prefix+'/')) {
      u.pathname=path.slice(prefix.length) || '/';
      const proto = request.headers.get('x-forwarded-proto')?.split(',')[0].trim();
      if (proto === 'https' || proto === 'http') u.protocol = proto + ':';
      u.host=request.headers.get('host')!;
      return NextResponse.redirect(u,308);
    }
    return new NextResponse(null, {status: 404});
  }
  u.pathname = '/site/' + host + path;
  return NextResponse.rewrite(u, forwarded);
}
export const config = {
  matcher: ['/((?!api/|_next/|book/|refer/|v1/|favicon.ico).*)']
};
