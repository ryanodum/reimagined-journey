import { InvoiceTaxDetail } from '../../../../../components/TaxSettings';
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  return <InvoiceTaxDetail invoiceId={(await params).id} />;
}
