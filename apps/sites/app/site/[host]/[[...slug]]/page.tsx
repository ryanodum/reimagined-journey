import { siteMetadata } from '../indexing';
import { getPublishedPage } from '../published';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { PublishedSite } from '../../../../components/published-site';
type Props = { params: Promise<{ host: string; slug?: string[] }> };
export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: Props) {
  const { host, slug } = await params;
  if ((slug?.length ?? 0) > 1) notFound();
  const page = await getPublishedPage(host, slug?.[0] ?? 'home');
  return siteMetadata(host,slug?.[0],page,(await headers()).get('x-fsm-site-host'));
}
export default async function Page({ params }: Props) {
  const { host, slug } = await params;
  if ((slug?.length ?? 0) > 1) notFound();
  const page = await getPublishedPage(host, slug?.[0] ?? 'home');
  const incoming = (await headers()).get('x-fsm-site-host')?.split(':')[0].toLowerCase();
  return (
    <PublishedSite
      data={page}
      host={host}
      prefix={incoming === host ? '' : '/site/' + encodeURIComponent(host)}
    />
  );
}
