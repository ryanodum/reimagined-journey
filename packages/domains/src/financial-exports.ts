import { createHash, randomUUID } from 'node:crypto';
import PDFDocument from 'pdfkit';
import type { PoolClient } from 'pg';
import { financialClientTarget, financialPermission, staffStatement } from './financial-staff.ts';
import { day, bad, lost, financialCommand, id } from './financial-ledger.ts';
import { formatMinor } from './quote-pdf.ts';
import { sendHubNotification } from './client-hub-mail.ts';
import type { WorkContext } from './workforce-access.ts';

export function financePdf(title: string, draw: (doc: PDFKit.PDFDocument) => void): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'LETTER', margin: 48, info: { Title: title } });
    const chunks: Buffer[] = [];
    doc.on('data', (b) => chunks.push(b));
    doc.once('error', reject);
    doc.once('end', () => resolve(Buffer.concat(chunks)));
    draw(doc);
    doc.end();
  });
}
export async function saveFinancePdf(db: PoolClient, c: WorkContext, filename: string, pdf: Buffer) {
  const asset = randomUUID(),
    t = c.actor.tenantId;
  await db.query(
    `INSERT INTO media_assets(tenant_id,id,created_by,storage_key,byte_length,mime_type,display_name,sha256,scan_state)
 VALUES($1,$2,$3,$4,$5,'application/pdf',$6,$7,'ready')`,
    [
      t,
      asset,
      c.actor.memberId,
      'financial-exports/' + asset,
      pdf.length,
      filename,
      createHash('sha256').update(pdf).digest(),
    ]
  );
  await db.query('INSERT INTO finance_export_files(tenant_id,asset_id,pdf) VALUES($1,$2,$3)', [t, asset, pdf]);
  return asset;
}
const statementRecipients = `SELECT c.id,c.display_name AS name,cm.normalized_value AS email FROM contacts c JOIN LATERAL
 (SELECT normalized_value FROM contact_methods cm WHERE(cm.tenant_id,cm.contact_id)=(c.tenant_id,c.id) AND cm.kind='email'
  ORDER BY cm.is_primary DESC,cm.id LIMIT 1) cm ON true
 WHERE c.tenant_id=$1 AND c.client_id=$2 AND c.billing_contact AND coalesce(c.communication_preferences->>'billingEmail','true')<>'false'
 AND NOT EXISTS(SELECT FROM property_contacts pc WHERE(pc.tenant_id,pc.contact_id)=(c.tenant_id,c.id))`;
async function statementAuthority(db: PoolClient, c: WorkContext, clientId: string) {
  const a = await financialClientTarget(db, c, id(clientId));
  const ledger = financialPermission(c, 'FIN-045', a, false);
  const enhanced = {
    ...c,
    policy: {
      ...c.policy,
      evidence: {
        ...c.policy.evidence,
        transition: { expected: 'available', current: 'available', permitted: true },
        exportTicket: {
          targetId: a.id,
          requesterId: c.actor.memberId,
          expiresAt: new Date(Date.parse(c.policy.asOf) + 60000).toISOString(),
        },
        requiredChecks: [{ kind: 'export' as const, featureId: 'FIN-045', targetId: a.id }],
        nestedChecks: [{ kind: 'export' as const, decision: ledger }],
      },
    },
  };
  financialPermission(enhanced, 'FIN-046', a, true);
}
export async function listStatementRecipients(db: PoolClient, c: WorkContext, clientId: string) {
  await statementAuthority(db, c, clientId);
  return (await db.query(statementRecipients + ' ORDER BY c.display_name,c.id', [c.actor.tenantId, clientId]))
    .rows;
}
export async function exportClientStatement(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; clientId: string; currency: string; from: string; to: string; contactId?: string }
) {
  const t = c.actor.tenantId,
    from = day(i.from),
    to = day(i.to);
  if (to < from || !/^\w{3}$/.test(i.currency))
    return bad('The statement requires a valid period and currency.');
  await statementAuthority(db, c, i.clientId);
  const recipient = i.contactId
    ? (await db.query(statementRecipients + ' AND c.id=$3', [t, i.clientId, id(i.contactId)])).rows[0]
    : null;
  if (i.contactId && !recipient) return lost('Eligible billing contact unavailable.');
  const result = await financialCommand(db, c, 'statement.export', i, async () => {
    const statement = await staffStatement(db, c, i.clientId, i.currency);
    const opening = statement.lines.filter((l) => l.date < from).at(-1)?.balanceMinor ?? '0';
    const lines = statement.lines.filter((l) => l.date >= from && l.date <= to);
    const closing = lines.at(-1)?.balanceMinor ?? opening;
    const account = (
      await db.query(
        'SELECT c.display_name AS customer,t.display_name AS company FROM clients c JOIN tenants t ON t.id=c.tenant_id WHERE c.tenant_id=$1 AND c.id=$2',
        [t, i.clientId]
      )
    ).rows[0];
    const name = 'Statement-' + from + '-to-' + to + '.pdf';
    const pdf = await financePdf('Customer statement', (doc) => {
      doc.font('Helvetica-Bold').fontSize(16).fillColor('#255242').text(account.company).moveDown();
      doc
        .fontSize(22)
        .fillColor('#17251e')
        .text('Customer statement')
        .moveDown(0.4)
        .font('Helvetica')
        .fontSize(12)
        .text(account.customer);
      doc
        .fontSize(10)
        .text(from + ' to ' + to + '  ·  ' + i.currency)
        .moveDown()
        .font('Helvetica-Bold')
        .text('Opening balance  ' + formatMinor(opening, i.currency))
        .moveDown();
      for (const l of lines) {
        if (doc.y > 660) doc.addPage();
        doc
          .font('Helvetica-Bold')
          .fontSize(10)
          .text(
            l.date +
              '   ' +
              formatMinor(l.changeMinor, i.currency) +
              '   ·   Balance ' +
              formatMinor(l.balanceMinor, i.currency)
          );
        doc
          .font('Helvetica')
          .text(l.memo || l.event)
          .moveDown(0.4);
      }
      doc
        .moveDown()
        .font('Helvetica-Bold')
        .fontSize(14)
        .text('Closing balance  ' + formatMinor(closing, i.currency));
    });
    const asset = await saveFinancePdf(db, c, name, pdf);
    const snap = (
      await db.query(
        `INSERT INTO statement_exports(tenant_id,period_from,period_to,kind,client_id,requested_by,layout,asset_id,as_of)
   VALUES($1,$2,$3,'client_statement',$4,$5,$6,$7,statement_timestamp()) RETURNING id`,
        [
          t,
          from,
          to,
          i.clientId,
          c.actor.memberId,
          JSON.stringify({
            openingMinor: opening,
            closingMinor: closing,
            currency: i.currency,
            lines,
            contactId: i.contactId,
          }),
          asset,
        ]
      )
    ).rows[0];
    if (recipient)
      await sendHubNotification(db, t, recipient.id, {
        recipient: recipient.email,
        subject: account.company + ' · Customer statement',
        body: 'Your customer statement for ' + from + ' to ' + to + ' is attached.',
        attachments: [{ filename: name, content: pdf.toString('base64') }],
      });
    return {
      id: snap.id,
      assetId: asset,
      filename: name,
      openingMinor: opening,
      closingMinor: closing,
      recipient: recipient?.email ?? null,
    };
  });
  const f = (
    await db.query<{ pdf: Buffer }>('SELECT pdf FROM finance_export_files WHERE tenant_id=$1 AND asset_id=$2', [
      t,
      result.assetId,
    ])
  ).rows[0];
  return { ...result, pdf: f.pdf.toString('base64') };
}
