import { signedIngressHeaders } from '../../../../../../packages/contracts/src/ingress';
export async function GET(request: Request) {
  const path = '/v1/hub/brand';
  const target = new URL(path, process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:4000');
  target.searchParams.set('tenant', new URL(request.url).searchParams.get('tenant') ?? '');
  const response = await fetch(target, {
    headers: signedIngressHeaders(request.headers, 'GET', path),
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });
  return new Response(response.body, {
    status: response.status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}
