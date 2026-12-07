import { PaymentResolution } from '../../../../../components/billing/PaymentResolution';
import Link from 'next/link';
export default async function PaymentPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ invoice?: string }>;
}) {
  const { id } = await params,
    { invoice } = await searchParams;
  return (
    <main>
      <Link href="/billing">Billing</Link>
      <h1>Payment details</h1>
      {invoice && <PaymentResolution invoiceId={invoice} paymentId={id} />}
    </main>
  );
}
