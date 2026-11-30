import { notFound } from 'next/navigation';
import Workspace from '../../components/Workspace';
const sections = [
  'overview',
  'join',
  'locations/invitations',
  'members',
  'financials',
  'royalties/rules',
  'royalties/statements',
  'exports',
];
export default async function Page({ params }: { params: Promise<{ section?: string[] }> }) {
  const route = (await params).section?.join('/') ?? 'overview';
  if (!sections.includes(route)) notFound();
  return <Workspace route={route} />;
}
