import { proxyFetch } from '../../../../../../../packages/contracts/src/proxy-fetch';
import { NextRequest, NextResponse } from 'next/server';
import { apiOrigin, staffCookie } from '../../../../../lib/origin';
export async function GET(req: NextRequest, { params }: { params: Promise<{ kind: string; id: string }> }) {
  const { kind, id } = await params;
  if (
    !['purchase-orders', 'change-orders'].includes(kind) ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)
  )
    return new NextResponse(null, { status: 404 });
  const token = req.cookies.get(staffCookie)?.value;
  if (!token) return new NextResponse(null, { status: 401 });
  const result = await proxyFetch(apiOrigin() + '/v1/' + kind + '/' + id + '/pdf', {
    headers: { authorization: 'Bearer ' + token },
    cache: 'no-store',
  });
  if (!result.ok) return new NextResponse(null, { status: result.status });
  return new NextResponse(result.body, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment; filename="' + kind + '-' + id + '.pdf"',
      'Cache-Control': 'private, no-store',
    },
  });
}
