import { proxyFetch } from '../../../../../../../packages/contracts/src/proxy-fetch';
import { NextRequest, NextResponse } from 'next/server';
import { apiOrigin, staffCookie } from '../../../../../lib/origin';
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params,
    token = req.cookies.get(staffCookie)?.value;
  if (!token || !/^[a-f0-9-]{36}$/i.test(id)) return new NextResponse(null, { status: 404 });
  const r = await proxyFetch(new URL('/v1/reports/exports/' + id, apiOrigin()), {
    headers: { authorization: 'Bearer ' + token },
    cache: 'no-store',
    redirect: 'error'
  });
  return new NextResponse(r.body, {
    status: r.status,
    headers: {
      'cache-control': 'private, no-store',
      'content-type': r.headers.get('content-type') ?? 'application/octet-stream',
      ...(r.ok ? { 'content-disposition': r.headers.get('content-disposition') ?? 'attachment' } : {})
    }
  });
}
