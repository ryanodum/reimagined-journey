import type { PoolClient } from 'pg';
export async function customerInvoiceLinks(db: PoolClient, t: string, invoice: string) {
  const rows = (
    await db.query<{ id: string; caption: string }>(
      `SELECT p.id,coalesce(m.caption,p.filename) caption FROM invoice_publications p JOIN invoice_media m ON(m.tenant_id,m.id)=(p.tenant_id,p.media_id) WHERE p.tenant_id=$1 AND p.invoice_id=$2 ORDER BY m.display_order,p.id`,
      [t, invoice]
    )
  ).rows;
  if (!rows.length) return [];
  const origin = new URL(process.env.FSM_HUB_ORIGIN ?? 'http://127.0.0.1:3102');
  if (origin.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(origin.hostname))
    throw Error('A verified Client Hub origin is required.');
  return rows.map((row) => ({
    caption: row.caption,
    href: new URL('/invoice/' + invoice + '/file/' + row.id + '?tenant=' + encodeURIComponent(t), origin).href,
  }));
}
export function drawInvoiceLinks(doc: PDFKit.PDFDocument, links: { caption: string; href: string }[]) {
  if (!links.length) return;
  doc.moveDown().font('Helvetica-Bold').fontSize(11).fillColor('#17251e').text('Invoice attachments');
  for (const file of links) {
    if (doc.y > 680) doc.addPage();
    doc
      .font('Helvetica')
      .fontSize(10)
      .fillColor('#185340')
      .text(file.caption, { link: file.href, underline: true });
  }
  doc.fillColor('#17251e');
}
export type InvoiceSignatureBlock = {
  signer: string;
  when: string;
  strokes: { x: number; y: number }[][];
  revision: number;
  consent: string;
};
export function drawInvoiceSignature(pdf: PDFKit.PDFDocument, s: InvoiceSignatureBlock) {
  if (pdf.y > 480) pdf.addPage();
  pdf
    .moveDown()
    .fillColor('#17251e')
    .font('Helvetica-Bold')
    .fontSize(13)
    .text('Customer signature')
    .moveDown(0.3);
  pdf
    .font('Helvetica')
    .fontSize(10)
    .text(s.consent)
    .text(s.signer + ' · ' + s.when + ' · Invoice revision ' + s.revision);
  const x = pdf.x,
    y = pdf.y + 12;
  pdf.save().rect(x, y, 260, 82).stroke('#dededb').strokeColor('#142c25').lineWidth(1.4);
  for (const stroke of s.strokes) {
    pdf.moveTo(x + stroke[0].x * 260, y + stroke[0].y * 82);
    for (const p of stroke.slice(1)) pdf.lineTo(x + p.x * 260, y + p.y * 82);
    pdf.stroke();
  }
  pdf.restore();
  pdf.y = y + 94;
}
