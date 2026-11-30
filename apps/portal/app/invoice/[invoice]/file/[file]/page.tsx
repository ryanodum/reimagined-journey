import { cookies } from 'next/headers';
export default async function InvoiceFile({ params }: { params: Promise<{ invoice: string; file: string }> }) {
  const { invoice, file } = await params,
    authorized = (await cookies()).has('fsm_client_hub');
  return (
    <main>
      <h1>Invoice attachment</h1>
      {authorized ? (
        <a
          href={'/api/hub/invoiceFile?id=' + encodeURIComponent(invoice) + '&file=' + encodeURIComponent(file)}
        >
          Download attachment
        </a>
      ) : (
        <>
          <p>Sign in to the Client Hub to open the attachment that came with this invoice.</p>
          <a href="/">Sign in to the Client Hub</a>
        </>
      )}
    </main>
  );
}
