import { Requests } from '../../../../components/Requests';
import { requestBucket } from '../../../../lib/request-inbox';
export const metadata = { title: 'Review request' };
export default async function Page({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ bucket?: string | string[] }>;
}) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const bucket = requestBucket(query.bucket);
  return <Requests key={bucket} selectedId={id} bucket={bucket} />;
}
