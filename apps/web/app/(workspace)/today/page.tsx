import { Today } from '../../../components/workspace/Today';
export const metadata = { title: 'Today' };
export default async function TodayPage({ searchParams }: { searchParams: Promise<{ view?: string }> }) {
  return <Today showWork={(await searchParams).view === 'work'} />;
}
