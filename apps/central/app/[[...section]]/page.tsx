import { notFound } from 'next/navigation';
import Workspace from '../../components/Workspace';
const sections = [
  'overview',
  'join',
  'locations/invitations',
  'members',
  'financials','performance','funnel','lead-sources','lead-sources/trends','quotes','invoices','reviews','campaigns',
  'royalties/rules',
  'royalties/statements','royalties/source',
  'exports',
];
export default async function Page({ params }: { params: Promise<{ section?: string[] }> }) {
  const route = (await params).section?.join('/') ?? 'overview';
  if (!sections.includes(route)) notFound();
  return <Workspace route={route} />;
}
