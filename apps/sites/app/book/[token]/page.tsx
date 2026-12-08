import { headers } from 'next/headers';
import { signedIngressHeaders } from '../../../../../packages/contracts/src/ingress';
import { notFound } from 'next/navigation';
import { formApi } from '../../api-origin';
import { BookingForm } from '../../../components/booking-form';
import type { PublishedForm } from '../../../components/model';

export const dynamic = 'force-dynamic';
export default async function BookingPage({
  params,
  searchParams
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ token }, query] = await Promise.all([params, searchParams]);
  if (!/^[a-zA-Z0-9._~-]{10,256}$/.test(token)) notFound();
  let response: Response;
  try {
    response = await fetch(formApi(token), {
      headers: signedIngressHeaders(await headers(), 'GET', new URL(formApi(token)).pathname),
      cache: 'no-store',
      signal: AbortSignal.timeout(12000)
    });
  } catch {
    return (
      <main className="unavailable">
        <h1>Booking is temporarily unavailable</h1>
        <p>Refresh this page to try again.</p>
      </main>
    );
  }
  if (response.status === 404 || response.status === 403 || response.status === 410) notFound();
  if (!response.ok)
    return (
      <main className="unavailable">
        <h1>Booking is temporarily unavailable</h1>
        <p>Please try again in a moment.</p>
      </main>
    );
  const form = (await response.json()) as PublishedForm;
  const utm = Object.fromEntries(
    ['source', 'medium', 'campaign', 'term', 'content'].flatMap((key) => {
      const value = query['utm_' + key];
      return typeof value === 'string' && value ? [[key, value.slice(0, 255)]] : [];
    })
  );
  const referralCode =
    typeof query.referralCode === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(query.referralCode)
      ? query.referralCode
      : undefined;
  return <BookingForm embedded={query.embedded==='1'} referralCode={referralCode} token={token} definition={form} utm={utm} />;
}
