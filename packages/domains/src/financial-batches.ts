import {resolveInvoiceTerms} from './invoice-terms.ts';
import {isRecordedPaymentMethod} from '../../contracts/src/recorded-payments.ts';
import {customerInvoiceLinks,drawInvoiceLinks,drawInvoiceSignature,type InvoiceSignatureBlock} from './invoice-pdf-content.ts';
import {documentReplyRoute} from './service-notices.ts';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { financialPermission, financialInvoiceTarget } from './financial-staff.ts';
import {
  issueInvoiceDocument,
  priceInvoice,
  postInvoiceDraft,
  readInvoiceMoney,
  type IssueInput,
} from './financial-invoices.ts';
import { projectLines } from './financial-progress.ts';
import { jobTarget, type JobContext } from './jobs-access.ts';
import { completeJobVisit } from './jobs-visits.ts';
import { financePdf, saveFinancePdf } from './financial-exports.ts';
import {
  financialCommand,
  financeTenant,
  bad,
  lost,
  conflict,
  day,
  id,
  note,
  money,
  postJournal,
  emitMoneyEvent,
} from './financial-ledger.ts';
import type { WorkContext } from './workforce-access.ts';
import { WorkError } from './workforce-access.ts';
import { sendHubNotification } from './client-hub-mail.ts';
import { formatMinor } from './quote-pdf.ts';
import { storePaymentReceipt } from './financial-receipts.ts';
import { updateInvoicePaid } from './financial-payments.ts';

