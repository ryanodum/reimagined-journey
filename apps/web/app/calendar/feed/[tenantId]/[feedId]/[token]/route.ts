import { proxyFetch } from '../../../../../../../../packages/contracts/src/proxy-fetch';
import { NextResponse } from 'next/server';
import { apiOrigin } from '../../../../../../lib/origin';

export async function GET(
  _req: Request,
  ctx: { params: Promise<{ tenantId: string; feedId: string; token: string }> },
) {
  const { tenantId, feedId, token } = await ctx.params;
  const id = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
  if (!id.test(tenantId) || !id.test(feedId) || !/^[0-9a-f]{64}\.ics$/.test(token))
    return new NextResponse('Calendar unavailable.', { status: 404 });
  const result = await proxyFetch(apiOrigin() + '/calendar/feed/' + tenantId + '/' + feedId + '/' + token, {
    cache: 'no-store',
    redirect: 'error',
  });
  return new NextResponse(result.ok ? result.body : 'Calendar unavailable.', {
    status: result.status,
    headers: {
      'content-type': result.ok ? 'text/calendar; charset=utf-8' : 'text/plain',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    },
  });
}
