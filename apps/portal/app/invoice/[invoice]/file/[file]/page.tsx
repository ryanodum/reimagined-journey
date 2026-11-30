import { notFound } from 'next/navigation';
import { InvoiceFileLanding } from '../../../../../components/InvoiceFileLanding';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export default async function InvoiceFile({
  params,
  searchParams,
}: {
  params: Promise<{ invoice: string; file: string }>;
  searchParams: Promise<{ tenant?: string | string[] }>;
}) {
  const { invoice, file } = await params;
  const { tenant } = await searchParams;
  if (!uuid.test(invoice) || !uuid.test(file)) notFound();
  return (
    <InvoiceFileLanding
      invoice={invoice}
      file={file}
      tenant={typeof tenant === 'string' && uuid.test(tenant) ? tenant : undefined}
    />
  );
}
