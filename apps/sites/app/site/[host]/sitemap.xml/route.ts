import { canonicalHostname, sitemapResponse } from '../indexing';
import { getPublishedPage } from '../published';
export const dynamic = 'force-dynamic';
export async function GET(request:Request,{params}:{params:Promise<{host:string}>}) {
  const {host}=await params;
  const page=await getPublishedPage(host,'home');
  const canonical=canonicalHostname(request.headers.get('x-fsm-site-host'),host,page.canonicalHost);
  return sitemapResponse(host,page.navigation,canonical);
}
