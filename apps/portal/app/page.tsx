import { cookies } from 'next/headers';
import Hub from '../components/Hub';
export const dynamic = 'force-dynamic';
export default async function Page({ searchParams }: { searchParams: Promise<{ tenant?: string | string[] }> }) {
  const { tenant } = await searchParams;
  // The actual bearer stays confined to /api/hub. This marker only selects a loading view.
  const sessionHint = (await cookies()).get('fsm_hub_present')?.value === '1';
  return <Hub sitesOrigin={process.env.FSM_SITES_ORIGIN ?? 'http://127.0.0.1:3101'}
    initialTenant={typeof tenant === 'string' ? tenant : ''} sessionHint={sessionHint} />;
}
