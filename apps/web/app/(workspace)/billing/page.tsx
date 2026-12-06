import Billing from '../../../components/billing/Billing';

export default async function BillingPage({
  searchParams,
}: {
  searchParams: Promise<{ invoice?: string; invoiceId?: string; search?: string; status?: string }>;
}) {
  const p = await searchParams;
  const invoice = p.invoice ?? p.invoiceId;
  const allowed = ['all', 'draft', 'issued', 'partially paid', 'past due', 'paid', 'written_off', 'void'];
  return (
    <Billing
      initial={{
        invoice: typeof invoice === 'string' ? invoice : '',
        search: typeof p.search === 'string' ? p.search : '',
        status: typeof p.status === 'string' && allowed.includes(p.status) ? p.status : 'all',
      }}
    />
  );
}
