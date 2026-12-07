import {customerInvoiceLinks,drawInvoiceLinks} from './invoice-pdf-content.ts';
import type { PoolClient } from 'pg';
import PDFDocument from 'pdfkit';
import { formatMinor as money, renderSignedQuotePdf } from './quote-pdf.ts';
import type { PublicQuoteSnapshot } from './quotes-types.ts';
import { quoteBrandSnapshot } from './quote-brand.ts';
import { readBrandLogo } from './brand-logo.ts';

interface DocumentSummary {
  id: string;
  number: string;
  currency: string;
  status: string;
  totalMinor: string | null;
}
interface PublicLine {
  description: string;
  quantity: string | null;
  unitPriceMinor: string | null;
  totalMinor: string | null;
}
interface Snapshot {
  lines: PublicLine[];
  issuedOn?: string;
  dueOn?: string;
  subtotalMinor?: string;
  discountMinor?: string;
  taxMinor?: string;
}
function quoteLines(input: unknown, quantity: boolean, unit: boolean, total: boolean): PublicLine[] {
  if (!input || typeof input !== 'object') return [];
  const doc = input as Record<string, unknown>;
  const raw = doc.lines ?? doc.lineItems;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x) => x && typeof x === 'object' && x.clientVisible !== false && x.internal !== true)
    .map((x) => ({
      description: String(x.description ?? x.name ?? ''),
      quantity: quantity && x.quantity != null ? String(x.quantity) : null,
      unitPriceMinor: unit && x.unitPriceMinor != null ? String(x.unitPriceMinor) : null,
      totalMinor: total && x.totalMinor != null ? String(x.totalMinor) : null
    }));
}
export async function renderHubDocument(
  db: PoolClient,
  t: string,
  client: string,
  contact: string,
  email: string,
  clientName: string,
  kind: 'quote' | 'invoice' | 'receipt',
  doc: DocumentSummary,
  fields: { name: string; value: string | boolean; unit: string | null }[]
): Promise<Buffer> {
  let snapshot: Snapshot = { lines: [] };
  if (kind === 'invoice') {
    const result = await db.query<{ customer_copy: Snapshot; revision:number }>(
      `SELECT p.customer_copy,p.revision FROM portal_invoice_presentations p JOIN invoice_deliveries d
    ON (d.tenant_id,d.invoice_id,d.document_revision)=(p.tenant_id,p.invoice_id,p.revision)
    WHERE p.tenant_id=$1 AND p.invoice_id=$2 AND d.state='sent' AND (d.recipient_ref=$3 OR lower(d.recipient_ref)=$4)
    ORDER BY p.revision DESC LIMIT 1`,
      [t, doc.id, contact, email]
    );
    const signed = (await db.query<{pdf:Buffer}>(`SELECT string_agg(c.content,''::bytea ORDER BY c.position) pdf
      FROM invoice_signatures s JOIN invoice_media m ON(m.tenant_id,m.invoice_id,m.asset_id)=(s.tenant_id,s.invoice_id,s.asset_id)
      JOIN field_asset_chunks c ON(c.tenant_id,c.asset_id)=(m.tenant_id,m.asset_id)
      WHERE s.tenant_id=$1 AND s.invoice_id=$2 AND s.revision=$3 AND m.purpose='signed_pdf'`,
      [t,doc.id,result.rows[0].revision])).rows[0];
    if (signed?.pdf) return signed.pdf;
    snapshot = result.rows[0].customer_copy;
  } else if (kind === 'quote') {
    const result = await db.query(
      `SELECT r.render_input,q.show_quantity,q.show_unit_price,q.show_line_total,a.signed_pdf FROM quotes q JOIN quote_deliveries d
     ON (d.tenant_id,d.quote_id,d.client_id)=(q.tenant_id,q.id,q.client_id) JOIN quote_revisions r
     ON (r.tenant_id,r.quote_id,r.revision)=(d.tenant_id,d.quote_id,d.revision)
     LEFT JOIN quote_acceptances a ON (a.tenant_id,a.quote_id,a.revision)=(r.tenant_id,r.quote_id,r.revision)
     WHERE q.tenant_id=$1 AND q.client_id=$2 AND q.id=$3 AND d.contact_id=$4 AND d.sent_at IS NOT NULL ORDER BY d.revision DESC,d.sent_at DESC LIMIT 1`,
      [t, client, doc.id, contact]
    );
    const v = result.rows[0];
    if (v.signed_pdf) return v.signed_pdf;
    if (v.render_input.brand && Array.isArray(v.render_input.lines)) {
      const quote = v.render_input as PublicQuoteSnapshot;
      return renderSignedQuotePdf(
        db,
        t,
        quote,
        {
          lineIds: quote.lines.filter((x) => x.selected).map((x) => x.id),
          totalMinor: quote.totalMinor,
          depositMinor: quote.depositMinor
        },
        undefined,
        { customerName: clientName, customFields: fields }
      );
    }
    snapshot.lines = quoteLines(v.render_input, v.show_quantity, v.show_unit_price, v.show_line_total);
  } else {
    const p = (
      await db.query(
        `SELECT r.refund_id,coalesce(f.principal_minor,p.principal_minor) AS principal_minor,coalesce(f.tip_minor,p.tip_minor) AS tip_minor FROM payment_receipts r JOIN payments p
     ON (p.tenant_id,p.id)=(r.tenant_id,r.payment_id) LEFT JOIN refunds f ON (f.tenant_id,f.id,f.payment_id)=(r.tenant_id,r.refund_id,r.payment_id) WHERE r.tenant_id=$1 AND r.id=$2 AND p.client_id=$3`,
        [t, doc.id, client]
      )
    ).rows[0];
    snapshot.lines.push({
      description: p.refund_id ? 'Refund' : 'Payment',
      quantity: null,
      unitPriceMinor: null,
      totalMinor: p.principal_minor
    });
    if (BigInt(p.tip_minor) > 0n)
      snapshot.lines.push({
        description: p.refund_id ? 'Refunded tip' : 'Tip',
        quantity: null,
        unitPriceMinor: null,
        totalMinor: p.tip_minor
      });
  }
  const invoiceLinks=kind==='invoice'?await customerInvoiceLinks(db,t,doc.id):[];
  const brand = await quoteBrandSnapshot(db, t);
  const logo = brand.logoAssetId ? await readBrandLogo(db, t, brand.logoAssetId) : null;
  const heading = kind === 'quote' ? brand.terminology : kind[0].toUpperCase() + kind.slice(1);
  return new Promise((resolve, reject) => {
    const pdf = new PDFDocument({
      size: 'LETTER',
      margin: 52,
      bufferPages: true,
      info: { Title: heading + ' ' + doc.number, Author: brand.businessName }
    });
    const chunks: Buffer[] = [];
    pdf.on('data', (b) => chunks.push(Buffer.from(b)));
    pdf.on('end', () => resolve(Buffer.concat(chunks)));
    pdf.on('error', reject);
    pdf.rect(0, 0, 612, 12).fill(/^#[0-9a-fA-F]{6}$/.test(brand.headerColor) ? brand.headerColor : '#184c41');
    if (logo) {
      pdf.image(logo, 52, pdf.y, { fit: [130, 52] });
      pdf.moveDown(4);
    }
    pdf.font('Helvetica-Bold').fontSize(20).fillColor('#15382e').text(brand.businessName);
    if (brand.publicContact) pdf.font('Helvetica').fontSize(10).text(brand.publicContact);
    if (brand.layout === 'envelope') pdf.y = Math.max(pdf.y, 168);
    pdf
      .moveDown()
      .font('Helvetica-Bold')
      .fontSize(17)
      .fillColor('#17251f')
      .text(heading + ' ' + doc.number);
    pdf.font('Helvetica').fontSize(11).text(clientName).text(doc.status.replaceAll('_', ' '));
    if (snapshot.issuedOn) pdf.text('Issued ' + snapshot.issuedOn);
    if (snapshot.dueOn) pdf.text('Due ' + snapshot.dueOn);
    pdf.moveDown();
    for (const line of snapshot.lines) {
      if (pdf.y > 650) pdf.addPage();
      pdf.font('Helvetica-Bold').text(line.description || 'Service');
      const details = [
        line.quantity && 'Quantity ' + line.quantity,
        line.unitPriceMinor && 'Unit price ' + money(line.unitPriceMinor, doc.currency),
        line.totalMinor && money(line.totalMinor, doc.currency)
      ].filter(Boolean);
      if (details.length) pdf.font('Helvetica').text(details.join('    '));
      pdf.moveDown(0.6);
    }
    for (const field of fields) {
      if (pdf.y > 650) pdf.addPage();
      pdf
        .font('Helvetica')
        .text(
          field.name +
            '   ' +
            (typeof field.value === 'boolean' ? (field.value ? 'Yes' : 'No') : field.value) +
            (field.unit ? ' ' + field.unit : '')
        );
    }
    if (pdf.y > 620) pdf.addPage();
    for (const [label, value] of [
      ['Subtotal', snapshot.subtotalMinor],
      ['Discount', snapshot.discountMinor],
      ['Tax', snapshot.taxMinor]
    ] as const) {
      if (value && value !== '0')
        pdf.font('Helvetica').text(label + '   ' + money(value, doc.currency), { align: 'right' });
    }
    if (doc.totalMinor !== null)
      pdf
        .moveDown(0.4)
        .font('Helvetica-Bold')
        .fontSize(14)
        .text('Total   ' + money(doc.totalMinor, doc.currency), { align: 'right' });
    drawInvoiceLinks(pdf,invoiceLinks);
    if (brand.footer) {
      const pages = pdf.bufferedPageRange();
      for (let i = pages.start; i < pages.start + pages.count; i++) {
        pdf.switchToPage(i);
        const margin = pdf.page.margins.bottom;
        pdf.page.margins.bottom = 0;
        pdf
          .font('Helvetica')
          .fontSize(8)
          .fillColor('#525e58')
          .text(brand.footer.replace(/\s+/g, ' '), 52, 739, { width: 490, lineBreak: false, ellipsis: true });
        pdf.page.margins.bottom = margin;
      }
    }
    pdf.end();
  });
}