function keys(values: string[], max = 100) {
  if (!Array.isArray(values) || !values.length || values.length > max || new Set(values).size !== values.length)
    return bad('Select between one and ' + max + ' distinct records.');
  return values.map(id).sort();
}
export async function billingBatchWorkspace(db: PoolClient, c: WorkContext) {
  const t = c.actor.tenantId;
  const rows = (
    await db.query(
      `SELECT r.id,r.job_id AS "jobId",j.job_number::text AS number,j.title,j.client_id AS "clientId",cl.display_name AS customer,
  to_char(r.due_at AT TIME ZONE a.timezone,'YYYY-MM-DD') AS "dueOn",
  coalesce((SELECT jsonb_agg(jsonb_build_object('id',v.id,'version',s.version,'title',s.title) ORDER BY s.local_day,v.id)
   FROM visits v JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
   WHERE(v.tenant_id,v.job_id)=(j.tenant_id,j.id) AND v.completed_at IS NULL AND s.state='open'),'[]') visits
  FROM billing_reminders r JOIN jobs j ON(j.tenant_id,j.id)=(r.tenant_id,r.job_id) JOIN clients cl ON(cl.tenant_id,cl.id)=(j.tenant_id,j.client_id) JOIN tenants a ON a.id=r.tenant_id
  WHERE r.tenant_id=$1 AND r.invoice_id IS NULL AND r.dismissed_at IS NULL AND r.due_at<=statement_timestamp() AND j.kind='one_off' AND j.status<>'archived'
  AND NOT EXISTS(SELECT FROM progress_contracts x WHERE(x.tenant_id,x.job_id)=(r.tenant_id,j.id))
  AND NOT EXISTS(SELECT FROM invoice_sources src JOIN invoices inv ON(inv.tenant_id,inv.id)=(src.tenant_id,src.invoice_id) WHERE(src.tenant_id,src.job_id)=(r.tenant_id,j.id) AND inv.state NOT IN('reverted','void'))
  ORDER BY r.due_at,j.job_number LIMIT 500`,
      [t]
    )
  ).rows;
  const reminders = [],
    invoices = [];
  for (const r of rows) {
    try {
      financialPermission(c, 'FIN-031', await jobTarget(db, t, r.jobId), false);
      reminders.push(r);
    } catch (e) {
      if (!(e instanceof WorkError)) throw e;
    }
  }
  for (const r of (
    await db.query(
      "SELECT id,client_id FROM invoices WHERE tenant_id=$1 AND state IN('draft','issued','paid') ORDER BY issued_on DESC,number LIMIT 500",
      [t]
    )
  ).rows) {
    try {
      financialPermission(c, 'FIN-037', await financialInvoiceTarget(db, c, r.id), false);
      const s = await readInvoiceMoney(db, t, r.id);
      invoices.push(s);
    } catch (e) {
      if (!(e instanceof WorkError)) throw e;
    }
  }
  return { reminders, invoices };
}
interface Prepare {
  commandId: string;
  reminderIds: string[];
  consolidate: boolean;
  issuedOn: string;
  dueOn?: string;
  completeVisits?: { id: string; version: number }[];
  acceptWarnings?: boolean;
}
export async function prepareInvoiceBatch(db: PoolClient, c: JobContext, i: Prepare) {
  const t = c.actor.tenantId,
    requested = keys(i.reminderIds),
    issued = day(i.issuedOn),
    due = i.dueOn ? day(i.dueOn) : null;
  if (due && due < issued) return bad('Due date precedes invoice date.');
  await financeTenant(db, t);
  const rows = (
    await db.query(
      `SELECT r.id,r.invoice_id,r.dismissed_at,r.due_at,j.id job,j.client_id,j.property_id,j.currency,j.kind,j.status
  FROM billing_reminders r JOIN jobs j ON(j.tenant_id,j.id)=(r.tenant_id,r.job_id) WHERE r.tenant_id=$1 AND r.id=ANY($2::uuid[]) ORDER BY j.id FOR UPDATE OF r,j`,
      [t, requested]
    )
  ).rows;
  if (rows.length !== requested.length) return lost('Selected invoice reminders unavailable.');
  for (const r of rows) {
    const target = await jobTarget(db, t, r.job);
    financialPermission(c, 'FIN-032', target, true);
    if (i.consolidate) financialPermission(c, 'FIN-029', target, true);
  }
  return financialCommand(db, c, 'batch.prepare', i, async () => {
    if (
      rows.some((r) => r.invoice_id || r.dismissed_at || r.kind !== 'one_off' || r.status === 'archived') ||
      new Set(rows.map((r) => r.job)).size !== rows.length
    )
      return conflict('A selected job is no longer ready for billing.');
    if (
      (
        await db.query(
          `SELECT FROM billing_reminders WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND due_at>statement_timestamp()
   UNION ALL SELECT FROM progress_contracts WHERE tenant_id=$1 AND job_id=ANY($3::uuid[])
   UNION ALL SELECT FROM invoice_sources s JOIN invoices n ON(n.tenant_id,n.id)=(s.tenant_id,s.invoice_id) WHERE s.tenant_id=$1 AND s.job_id=ANY($3::uuid[]) AND n.state NOT IN('reverted','void')`,
          [t, requested, rows.map((r) => r.job)]
        )
      ).rowCount
    )
      return conflict('Selected work is scheduled for later or has already been billed.');
    if (
      i.consolidate &&
      (rows.length < 2 || new Set(rows.map((r) => r.client_id + ' ' + r.currency)).size !== 1)
    )
      return conflict('Consolidation requires at least two jobs for one customer and currency.');
    const visits = i.completeVisits ?? [];
    if (visits.length) {
      const confirmed = keys(
        visits.map((v) => v.id),
        500
      );
      const eligible = (
        await db.query(
          'SELECT id FROM visits WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND job_id=ANY($3::uuid[]) AND completed_at IS NULL',
          [t, confirmed, rows.map((r) => r.job)]
        )
      ).rows;
      if (eligible.length !== confirmed.length)
        return conflict('Only incomplete visits on selected jobs can be confirmed.');
      for (const v of visits)
        await completeJobVisit(db, c, {
          requestId: randomUUID(),
          visitId: v.id,
          expectedVersion: v.version,
          acceptWarnings: i.acceptWarnings === true,
        });
    }
    const terms = [];
    for (const r of rows) {
      const resolved=await resolveInvoiceTerms(db,t,r.client_id,issued,null,due);
      const doc: IssueInput = {
        tenantId: t,
        clientId: r.client_id,
        propertyId: r.property_id,
        jobId: r.job,
        memberId: c.actor.memberId,
        currency: r.currency,
        issuedOn: issued,
        dueOn: resolved.dueOn,appliedTerm:{id:resolved.termId,label:resolved.label},
        lines: await projectLines(db, t, r.job),
        sourceKey: 'reminder/' + r.id,
        draftOnly: true,
      };
      terms.push({ reminder: r.id, doc, pricing: await priceInvoice(db, doc) });
    }
    const results = [];
    if (i.consolidate) {
      const first = terms[0];
      if (terms.some((x) => x.pricing.fingerprint !== first.pricing.fingerprint))
        return conflict('Property tax rates differ. Create separate invoices for these jobs.');
      const inv = await issueInvoiceDocument(db, {
        ...first.doc,
        sourceKey: 'consolidated/' + i.commandId,
        jobId: null,
        propertyId: terms.every((x) => x.doc.propertyId === first.doc.propertyId) ? first.doc.propertyId : null,
        consolidatedJobIds: terms.map((x) => x.doc.jobId!),
        lineJobIds: terms.flatMap((x) => x.doc.lines.map(() => x.doc.jobId!)),
        taxProfileId: first.pricing.taxProfileId,
        taxSnapshot: first.pricing.taxSnapshot,
        lines: terms.flatMap((x) => x.doc.lines),
      });
      await db.query('UPDATE billing_reminders SET invoice_id=$3 WHERE tenant_id=$1 AND id=ANY($2::uuid[])', [
        t,
        requested,
        inv.id,
      ]);
      results.push(inv);
    } else
      for (const item of terms) {
        const inv = await issueInvoiceDocument(db, item.doc);
        await db.query('UPDATE billing_reminders SET invoice_id=$3 WHERE tenant_id=$1 AND id=$2', [
          t,
          item.reminder,
          inv.id,
        ]);
        results.push(inv);
      }
    return { invoices: results, completedVisitIds: visits.map((v) => v.id) };
  });
}

