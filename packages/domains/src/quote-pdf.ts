import PDFDocument from 'pdfkit';
import type { PoolClient } from 'pg';
import type { PublicQuoteSnapshot } from './quotes-types.ts';
import { readBrandLogo } from './brand-logo.ts';

export interface QuoteSelection {
  lineIds: string[];
  totalMinor: string;
  depositMinor: string | null;
}
export interface QuoteSignature {
  signer: string;
  signedAt: string;
  method: 'typed' | 'drawn' | 'manual';
  svgPath?: string;
}
export function formatMinor(value: string, currency: string) {
  const m = /^(-?)([0-9]+)(?:\.([0-9]+))?$/.exec(value);
  if (!m) return '';
  const places =
    new Intl.NumberFormat('en-US', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ??
    2;
  const scale = 10n ** BigInt(places),
    minor = BigInt(m[2]),
    fraction = (m[3] ?? '').replace(/0+$/, '');
  const decimals = (places ? (minor % scale).toString().padStart(places, '0') : '') + fraction;
  return m[1] + currency + ' ' + (minor / scale).toLocaleString('en-US') + (decimals ? '.' + decimals : '');
}
export async function renderSignedQuotePdf(
  db: PoolClient,
  t: string,
  snapshot: PublicQuoteSnapshot,
  selection: QuoteSelection,
  signature?: QuoteSignature,
  extra: {
    customerName?: string;
    customFields?: { name: string; value: string | boolean; unit: string | null }[];
  } = {}
): Promise<Buffer> {
  const b = snapshot.brand,
    logo = b.logoAssetId ? await readBrandLogo(db, t, b.logoAssetId) : null;
  const label = b.terminology === 'Estimate' ? 'Estimate' : 'Quote',
    color = /^#[0-9A-Fa-f]{6}$/.test(b.headerColor) ? b.headerColor : '#184c41';
  const chosen = new Set(selection.lineIds);
  const assetIds = new Set(snapshot.sections.filter((s) => s.kind === 'gallery').flatMap((s) => s.assetIds));
  for (const line of snapshot.lines)
    if (line.imageId && (!signature || chosen.has(line.id))) assetIds.add(line.imageId);
  const photos = new Map<string, Buffer>();
  if (assetIds.size) {
    const previews = await db.query(
      `SELECT c.id,c.preview FROM quote_asset_content c JOIN media_assets m USING(tenant_id,id)
      WHERE c.tenant_id=$1 AND c.id=ANY($3::uuid[]) AND c.preview IS NOT NULL AND m.scan_state='ready'
      AND EXISTS(SELECT FROM quote_asset_links l WHERE l.tenant_id=c.tenant_id AND l.asset_id=c.id AND l.quote_id=$2)`,
      [t, snapshot.id, [...assetIds]],
    );
    for (const p of previews.rows) photos.set(p.id, p.preview);
  }
  return new Promise((resolve, reject) => {
    const pdf = new PDFDocument({
      size: 'LETTER',
      margins: { top: 55, bottom: 68, left: 52, right: 52 },
      bufferPages: true,
      info: { Title: label + ' ' + snapshot.number, Author: b.businessName }
    });
    const chunks: Buffer[] = [];
    pdf.on('data', (v) => chunks.push(Buffer.from(v)));
    pdf.on('end', () => resolve(Buffer.concat(chunks)));
    pdf.on('error', reject);
    const space = (height = 55) => {
      if (pdf.y + height > 690) pdf.addPage();
    };
    const paragraph = (str: string, size = 11, bold = false) => {
      pdf
        .font(bold ? 'Helvetica-Bold' : 'Helvetica')
        .fontSize(size)
        .fillColor('#202c28')
        .text(str, { width: 500 });
    };
    pdf.rect(0, 0, 612, 12).fill(color);
    if (logo) {
      pdf.image(logo, 52, 40, { fit: [150, 48] });
      pdf.y = 98;
    }
    paragraph(b.businessName, 18, true);
    if (b.publicContact) paragraph(b.publicContact, 10);
    if (b.layout === 'envelope') pdf.y = Math.max(pdf.y, 168);
    const recipient = snapshot.postalRecipient?.name ?? extra.customerName;
    if (recipient) paragraph(recipient, 11);
    if (b.layout === 'envelope')
      for (const line of snapshot.postalRecipient?.lines ?? []) paragraph(line, 10);
    pdf
      .moveDown()
      .font('Helvetica-Bold')
      .fontSize(22)
      .fillColor(color)
      .text(label + ' ' + snapshot.number)
      .moveDown(0.5);
    const photo = (id: string, w: number, h: number) => {
      const bytes = photos.get(id);
      if (bytes) {
        space(h + 8);
        const y = pdf.y;
        pdf.image(bytes, 52, y, { fit: [w, h] });
        pdf.y = y + h + 8;
      }
    };
    if (snapshot.expiresOn) paragraph('Valid until ' + snapshot.expiresOn);
    if (snapshot.clientMessage) {
      paragraph(snapshot.clientMessage);
      pdf.moveDown();
    }
    for (const section of snapshot.sections) {
      if (section.kind === 'gallery') {
        if (section.title) paragraph(section.title, 14, true);
        for (const id of section.assetIds) photo(id, 470, 190);
      }
      if ((section.kind === 'intro' || section.kind === 'text') && (section.title || section.body)) {
        space();
        if (section.title) paragraph(section.title, 14, true);
        if (section.body) paragraph(section.body);
        pdf.moveDown();
      }
    }
    const tiers = snapshot.options ?? [];
    for (let offset=0;offset<tiers.length;offset+=3) {
      space(120);
      const y=pdf.y;
      for (const [column,o] of tiers.slice(offset,offset+3).entries()) {
        const x=52+column*170;
        pdf.font('Helvetica-Bold').fontSize(12).text(o.name+(signature && snapshot.selectedOptionId===o.id?' (approved)':''),x,y,{width:158,height:30});
        pdf.font('Helvetica').fontSize(10).text(o.summary ?? '',x,y+32,{width:158,height:46,ellipsis:true});
        if(snapshot.showTotal && o.totalMinor) pdf.text(formatMinor(o.totalMinor,snapshot.currency),x,y+82,{width:158});
      }
      pdf.x=52; pdf.y=y+108;
    }
    for (const line of snapshot.lines) {
      if(line.optionId && signature && !chosen.has(line.id)) continue;
      if (line.optional && !chosen.has(line.id) && signature) continue;
      space();
      paragraph(
        (line.optionId ? (tiers.find(o=>o.id===line.optionId)?.name ?? '')+' - ' : '') + line.name + (line.optional ? (chosen.has(line.id) ? ' (selected option)' : ' (optional)') : ''),
        12,
        true
      );
      if (line.imageId) photo(line.imageId, 110, 75);
      if (line.description && line.description !== line.name) paragraph(line.description, 10);
      const details = [
        snapshot.showQuantity ? 'Quantity ' + line.quantity : null,
        snapshot.showUnitPrice ? 'Unit price ' + formatMinor(line.unitPriceMinor, snapshot.currency) : null,
        snapshot.showLineTotal ? 'Line total ' + formatMinor(line.totalMinor, snapshot.currency) : null
      ].filter(Boolean);
      if (details.length) paragraph(details.join('    '), 10);
      pdf.moveDown(0.65);
    }
    for (const field of extra.customFields ?? []) {
      space(34);
      paragraph(
        field.name +
          '   ' +
          (typeof field.value === 'boolean' ? (field.value ? 'Yes' : 'No') : field.value) +
          (field.unit ? ' ' + field.unit : '')
      );
    }
    if (snapshot.showTotal) {
      space(78);
      paragraph('Total   ' + formatMinor(selection.totalMinor, snapshot.currency), 15, true);
      if (snapshot.installmentTerms?.length) {
        paragraph('Payment schedule', 12, true);
        for (const stage of snapshot.installmentTerms)
          paragraph(stage.label + ' · ' + (stage.kind==='fixed' ? formatMinor(stage.amountMinor!,snapshot.currency) :
            stage.kind==='percentage' ? String(stage.basisPoints!/100)+'%' : 'Remaining balance') + (stage.dueOn ? ' · '+stage.dueOn : ''));
      }
      if (selection.depositMinor && selection.depositMinor !== '0')
        paragraph('Deposit   ' + formatMinor(selection.depositMinor, snapshot.currency));
      pdf.moveDown();
    }
    if (snapshot.terms) {
      space();
      paragraph('Terms', 13, true);
      paragraph(snapshot.terms, 10);
    }
    if (signature) {
      space(146);
      pdf.moveDown();
      paragraph('Approval', 14, true);
      paragraph(signature.signer + ' · ' + signature.method + ' signature · ' + signature.signedAt, 10);
      if (signature.method === 'drawn' && signature.svgPath) {
        // Coordinates come from the bounded on-site/portal signature capture. Restrict
        // the PDF path parser to straight pen segments inside the signature canvas.
        if (signature.svgPath.length > 240000 || !/^[MLml0-9.,\s-]+$/.test(signature.svgPath))
          throw new Error('Invalid signature path');
        const bounds = signature.svgPath.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
        if (bounds.some((n) => !Number.isFinite(n) || Math.abs(n) > 2000))
          throw new Error('Invalid signature bounds');
        const maxX = Math.max(1, ...bounds.filter((_, i) => i % 2 === 0)),
          maxY = Math.max(1, ...bounds.filter((_, i) => i % 2 === 1));
        const scale = Math.min(400 / maxX, 80 / maxY);
        pdf
          .save()
          .translate(52, pdf.y + 6)
          .scale(scale)
          .path(signature.svgPath)
          .lineWidth(1.5 / scale)
          .stroke('#202c28')
          .restore();
      }
    }
    const { start, count } = pdf.bufferedPageRange();
    for (let page = start; page < start + count; page++) {
      pdf.switchToPage(page);
      const original = pdf.page.margins.bottom;
      pdf.page.margins.bottom = 0;
      if (b.footer)
        pdf
          .font('Helvetica')
          .fontSize(8)
          .fillColor('#525e58')
          .text(b.footer.replace(/\s+/g, ' '), 52, 739, { width: 440, lineBreak: false, ellipsis: true });
      pdf
        .font('Helvetica')
        .fontSize(8)
        .text(String(page - start + 1) + ' / ' + count, 510, 739, {
          width: 52,
          align: 'right',
          lineBreak: false
        });
      pdf.page.margins.bottom = original;
    }
    pdf.end();
  });
}
