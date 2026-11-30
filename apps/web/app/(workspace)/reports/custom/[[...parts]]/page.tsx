import CustomReports from '../../../../../components/CustomReports';
import { notFound } from 'next/navigation';
export default async function CustomPage({ params }: { params: Promise<{ parts?: string[] }> }) {
  const parts = (await params).parts ?? [];
  if (parts[0] === 'new' && parts.length === 1) return <CustomReports />;
  if (
    parts.length > 2 ||
    (parts[1] && parts[1] !== 'results') ||
    (parts[0] && !/^[a-f0-9-]{36}$/i.test(parts[0]))
  )
    notFound();
  return <CustomReports reportId={parts[0]} published={parts[1] === 'results'} />;
}
