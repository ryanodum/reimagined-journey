import { NextRequest, NextResponse } from 'next/server';
import { apiOrigin, staffCookie } from '../../../../lib/origin';
export async function GET(req: NextRequest, { params }: { params: Promise<{ quoteId: string }> }) {
  const { quoteId } = await params,
    token = req.cookies.get(staffCookie)?.value;
  if (!token) return new NextResponse(null, { status: 401 });
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(quoteId))
    return new NextResponse(null, { status: 404 });
  try {
    const result = await fetch(apiOrigin() + '/v1/quotes/' + quoteId + '/document-logo', {
      headers: { authorization: 'Bearer ' + token },
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(15000)
    });
    const headers = {
      'content-type': 'image/png',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff'
    };
    return new NextResponse(result.ok ? result.body : null, { status: result.status, headers });
  } catch {
    return new NextResponse(null, { status: 503, headers: { 'cache-control': 'no-store' } });
  }
}
