import { Directory } from '../../../components/Directory';
export const metadata = { title: 'Client directory' };
export default async function Page({ searchParams }: { searchParams: Promise<{ workspace?: string }> }) {
  return <Directory memberships={(await searchParams).workspace === 'memberships'} />;
}
