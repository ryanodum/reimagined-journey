import { signedIngressHeaders } from '../../../../../../../packages/contracts/src/ingress';
import { formApi } from '../../../../api-origin';
const operations = new Set(['slots', 'requests', 'eligibility', 'addresses/search', 'addresses/resolve', 'addresses/geocode']);
export async function POST(
  request: Request,
  { params }: { params: Promise<{ token: string; operation: string[] }> }
) {
  const { token, operation } = await params;
  const action = operation.join('/');
  if (!operations.has(action)) return new Response(null, { status: 404 });
  if (!request.headers.get('content-type')?.startsWith('application/json'))
    return new Response(null, { status: 415 });
  const source = request.headers.get('origin');
  if (source && new URL(source).host !== request.headers.get('host'))
    return new Response(null, { status: 403 });
  const length = request.headers.get('content-length');
  if (length !== null && !/^\d+$/.test(length)) return new Response(null, { status: 400 });
  if (Number(length) > 140_000_000) return new Response(null, { status: 413 });
  try {
    const options: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body: request.body,
      duplex: 'half',
      headers: {
        ...signedIngressHeaders(request.headers, 'POST', new URL(formApi(token) + '/' + action).pathname),
        'content-type': 'application/json',
        ...(length === null ? {} : { 'content-length': length })
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(action === 'requests' ? 90000 : 20000),
      redirect: 'error'
    };
    const res = await fetch(formApi(token) + '/' + action, options);
    return new Response(res.body, {
      status: res.status,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        ...(res.headers.has('retry-after') ? { 'retry-after': res.headers.get('retry-after')! } : {})
      }
    });
  } catch {
    return Response.json(
      { error: { message: 'The service could not be reached. Please try again.' } },
      { status: 503 }
    );
  }
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ token: string; operation: string[] }> }
) {
  const { token, operation } = await params;
  if (operation.join('/') !== 'logo') return new Response(null, { status: 404 });
  const url = new URL(formApi(token) + '/logo');
  try {
    const result = await fetch(url, {
      headers: signedIngressHeaders(request.headers, 'GET', url.pathname),
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
      redirect: 'error'
    });
    if (!result.ok) return new Response(null, { status: result.status });
    return new Response(result.body, {
      headers: {
        'content-type': 'image/png',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff'
      }
    });
  } catch {
    return new Response(null, { status: 503 });
  }
}
