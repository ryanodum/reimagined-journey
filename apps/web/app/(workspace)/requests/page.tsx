import { Requests } from '../../../components/Requests';
import { requestBucket } from '../../../lib/request-inbox';
export const metadata = { title: 'Requests' };
export default async function Page({ searchParams }: { searchParams: Promise<{ bucket?: string | string[] }> }) {
  const bucket = requestBucket((await searchParams).bucket);
  return <Requests key={bucket} bucket={bucket} />;
}
