import { cache } from 'react';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { PublishedSite, type PublicPage } from '../../../../components/published-site';
type Props = { params: Promise<{ host: string; slug?: string[] }> };
export const dynamic = 'force-dynamic';
const get = cache(async (host: string, slug: string) => {
  if (!/^[a-z0-9.-]{1,253}$/.test(host) || !/^[a-z0-9-]{1,70}$/.test(slug)) notFound();
  const path = '/public/sites/' + encodeURIComponent(host) + '/pages/' + encodeURIComponent(slug);
  const r = await fetch(new URL(path, process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:4000'), {
    cache: 'no-store',
    signal: AbortSignal.timeout(15000)
  });
  if (r.status === 404 || r.status === 403) notFound();
  if (!r.ok) throw Error('The website is temporarily unavailable.');
  return r.json() as Promise<PublicPage>;
});
export async function generateMetadata({ params }: Props) {
  const { host, slug } = await params;
  if ((slug?.length ?? 0) > 1) notFound();
  const page = await get(host, slug?.[0] ?? 'home');
  return {
    title: page.pageTitle,
    description: page.pageDescription,
    alternates: { canonical: 'https://' + host + (page.slug === 'home' ? '/' : '/' + page.slug) }
  };
}
export default async function Page({ params }: Props) {
  const { host, slug } = await params;
  if ((slug?.length ?? 0) > 1) notFound();
  const page = await get(host, slug?.[0] ?? 'home');
  const incoming = (await headers()).get('host')?.split(':')[0].toLowerCase();
  return (
    <PublishedSite
      data={page}
      host={host}
      prefix={incoming === host ? '' : '/site/' + encodeURIComponent(host)}
    />
  );
}
