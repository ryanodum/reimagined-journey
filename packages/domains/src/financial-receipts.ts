import { recordedPaymentMethods } from '../../contracts/src/recorded-payments.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import PDFDocument from 'pdfkit';
import { id, lost } from './financial-ledger.ts';
import { formatMinor } from './quote-pdf.ts';

interface ReceiptCopy {
  receiptNumber: string;
  kind: 'Payment receipt' | 'Refund receipt';
  business: string;
  customer: string;
  currency: string;
  receivedOn: string;
  method: string;
  principalMinor: string;
  tipMinor: string;
  totalMinor: string;
  invoices: { number: string; amountMinor: string }[];
}
function render(copy: ReceiptCopy): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const pdf = new PDFDocument({
      size: 'LETTER',
      margin: 52,
      info: { Title: copy.kind + ' ' + copy.receiptNumber, Author: copy.business },
    });
    const pages: Buffer[] = [];
    pdf.on('data', (chunk) => pages.push(chunk));
    pdf.on('error', reject);
    pdf.on('end', () => resolve(Buffer.concat(pages)));
    pdf.fillColor('#255242').font('Helvetica-Bold').fontSize(17).text(copy.business);
    pdf.moveDown().fillColor('#17251e').fontSize(23).text(copy.kind);
    pdf
      .moveDown(0.3)
      .font('Helvetica')
      .fontSize(10)
      .text(copy.receiptNumber + '   ·   ' + copy.receivedOn);
    pdf.moveDown().fontSize(12).text(copy.customer);
    const labels: Record<string, string> = {
      card: 'Card',
      autopay: 'Automatic payment',
      ...recordedPaymentMethods,
      tap: 'Tap to Pay',
      reader: 'Card reader',
      ach: 'Bank debit',
      apple_pay: 'Apple Pay',
      google_pay: 'Google Pay',
    };
    pdf
      .moveDown()
      .fontSize(11)
      .text('Payment method   ' + (labels[copy.method] ?? 'Payment'));
    for (const x of copy.invoices) {
      if (pdf.y > 660) pdf.addPage();
      pdf.text('Invoice ' + x.number + '   ' + formatMinor(x.amountMinor, copy.currency));
    }
    pdf
      .moveDown()
      .text(
        (copy.kind === 'Payment receipt' ? 'Payment' : 'Refunded amount') +
          '   ' +
          formatMinor(copy.principalMinor, copy.currency)
      );
    pdf.text('Tip   ' + formatMinor(copy.tipMinor, copy.currency));
    pdf
      .moveDown(0.5)
      .font('Helvetica-Bold')
      .fontSize(14)
      .text(
        (copy.kind === 'Payment receipt' ? 'Total received' : 'Total refunded') +
          '   ' +
          formatMinor(copy.totalMinor, copy.currency)
      );
    pdf.end();
  });
}
export async function storePaymentReceipt(
  db: PoolClient,
  t: string,
  paymentId: string,
  refundId?: string | null
): Promise<{ receiptId: string; assetId: string }> {
  const key = id(paymentId),
    refund = refundId ? id(refundId) : null;
  const payment = (
    await db.query(
      `SELECT p.*,c.display_name customer,ten.display_name business,to_char(p.received_at AT TIME ZONE ten.timezone,'YYYY-MM-DD') date,
 j.created_by AS actor FROM payments p JOIN journal_entries j ON(j.tenant_id,j.id)=(p.tenant_id,p.posted_entry_id) JOIN tenants ten ON ten.id=p.tenant_id
 JOIN clients c ON(c.tenant_id,c.id)=(p.tenant_id,p.client_id) WHERE p.tenant_id=$1 AND p.id=$2 AND p.tenant_id=fsm.tenant_id() AND j.posted FOR UPDATE OF p`,
      [t, key]
    )
  ).rows[0];
  if (!payment) return lost('Settled payment unavailable.');
  const old = (
    await db.query<{ receiptId: string; assetId: string }>(
      'SELECT receipt_id AS "receiptId",asset_id AS "assetId" FROM financial_receipt_files WHERE tenant_id=$1 AND payment_id=$2 AND refund_id IS NOT DISTINCT FROM $3',
      [t, key, refund]
    )
  ).rows[0];
  if (old) return old;
  const r = refund
    ? (
        await db.query(
          `SELECT f.allocation_id,f.principal_minor,f.tip_minor,f.fee_returned_minor,to_char(j.effective_on,'YYYY-MM-DD') effective_on FROM refunds f JOIN journal_entries j ON(j.tenant_id,j.id)=(f.tenant_id,f.entry_id)
 WHERE f.tenant_id=$1 AND f.payment_id=$2 AND f.id=$3 AND f.state='settled' AND j.posted`,
          [t, key, refund]
        )
      ).rows[0]
    : null;
  if (refund && !r) return lost('Settled refund unavailable.');
  const invoices = (
    await db.query<{ number: string; amountMinor: string }>(
      `SELECT i.number,coalesce($4::bigint,a.amount_minor)::text AS "amountMinor" FROM payment_allocations a JOIN invoices i ON(i.tenant_id,i.id)=(a.tenant_id,a.invoice_id)
 WHERE a.tenant_id=$1 AND a.payment_id=$2 AND ($3::uuid IS NULL OR a.id=$3) ORDER BY i.number`,
      [t, key, r?.allocation_id ?? null, r?.principal_minor ?? null]
    )
  ).rows;
  const principal = BigInt(r?.principal_minor ?? payment.principal_minor),
    tip = BigInt(r?.tip_minor ?? payment.tip_minor),
    receiptId = randomUUID(),
    assetId = randomUUID();
  const copy: ReceiptCopy = {
    receiptNumber: 'R-' + receiptId.slice(0, 13).toUpperCase(),
    kind: r ? 'Refund receipt' : 'Payment receipt',
    business: payment.business,
    customer: payment.customer,
    currency: payment.currency,
    receivedOn: r ? r.effective_on : payment.date,
    method: payment.method,
    principalMinor: principal.toString(),
    tipMinor: tip.toString(),
    totalMinor: (principal + tip).toString(),
    invoices: r && !r.allocation_id ? [] : invoices,
  };
  const pdf = await render(copy);
  await db.query(
    `INSERT INTO media_assets(tenant_id,id,created_by,storage_key,byte_length,mime_type,display_name,sha256,scan_state)
 VALUES($1,$2,$3,$4,$5,'application/pdf',$6,$7,'ready')`,
    [
      t,
      assetId,
      payment.actor,
      'financial-receipts/' + receiptId,
      pdf.byteLength,
      copy.receiptNumber + '.pdf',
      createHash('sha256').update(pdf).digest(),
    ]
  );
  await db.query(
    'INSERT INTO payment_receipts(tenant_id,id,payment_id,refund_id,asset_id) VALUES($1,$2,$3,$4,$5)',
    [t, receiptId, key, refund, assetId]
  );
  await db.query(
    'INSERT INTO financial_receipt_files(tenant_id,receipt_id,asset_id,payment_id,refund_id,customer_copy,processor_fee_minor,pdf) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
    [
      t,
      receiptId,
      assetId,
      key,
      refund,
      JSON.stringify(copy),
      r?.fee_returned_minor ?? payment.fee_minor,
      pdf,
    ]
  );
  // Only publish a combined receipt when the contact can see all its underlying properties and invoices.
  await db.query(
    `INSERT INTO financial_receipt_recipients(tenant_id,receipt_id,contact_id)
 SELECT $1,$2,c.id FROM contacts c WHERE c.tenant_id=$1 AND c.client_id=$4
 AND fsm.receipt_contact_scope($1,$3,c.id) ON CONFLICT DO NOTHING`,
    [t, receiptId, key, payment.client_id]
  );
  return { receiptId, assetId };
}
