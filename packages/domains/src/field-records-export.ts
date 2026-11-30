import PDFDocument from 'pdfkit';
import sharp from 'sharp';
import type { PoolClient } from 'pg';
import {
  fieldParent,
  fieldDecision,
  fieldCommand,
  uuid,
  fail,
  label,
  type FieldScopeContext,
  type FieldRecordContext
} from './field-records-access.ts';
import { listParentChecklists, checklistParent } from './field-records-checklists.ts';
import { listFieldNotes } from './field-records.ts';
import { chemicalReport } from './field-records-chemicals.ts';
import { getFieldChunk, getFieldAsset } from './field-records-media.ts';
import { withFieldImage, readFieldAnnotation } from './field-records-markup.ts';
import type { FieldParent } from '../../contracts/src/field-records.ts';
type FieldAttachment = { name: string; mime: string; base64: string };
export async function authorizeChecklistExport(db: PoolClient, ctx: FieldScopeContext, id: string) {
  const parent = await checklistParent(db, ctx.actor.tenantId, id),
    b = await fieldParent(db, ctx, parent);
  const read = fieldDecision(b, 'OPS073', 'read', 'readFieldChecklists');
  fieldDecision(b, 'OPS077', 'read', 'checklistExport', {
    requiredChecks: [{ kind: 'export', featureId: 'OPS073', targetId: parent.id }],
    nestedChecks: [{ kind: 'export', decision: read }],
    exportTicket: {
      targetId: parent.id,
      requesterId: ctx.actor.memberId,
      expiresAt: new Date(Date.parse(ctx.policy.asOf) + 60000).toISOString()
    }
  });
  return parent;
}
export async function checklistPdf(db: PoolClient, ctx: FieldRecordContext, id: string) {
  const parent = await authorizeChecklistExport(db, ctx, id),
    c = (await listParentChecklists(db, ctx, parent, false)).find((c) => c.id === id);
  if (!c?.savedAt || !c.questions.some((q) => q.value != null))
    fail('CONFLICT', 'Save responses before downloading or sharing a checklist.');
  const doc = new PDFDocument({ size: 'LETTER', margin: 48, info: { Title: c.name } }),
    chunks: Buffer[] = [];
  const result = new Promise<Buffer>((res, rej) => {
    doc.on('data', (b) => chunks.push(b));
    doc.on('end', () => res(Buffer.concat(chunks)));
    doc.on('error', rej);
  });
  doc
    .font('Helvetica-Bold')
    .fontSize(22)
    .text(c.name)
    .moveDown(0.3)
    .font('Helvetica')
    .fontSize(10)
    .fillColor('#55645e')
    .text('Saved ' + c.savedAt + ' · Revision ' + c.revision)
    .moveDown();
  let section = '';
  for (const q of c.questions) {
    if (doc.y > 620) doc.addPage();
    if (section !== q.section) {
      doc.fontSize(14).font('Helvetica-Bold').fillColor('#205941').text(q.section).moveDown(0.4);
      section = q.section;
    }
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#23362e').text(q.prompt).moveDown(0.25);
    doc.font('Helvetica').fontSize(10);
    if (q.value == null) doc.text('Unanswered');
    else if (q.kind === 'signature') {
      const s = q.value as { name: string; strokes: { x: number; y: number }[][] };
      doc.text(s.name);
      if (doc.y > 621) doc.addPage();
      const x = doc.x,
        y = doc.y;
      for (const stroke of s.strokes) {
        doc.moveTo(x + stroke[0].x * 205, y + stroke[0].y * 52);
        for (const p of stroke.slice(1)) doc.lineTo(x + p.x * 205, y + p.y * 52);
        doc.stroke('#22372c');
      }
      doc.y = y + 58;
    } else if (q.kind === 'photo') {
      for (const a of q.assets) {
        const overlay = await readFieldAnnotation(db, ctx, parent, a.id);
        const asset = overlay.renderedId ? await getFieldAsset(db, ctx, parent, overlay.renderedId) : a;
        if (doc.y > 540) doc.addPage();
        const preview = await withFieldImage(db, ctx.actor.tenantId, asset, async (p) => {
          try {
            return await sharp(p)
              .rotate()
              .resize({ width: 900, height: 600, fit: 'inside', withoutEnlargement: true })
              .jpeg()
              .toBuffer();
          } catch {
            return null;
          }
        });
        doc.text(asset.name);
        if (preview) {
          doc.image(preview, doc.x, doc.y, { fit: [260, 125] });
          doc.y += 130;
        }
      }
    } else
      doc.text(
        Array.isArray(q.value)
          ? q.value.join(', ')
          : typeof q.value === 'boolean'
            ? q.value
              ? 'Yes'
              : 'No'
            : String(q.value)
      );
    doc.moveDown(0.7);
  }
  doc.end();
  return result;
}
function csvCell(s: unknown) {
  let text = String(s ?? '');
  if (/^[\s]*[=+@\-\t\r]/.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}
export function treatmentCsv(rows: Awaited<ReturnType<typeof chemicalReport>>) {
  return Buffer.from(
    [
      [
        'Job',
        'Applied at (UTC)',
        'Address',
        'Applicator',
        'License',
        'Jurisdiction',
        'Mixture',
        'Products / registration',
        'Quantity',
        'Unit',
        'Method',
        'Weather',
        'Details'
      ],
      ...rows.map((r) => [
        r.jobNumber,
        r.appliedAt,
        r.address,
        r.treatment.applicator,
        r.treatment.license.number,
        r.treatment.license.jurisdiction,
        r.mixture.name,
        r.mixture.ingredients
          .map(
            (p: { name: string; registrationNumber: string }) => p.name + ' (' + p.registrationNumber + ')'
          )
          .join(', '),
        r.quantity,
        r.unit,
        r.method,
        r.weather,
        r.treatment.details
      ])
    ]
      .map((r) => r.map(csvCell).join(','))
      .join('\r\n') + '\r\n'
  );
}
export async function fieldRecipients(db: PoolClient, ctx: FieldScopeContext, parent: FieldParent, clientProperty?: string|null) {
  const b = await fieldParent(db, ctx, parent);
  if(parent.kind!=='client')await fieldParent(db,ctx,{kind:'client',id:b.clientId});
  return (
    await db.query<{ id: string; name: string; email: string }>(
      `SELECT DISTINCT ON(c.id)c.id,c.display_name name,m.normalized_value email FROM contacts c JOIN contact_methods m ON(m.tenant_id,m.contact_id)=(c.tenant_id,c.id)
 WHERE c.tenant_id=$1 AND c.client_id=$2 AND m.kind='email' AND coalesce((c.communication_preferences->>'emailAllowed')::boolean,true)
 AND (NOT EXISTS(SELECT FROM property_contacts pc WHERE(pc.tenant_id,pc.contact_id)=(c.tenant_id,c.id)) OR EXISTS(SELECT FROM property_contacts pc WHERE(pc.tenant_id,pc.contact_id,pc.property_id)=(c.tenant_id,c.id,$3)))
 AND NOT EXISTS(SELECT FROM channel_suppressions s WHERE s.tenant_id=c.tenant_id AND s.channel='email' AND s.address=m.normalized_value AND s.scope='all' AND s.resumed_at IS NULL)
 ORDER BY c.id,m.is_primary DESC,m.id`,
      [ctx.actor.tenantId, b.clientId, parent.kind==='client' ? clientProperty??null : b.propertyId]
    )
  ).rows;
}
export async function queueFieldShare(
  db: PoolClient,
  ctx: FieldRecordContext,
  input: {
    commandId: string;
    parent: FieldParent;
    kind: 'checklist' | 'note' | 'treatment';
    documentId: string;
    contactId: string;
    message: string;
  }
) {
  const b = await fieldParent(db, ctx, input.parent),
    t = ctx.actor.tenantId,
    doc = uuid(input.documentId);
  if (input.kind === 'note') fieldDecision(b, 'OPS068');
  else if (input.kind === 'checklist') {
    const p = await authorizeChecklistExport(db, ctx, doc);
    if (p.id !== b.parent.id || p.kind !== b.parent.kind) fail('NOT_FOUND', 'Checklist unavailable.');
  } else if (input.kind === 'treatment') fieldDecision(b, 'OPS080', 'read');
  else fail('INVALID_INPUT', 'Choose a document.');
  const recipient = (await fieldRecipients(db, ctx, input.parent)).find(
    (c) => c.id === uuid(input.contactId)
  );
  if (!recipient)
    fail('FORBIDDEN', 'Choose a contact permitted to receive email for this customer and property.');
  return fieldCommand(db, ctx, input.commandId, 'field.share', input, async () => {
    const attachment = (name: string, mime: string, bytes: Buffer): FieldAttachment => ({
      name,
      mime,
      base64: bytes.toString('base64')
    });
    const files: FieldAttachment[] = [];
    let subject = 'Service documentation';
    const body = label(input.message, 10000);
    if (input.kind === 'checklist') {
      files.push(attachment('Service-checklist.pdf', 'application/pdf', await checklistPdf(db, ctx, doc)));
    } else if (input.kind === 'treatment') {
      const rows = await chemicalReport(db, ctx, { id: doc, jobId: input.parent.id });
      if (rows.length !== 1 || rows[0].clientId !== b.clientId || input.parent.kind !== 'job')
        fail('NOT_FOUND', 'Treatment unavailable.');
      subject = 'Treatment record';
      files.push(attachment('Treatment-record.csv', 'text/csv', treatmentCsv(rows)));
    } else {
      const n = (await listFieldNotes(db, ctx, input.parent)).find((n) => n.id === doc);
      if (!n) fail('NOT_FOUND', 'Note unavailable.');
      const assets = [];
      for (const a of n.assets) {
        const marks = await readFieldAnnotation(db, ctx, input.parent, a.id);
        assets.push(marks.renderedId ? await getFieldAsset(db, ctx, input.parent, marks.renderedId) : a);
      }
      if (assets.reduce((sum, a) => sum + a.byteCount, 0) > 10000000)
        fail('INVALID_INPUT', 'Email attachments must total at most 10 MB.');
      subject = 'Service attachments';
      for (const a of assets) {
        const parts = [];
        let len = 0;
        for (let i = 0; len < a.byteCount; i++) {
          const c = await getFieldChunk(db, t, a.id, i);
          if (!c) fail('CONFLICT', 'Attachment data unavailable.');
          parts.push(c);
          len += c.length;
        }
        files.push(attachment(a.name, a.mimeType, Buffer.concat(parts)));
      }
    }
    const result = await db.query(
      `INSERT INTO field_share_deliveries(tenant_id,requested_by,client_id,contact_id,parent_kind,parent_id,kind,document_id,destination,subject,body,attachments) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id,state`,
      [
        t,
        ctx.actor.memberId,
        b.clientId,
        recipient.id,
        input.parent.kind,
        input.parent.id,
        input.kind,
        doc,
        recipient.email,
        subject,
        body,
        JSON.stringify(files)
      ]
    );
    return result.rows[0] as { id: string; state: string };
  });
}
