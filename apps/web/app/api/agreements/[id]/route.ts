import { proxyFetch } from '../../../../../../packages/contracts/src/proxy-fetch';
import { NextRequest, NextResponse } from 'next/server';
import { apiOrigin, staffCookie } from '../../../../lib/origin';
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
    return new NextResponse(null, { status: 404 });
  const token = req.cookies.get(staffCookie)?.value;
  if (!token) return new NextResponse(null, { status: 401 });
  const result = await proxyFetch(apiOrigin() + '/v1/partners/docusign/agreements/' + id + '/document', {
    headers: { authorization: 'Bearer ' + token },
    cache: 'no-store',
  });
  if (!result.ok) return new NextResponse(null, { status: result.status });
  return new NextResponse(result.body, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment; filename="signed-agreement.pdf"',
      'Cache-Control': 'private, no-store',
    },
  });
}
