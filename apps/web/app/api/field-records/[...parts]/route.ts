import { proxyFetch } from '../../../../../../packages/contracts/src/proxy-fetch';
import { NextRequest, NextResponse } from 'next/server';
import { apiOrigin, staffCookie } from '../../../../lib/origin';
type Params = { params: Promise<{ parts: string[] }> };
async function forward(req: NextRequest, ctx: Params) {
  const { parts } = await ctx.params,
    token = req.cookies.get(staffCookie)?.value,
    upload = req.method === 'POST';
  if (!token) return new NextResponse(null, { status: 401 });
  if(upload){
    const configured=process.env.FSM_WEB_ORIGIN?new URL(process.env.FSM_WEB_ORIGIN).origin:req.nextUrl.protocol+'//'+req.headers.get('host');
    if(req.headers.get('origin')!==configured||req.headers.get('sec-fetch-site')==='cross-site'){
      return NextResponse.json({error:{message:'Upload from the signed-in staff workspace.'}},{status:403});
    }
  }
  const path = parts.join('/'),
    id = '[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}',
    record = '(?:visit|job|quote|request|client|invoice|assessment)';
  if (
    !(
      upload
        ? new RegExp('^' + record + '/' + id + '/assets$')
        : new RegExp(
            '^(?:' +
              record +
              '/' +
              id +
              '/assets/' +
              id +
              '(?:/preview)?|checklists/' +
              id +
              '/pdf|treatments/csv)$'
          )
    ).test(path)
  )
    return new NextResponse(null, { status: 404 });
  const heads = new Headers({ authorization: 'Bearer ' + token });
  if (upload)
    for (const key of [
      'content-type',
      'content-length',
      'x-field-filename',
      'x-command-id',
      'x-field-mime'
    ]) {
      const val = req.headers.get(key);
      if (val) heads.set(key, val);
    }
  try {
    const resp = await proxyFetch(apiOrigin() + '/v1/field-records/' + path + req.nextUrl.search, {
      headers: heads,
      method: req.method,
      body: upload ? req.body : undefined,
      cache: 'no-store',
      redirect: 'error',
      duplex: 'half'
    } as RequestInit);
    const headers = new Headers({
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff'
    });
    for (const k of ['content-type', 'content-length', 'content-disposition']) {
      const v = resp.headers.get(k);
      if (v) headers.set(k, v);
    }
    return new NextResponse(resp.body, { status: resp.status, headers });
  } catch {
    return new NextResponse('The field service is unavailable.', { status: 503 });
  }
}
export const GET = forward;
export const POST = forward;
