import PDFDocument from 'pdfkit';
import { drawSignaturePath, formatMinor } from './quote-pdf.ts';

interface PurchaseOrder {
  number: string;
  currency: string;
  vendorName: string;
  locationName: string;
  notes?: string;
  expectedOn?: string;
  lines: { name: string; quantity: string; unitCostMinor: string }[];
}
interface ChangeOrder {
  number: string;
  currency: string;
  title: string;
  scopeSummary: string;
  status: string;
  totalDeltaMinor: string;
  approvedByName?: string;
  signatureSvgPath?: string;
  lines: { action: string; description: string; quantity: string; unitPriceMinor: string }[];
}
function document(title: string, paragraphs: string[], signatureSvgPath?: string) {
  return new Promise<Buffer>((resolve, reject) => {
    const pdf = new PDFDocument({ size: 'LETTER', margin: 52, info: { Title: title } });
    const chunks: Buffer[] = [];
    pdf.on('data', (chunk) => chunks.push(chunk));
    pdf.on('end', () => resolve(Buffer.concat(chunks)));
    pdf.on('error', reject);
    pdf.fontSize(20).text(title).moveDown();
    for (const text of paragraphs.filter(Boolean)) pdf.fontSize(12).text(text).moveDown(0.5);
    if (signatureSvgPath) {
      if (pdf.y + 90 > pdf.page.height - pdf.page.margins.bottom) pdf.addPage();
      drawSignaturePath(pdf, signatureSvgPath);
    }
    pdf.end();
  });
}
export function renderPurchaseOrderPdf(o: PurchaseOrder) {
  return document('Purchase order ' + o.number, [
    'Vendor: ' + o.vendorName,
    'Deliver to: ' + o.locationName,
    o.expectedOn ? 'Expected on ' + o.expectedOn : '',
    o.notes ?? '',
    ...o.lines.map((l) => l.name + '   ' + l.quantity + ' × ' + formatMinor(l.unitCostMinor, o.currency)),
  ]);
}
export function renderChangeOrderPdf(o: ChangeOrder) {
  return document('Change order ' + o.number, [
    o.title,
    o.scopeSummary,
    'Status: ' + o.status,
    ...o.lines.map(
      (l) =>
        l.action +
        ' — ' +
        l.description +
        '   ' +
        l.quantity +
        ' × ' +
        formatMinor(l.unitPriceMinor, o.currency),
    ),
    'Total scope change: ' + formatMinor(o.totalDeltaMinor, o.currency),
    o.approvedByName ? 'Approved by ' + o.approvedByName : '',
  ], o.signatureSvgPath);
}
