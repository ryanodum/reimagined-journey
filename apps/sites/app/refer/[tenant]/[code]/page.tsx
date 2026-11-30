import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { signedIngressHeaders } from '../../../../../../packages/contracts/src/ingress';

export const dynamic = 'force-dynamic';

export default async function ReferralPage({
  params
}: {
  params: Promise<{ tenant: string; code: string }>;
}) {
  const { tenant, code } = await params;
  if (!/^[\da-f-]{36}$/i.test(tenant) || !/^[\w-]{12,128}$/.test(code)) notFound();
  const target = new URL(
    '/public/referrals/' + tenant + '/' + code,
    process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:4000'
  );
  const response = await fetch(target, {
    cache: 'no-store',
    headers: signedIngressHeaders(await headers(), 'GET', target.pathname),
    signal: AbortSignal.timeout(8000)
  });
  if (response.status === 404) notFound();
  if (!response.ok)
    return (
      <main className="unavailable">
        <h1>Booking is temporarily unavailable</h1>
        <p>Please try again in a moment.</p>
      </main>
    );
  const { formToken } = (await response.json()) as { formToken: string };
  redirect('/book/' + encodeURIComponent(formToken) + '?' + new URLSearchParams({ referralCode: code }));
}
