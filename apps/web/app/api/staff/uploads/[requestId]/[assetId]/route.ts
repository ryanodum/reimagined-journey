import { proxyFetch } from '../../../../../../../../packages/contracts/src/proxy-fetch';
import { NextRequest, NextResponse } from 'next/server';
import { apiOrigin, staffCookie } from '../../../../../../lib/origin';
export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ requestId: string; assetId: string }> }
) {
  const token = req.cookies.get(staffCookie)?.value;
  if (!token) return new NextResponse('Sign in required.', { status: 401 });
  const { requestId, assetId } = await ctx.params;
  if (![requestId, assetId].every((v) => /^[a-f0-9-]{36}$/i.test(v)))
    return new NextResponse('Invalid attachment.', { status: 400 });
  const result = await proxyFetch(apiOrigin() + '/v1/requests/' + requestId + '/uploads/' + assetId, {
    headers: { authorization: 'Bearer ' + token },
    cache: 'no-store',
    redirect: 'error',
  });
  if (!result.ok) return new NextResponse('Attachment unavailable.', { status: result.status });
  return new NextResponse(result.body, {
    headers: {
      'cache-control': 'private, no-store',
      'content-type': result.headers.get('content-type') || 'application/octet-stream',
      'content-disposition': result.headers.get('content-disposition') || 'attachment',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
    },
  });
}
