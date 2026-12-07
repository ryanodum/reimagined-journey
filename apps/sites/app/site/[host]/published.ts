import { cache } from 'react';
import { notFound } from 'next/navigation';
import type { PublicPage } from '../../../components/published-site';
export const getPublishedPage = cache(async (host: string, slug: string) => {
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
