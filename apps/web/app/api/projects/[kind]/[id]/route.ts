import { proxyFetch } from '../../../../../../../packages/contracts/src/proxy-fetch';
import { NextRequest, NextResponse } from 'next/server';
import { apiOrigin, staffCookie } from '../../../../../lib/origin';
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string; kind: string }> }) {
  const { id, kind } = await params,
    token = req.cookies.get(staffCookie)?.value;
  if (!token || !['aia', 'lien'].includes(kind) || !/^[a-f0-9-]{36}$/i.test(id))
    return new NextResponse(null, { status: 404 });
  const r = await proxyFetch(new URL('/v1/projects/' + kind + '/' + id + '/pdf', apiOrigin()), {
    headers: { authorization: 'Bearer ' + token },
    cache: 'no-store',
    redirect: 'error',
  });
  return new NextResponse(r.body, {
    status: r.status,
    headers: {
      'content-type': r.headers.get('content-type') ?? 'application/pdf',
      'content-disposition': 'attachment; filename="' + kind + '.pdf"',
      'cache-control': 'private, no-store',
    },
  });
}
