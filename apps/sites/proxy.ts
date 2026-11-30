import { NextRequest, NextResponse } from 'next/server';
export function proxy(request: NextRequest) {
  const host = request.headers.get('host')?.split(':')[0].toLowerCase(),
    path = request.nextUrl.pathname,
    shared = new URL(process.env.FSM_SITES_ORIGIN ?? 'http://127.0.0.1:3101').hostname;
  if (
    !host ||
    host === shared ||
    host === 'localhost' ||
    host === '127.0.0.1' ||
    !/^([a-z0-9-]+\.)+[a-z0-9-]+$/.test(host)
  )
    return NextResponse.next();
  const u = request.nextUrl.clone();
  u.pathname = '/site/' + host + path;
  return NextResponse.rewrite(u);
}
export const config = {
  matcher: ['/((?!api/|_next/|book/|refer/|site/|favicon.ico|robots.txt|sitemap.xml).*)']
};
