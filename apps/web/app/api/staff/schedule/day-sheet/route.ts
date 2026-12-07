import { proxyFetch } from '../../../../../../../packages/contracts/src/proxy-fetch';
import { NextRequest, NextResponse } from 'next/server';
import { apiOrigin, staffCookie } from '../../../../../lib/origin';

export async function GET(req: NextRequest) {
  const token = req.cookies.get(staffCookie)?.value;
  if (!token) return new NextResponse('Sign in required.', { status: 401 });
  const query = new URLSearchParams();
  for (const key of ['day', 'memberId', 'crewId']) {
    const value = req.nextUrl.searchParams.get(key);
    if (value) query.set(key, value);
  }
  const response = await proxyFetch(apiOrigin() + '/v1/schedule/day-sheet.pdf?' + query, {
    headers: { authorization: 'Bearer ' + token },
    cache: 'no-store',
    redirect: 'error',
  });
  if (!response.ok) return new NextResponse('Day sheet unavailable.', { status: response.status });
  return new NextResponse(response.body, {
    headers: {
      'content-type': 'application/pdf',
      'cache-control': 'private, no-store',
      'content-disposition': response.headers.get('content-disposition') ?? 'inline',
      'x-content-type-options': 'nosniff',
    },
  });
}