async function printable(db: PoolClient, t: string, invoice: string) {
  const r = (
    await db.query(
      `SELECT i.id,i.number,i.revision,i.state,i.currency,to_char(i.issued_on,'YYYY-MM-DD') issued,to_char(i.due_on,'YYYY-MM-DD') due,i.total_minor::text total,i.subtotal_minor::text subtotal,i.discount_minor::text discount,i.tax_minor::text tax,
 t.display_name business,c.display_name customer,c.billing_address address,pr.address_line,pr.city,pr.region,pr.postal_code,pr.country_code
 FROM invoices i JOIN tenants t ON t.id=i.tenant_id JOIN clients c ON(c.tenant_id,c.id)=(i.tenant_id,i.client_id)
 LEFT JOIN LATERAL(SELECT p.* FROM properties p WHERE p.tenant_id=i.tenant_id AND p.client_id=i.client_id AND p.merged_into IS NULL
  ORDER BY (p.id IS NOT DISTINCT FROM i.property_id) DESC,p.address_line,p.id LIMIT 1) pr ON true
 WHERE i.tenant_id=$1 AND i.id=$2`,
      [t, invoice]
    )
  ).rows[0];
  if (!r) return lost('Invoice unavailable.');
  const addr = r.address ?? {},
    street = addr.line1 ?? addr.street1 ?? addr.addressLine ?? r.address_line;
  const city = [addr.city ?? r.city, addr.region ?? addr.province ?? r.region, addr.postalCode ?? r.postal_code]
    .filter(Boolean)
    .join(' ');
  const lines = (
    await db.query(
      'SELECT description,quantity::text qty,net_minor::text total FROM invoice_lines WHERE tenant_id=$1 AND invoice_id=$2 ORDER BY sequence',
      [t, invoice]
    )
  ).rows;
  return {
    ...r,
    lines,
    links: await customerInvoiceLinks(db,t,invoice),
    addressLines: [r.customer, street, addr.line2, city, addr.country ?? r.country_code].filter(Boolean),
  };
}
type PrintCopy = Awaited<ReturnType<typeof printable>>;
function drawInvoice(doc: PDFKit.PDFDocument, c: PrintCopy) {
  doc
    .font('Helvetica-Bold')
    .fillColor('#255242')
    .fontSize(16)
    .text(c.business)
    .moveDown()
    .fillColor('#17251e')
    .fontSize(22)
    .text('Invoice ' + c.number);
  doc
    .font('Helvetica')
    .fontSize(11)
    .text('Issued ' + c.issued + '  ·  Due ' + c.due)
    .moveDown()
    .text(c.addressLines.join('\n'))
    .moveDown();
  for (const l of c.lines) {
    if (doc.y > 665) doc.addPage();
    doc.font('Helvetica-Bold').fontSize(10).text(l.description);
    doc
      .font('Helvetica')
      .text(
        'Quantity ' +
          Number(l.qty).toLocaleString('en-US', { maximumFractionDigits: 6 }) +
          '   ' +
          formatMinor(l.total, c.currency)
      )
      .moveDown(0.3);
  }
  doc
    .moveDown()
    .fontSize(11)
    .text('Subtotal   ' + formatMinor(c.subtotal, c.currency))
    .text('Discounts   ' + formatMinor(c.discount, c.currency))
    .text('Tax   ' + formatMinor(c.tax, c.currency))
    .font('Helvetica-Bold')
    .fontSize(15)
    .text('Total   ' + formatMinor(c.total, c.currency));
  drawInvoiceLinks(doc,c.links);
}
export async function printInvoiceBatch(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; invoiceIds: string[]; labels: boolean }
) {
  const t = c.actor.tenantId,
    requested = keys(i.invoiceIds);
  for (const inv of requested) {
    const a = await financialInvoiceTarget(db, c, inv),
      read = financialPermission(c, 'FIN-037', a, false);
    const ev = {
      ...c.policy.evidence,
      exportTicket: {
        targetId: a.id,
        requesterId: c.actor.memberId,
        expiresAt: new Date(Date.parse(c.policy.asOf) + 60000).toISOString(),
      },
      requiredChecks: [{ kind: 'export' as const, featureId: 'FIN-037', targetId: a.id }],
      nestedChecks: [{ kind: 'export' as const, decision: read }],
    };
    financialPermission({ ...c, policy: { ...c.policy, evidence: ev } }, 'FIN-034', a, true);
  }
  const res = await financialCommand(db, c, 'batch.print', i, async () => {
    const rendered = [];
    for (const x of requested) rendered.push(await printable(db, t, x));
    const copies = rendered
      .filter((x) => ['draft', 'issued'].includes(x.state) || (requested.length === 1 && x.state === 'paid'))
      .sort((a, b) => a.customer.localeCompare(b.customer) || a.number.localeCompare(b.number));
    if (!copies.length) return conflict('Select an unpaid invoice or print one paid invoice.');
    const content = await financePdf('Invoices', (doc) =>
      copies.forEach((r, n) => {
        if (n) doc.addPage();
        drawInvoice(doc, r);
      })
    );
    const file = await saveFinancePdf(db, c, 'Invoices.pdf', content);
    let labels: null | string = null;
    if (i.labels) {
      if (copies.some((r) => r.addressLines.length < 3)) return bad('A mailing address is missing.');
      const raw = await financePdf('Mailing labels', (doc) => {
        for (const [n, r] of copies.entries()) {
          const cell = n % 30;
          if (n > 0 && !cell) doc.addPage();
          const x = 23 + (cell % 3) * 191,
            y = 43 + Math.floor(cell / 3) * 71.5;
          doc
            .font('Helvetica')
            .fontSize(9)
            .text(r.addressLines.join('\n'), x, y, { width: 178, height: 61, ellipsis: true });
        }
      });
      labels = await saveFinancePdf(db, c, 'Mailing labels.pdf', raw);
    }
    return { file, labels, invoiceIds: copies.map((x) => x.id) };
  });
  const bytes = async (key: string) =>
    (
      await db.query<{ pdf: Buffer }>(
        'SELECT pdf FROM finance_export_files WHERE tenant_id=$1 AND asset_id=$2',
        [t, key]
      )
    ).rows[0].pdf.toString('base64');
  return {
    invoiceIds: res.invoiceIds,
    pdf: await bytes(res.file),
    labelsPdf: res.labels ? await bytes(res.labels) : null,
  };
}
export async function emailInvoiceBatch(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; invoiceIds: string[]; includePdf: boolean; message?: string }
) {
  const t = c.actor.tenantId,
    requested = keys(i.invoiceIds),
    custom = note(i.message, 1600),
    origin = new URL(process.env.FSM_HUB_ORIGIN ?? process.env.FSM_PORTAL_ORIGIN ?? 'http://localhost:3102');
  if (process.env.NODE_ENV === 'production' && origin.protocol !== 'https:')
    return bad('A secure Client Hub URL is required.');
  for (const inv of requested)
    financialPermission(c, 'FIN-033', await financialInvoiceTarget(db, c, inv), true);
  return financialCommand(db, c, 'batch.email', i, async () => {
    const result: { invoiceId: string; contacts: number; state: string }[] = [];
    for (const inv of requested) {
      const old = await readInvoiceMoney(db, t, inv);
      if (!['draft', 'issued'].includes(old.state)) {
        result.push({ invoiceId: inv, contacts: 0, state: 'skipped' });
        continue;
      }
      const candidates = (
        await db.query(
          `SELECT c.id,cm.normalized_value email FROM contacts c JOIN LATERAL(SELECT normalized_value FROM contact_methods m WHERE(m.tenant_id,m.contact_id)=(c.tenant_id,c.id) AND m.kind='email' ORDER BY m.is_primary DESC,m.id LIMIT 1) cm ON true
     WHERE c.tenant_id=$1 AND c.client_id=$2 AND (c.billing_contact OR EXISTS(SELECT FROM property_contacts pc WHERE pc.tenant_id=$1 AND pc.contact_id=c.id AND pc.billing_contact)) AND coalesce(c.communication_preferences->>'billingEmail','true')<>'false' AND fsm.invoice_property_scope($1,$3,c.id)`,
          [t, old.clientId, inv]
        )
      ).rows;
      if (!candidates.length) {
        result.push({ invoiceId: inv, contacts: 0, state: 'no_billing_contact' });
        continue;
      }
      if (old.state === 'draft') await postInvoiceDraft(db, t, inv, c.actor.memberId);
      const copy = await printable(db, t, inv),
        pdf = i.includePdf ? await financePdf('Invoice ' + copy.number, (doc) => drawInvoice(doc, copy)) : null;
      const production = process.env.FSM_HUB_MAIL_MODE === 'production';
      for (const contact of candidates) {
        const did = randomUUID();
        await db.query(
          `INSERT INTO invoice_deliveries(tenant_id,id,invoice_id,channel,recipient_ref,document_revision,include_pdf,batch_key,kind,due_at,state,attempt_key,contact_id,sending_member_id) VALUES($1,$2,$3,'email',$4,$5,$6,$7,'delivery',now(),$8,$9,$10,$11)`,
          [
            t,
            did,
            inv,
            contact.email,
            copy.revision,
            i.includePdf,
            i.commandId,
            production ? 'queued' : 'sent',
            'batch/' + i.commandId + '/' + inv + '/' + contact.id,
            contact.id,c.actor.memberId,
          ]
        );
        await sendHubNotification(
          db,
          t,
          contact.id,
          {
            recipient: contact.email,
            replyTo: await documentReplyRoute(db,t,c.actor.memberId,old.clientId,await financialInvoiceTarget(db,c,inv),'invoice',did,'Invoice '+copy.number),
            subject: copy.business + ' · Invoice ' + copy.number,
            body:
              (custom || 'Your invoice is ready.') +
              '\n\nInvoice ' +
              copy.number +
              ' · ' +
              formatMinor(copy.total, copy.currency) +
              '\nView your invoice in the Client Hub: ' +
              origin.origin,
            attachments: pdf
              ? [{ filename: copy.number + '.pdf', content: pdf.toString('base64') }]
              : undefined,
          },
          did
        );
      }
      result.push({ invoiceId: inv, contacts: candidates.length, state: production ? 'queued' : 'sent' });
    }
    return result;
  });
}
export async function allocateInvoicePayment(
  db: PoolClient,
  c: WorkContext,
  i: {
    commandId: string;
    clientId: string;
    currency: string;
    method: string;
    receivedOn: string;
    reference?: string;
    principalMinor: string;
    tipMinor?: string;
    allocations: { invoiceId: string; amountMinor: string }[];
  }
) {
  const t = c.actor.tenantId,
    requested = keys(i.allocations.map((x) => x.invoiceId)),
    principal = money(i.principalMinor, true),
    tip = money(i.tipMinor ?? '0'),
    date = day(i.receivedOn);
  if (!isRecordedPaymentMethod(i.method) || !/^([A-Z]){3}$/.test(i.currency))
    return bad('Invalid recorded payment method or currency.');
  for (const x of requested) financialPermission(c, 'FIN-048', await financialInvoiceTarget(db, c, x), true);
  return financialCommand(db, c, 'payment.allocate', i, async () => {
    const credit = principal - i.allocations.reduce((sum, a) => sum + money(a.amountMinor, true), 0n);
    if (credit < 0n) return bad('Allocations exceed the principal collected.');
    const payment = randomUUID();
    for (const inv of requested) {
      const summary = await readInvoiceMoney(db, t, inv),
        amount = money(i.allocations.find((x) => x.invoiceId === inv)!.amountMinor, true);
      if (
        summary.state !== 'issued' ||
        summary.clientId !== i.clientId ||
        summary.currency !== i.currency ||
        amount > BigInt(summary.availableMinor)
      )
        return conflict(
          'Each allocation requires an available matching invoice balance, customer and currency.'
        );
    }
    const dims = { clientId: i.clientId },
      entry = await postJournal(db, {
        tenantId: t,
        key: 'bulk-payment/' + i.commandId,
        document: 'payment/' + payment,
        event: 'payment.received',
        date,
        currency: i.currency,
        memo: note(i.reference, 300) || 'Payment across invoices',
        actor: c.actor.memberId,
        lines: [
          { ...dims, account: 'cash_receipts', amount: principal + tip },
          { ...dims, account: 'accounts_receivable', amount: -(principal - credit) },
          { ...dims, account: 'client_credit_liability', amount: -credit },
          { ...dims, account: 'tips_payable', amount: -tip },
        ],
      });
    await db.query(
      `INSERT INTO payments(tenant_id,id,client_id,currency,principal_minor,tip_minor,method,external_ref,posted_entry_id,received_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,($10::date+time '12:00') AT TIME ZONE (SELECT timezone FROM tenants WHERE id=$1))`,
      [
        t,
        payment,
        i.clientId,
        i.currency,
        principal.toString(),
        tip.toString(),
        i.method,
        note(i.reference, 300),
        entry,
        date,
      ]
    );
    for (const a of i.allocations) {
      await db.query(
        'INSERT INTO payment_allocations(tenant_id,payment_id,invoice_id,client_id,currency,amount_minor,entry_id) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [t, payment, a.invoiceId, i.clientId, i.currency, a.amountMinor, entry]
      );
      await updateInvoicePaid(db, t, a.invoiceId, entry, c.actor.memberId);
    }
    if (credit > 0n)
      await db.query(
        "INSERT INTO client_credits(tenant_id,client_id,payment_id,kind,currency,original_minor,entry_id) VALUES($1,$2,$3,'overpayment',$4,$5,$6)",
        [t, i.clientId, payment, i.currency, credit.toString(), entry]
      );
    const receipt = await storePaymentReceipt(db, t, payment);
    await emitMoneyEvent(db, t, 'payment.settled', 'payment', payment, 1, {
      paymentId: payment,
      journalId: entry,
      currency: i.currency,
      invoiceIds: requested,
    });
    return {
      paymentId: payment,
      receiptId: receipt.receiptId,
      creditMinor: credit.toString(),
      invoiceIds: requested,
    };
  });
}
/** Call only after verifying the financial document or authorized tenant-wide portability scope. */
export async function renderFinancialInvoicePdf(db:PoolClient,tenantId:string,invoiceId:string,signature?:InvoiceSignatureBlock):Promise<Buffer>{
 const copy=await printable(db,tenantId,id(invoiceId));
 return financePdf('Invoice '+copy.number,doc=>{drawInvoice(doc,copy);if(signature)drawInvoiceSignature(doc,signature)});
}
