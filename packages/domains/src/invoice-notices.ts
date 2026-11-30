import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { quoteSenderAvailable } from '../../connectors/src/quote-messenger.ts';
import { eligibleRecipient, documentReplyRoute } from './service-notices.ts';
import { financialCommand, day, id, bad, lost, conflict } from './financial-ledger.ts';
import { financialPermission, financialInvoiceTarget, financialClientTarget } from './financial-staff.ts';
import { postInvoiceDraft } from './financial-invoices.ts';
import { WorkError, type WorkContext } from './workforce-access.ts';
import { resolveInvoiceTerms } from './invoice-terms.ts';
export type NoticeChannel = 'email' | 'sms';
type Consent = { purposeAllowed: boolean; optedOut: boolean; verifiedSender: boolean };
export const defaultReminder = 'Your invoice is past due. Please review the balance in the Client Hub.';
const uuid = (v: string) => id(v);
function textBody(v: string | null | undefined, defaultText: string) {
  const value = (v ?? '').trim() || defaultText;
  if (value.length > 6000 || value.includes('\0'))
    return bad('Use a customer message of at most 6,000 characters.');
  return value;
}
export function invoiceHubLink(k: string, t: string) {
  const url = new URL(process.env.FSM_HUB_ORIGIN ?? process.env.FSM_PORTAL_ORIGIN ?? 'http://127.0.0.1:3102');
  if (
    url.protocol !== 'https:' &&
    (process.env.NODE_ENV === 'production' ||
      url.protocol !== 'http:' ||
      !['127.0.0.1', 'localhost'].includes(url.hostname))
  )
    throw Error('A secure Hub origin is required.');
  url.pathname = '/';
  url.search = '';
  url.hash = '';
  url.searchParams.set('tenant', id(t));
  url.searchParams.set('kind', 'invoice');
  url.searchParams.set('document', id(k));
  return url.href;
}
export async function invoiceNoticeRecord(db: PoolClient, t: string, key: string, lock = false) {
  const row = (
    await db.query(
      `SELECT i.id,i.client_id,i.property_id,i.state,i.revision,i.number,i.currency,i.total_minor::text AS total,to_char(i.due_on,'YYYY-MM-DD') AS due,t.display_name business,t.timezone FROM invoices i JOIN tenants t ON t.id=i.tenant_id WHERE i.tenant_id=$1 AND i.id=$2` +
        (lock ? ' FOR UPDATE OF i' : ''),
      [t, uuid(key)]
    )
  ).rows[0];
  return row ?? lost('Invoice unavailable.');
}
export async function invoiceRecipient(
  db: PoolClient,
  t: string,
  invoice: string,
  client: string,
  contact: string,
  channel: NoticeChannel,
  reminder: boolean
) {
  const visible = (
    await db.query(
      `SELECT c.hub_access,coalesce((c.communication_preferences->>'billingEmail')::boolean,true) AS billing_email FROM contacts c WHERE c.tenant_id=$1 AND c.id=$3 AND c.client_id=$4 AND fsm.invoice_property_scope($1,$2,c.id)
 AND(c.billing_contact OR EXISTS(SELECT FROM property_contacts pc JOIN properties p ON(p.tenant_id,p.id)=(pc.tenant_id,pc.property_id)
 WHERE(pc.tenant_id,pc.contact_id)=(c.tenant_id,c.id) AND pc.billing_contact AND p.client_id=c.client_id AND (pc.property_id=(SELECT property_id FROM invoices WHERE tenant_id=$1 AND id=$2) OR EXISTS(SELECT FROM invoice_sources s JOIN jobs j ON(j.tenant_id,j.id)=(s.tenant_id,s.job_id) WHERE s.tenant_id=$1 AND s.invoice_id=$2 AND j.property_id=pc.property_id))))`,
      [t, invoice, id(contact), client]
    )
  ).rows[0];
  if (!visible?.hub_access) return null;
  const info = await eligibleRecipient(
    db,
    t,
    client,
    contact,
    channel,
    reminder ? 'invoice_followup' : 'general'
  );
  if (!info) return null;
  if (channel === 'email' && !visible.billing_email) return null;
  return { ...info, consent: { ...info.consent, verifiedSender: invoiceSenderAvailable(t, channel) } };
}
function invoiceSenderAvailable(t: string, channel: NoticeChannel) {
  if (channel === 'sms') return quoteSenderAvailable(t, channel);
  if (process.env.FSM_HUB_MAIL_MODE !== 'production') return process.env.NODE_ENV !== 'production';
  const from = process.env.FSM_HUB_FROM_EMAIL?.trim() ?? '',
    sender = from.match(/<([^<>]+)>$/)?.[1] ?? from;
  return (
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(sender) &&
    !!process.env.RESEND_API_KEY &&
    /^[a-f\d]{64}$/i.test(process.env.FSM_HUB_MAIL_KEY ?? '')
  );
}
export function withDeliveryProof(c: WorkContext, consent: Consent): WorkContext {
  return {
    ...c,
    policy: {
      ...c.policy,
      evidence: {
        ...c.policy.evidence,
        communication: consent,
        transition: { expected: 'eligible', current: 'eligible', permitted: true },
      },
    },
  };
}
export async function invoiceWorkspace(db: PoolClient, c: WorkContext, invoiceId?: string | null) {
  const t = c.actor.tenantId,
    tenant = { tenantId: t, id: t },
    preview = {
      ...c,
      policy: {
        ...c.policy,
        evidence: {
          ...c.policy.evidence,
          transition: { expected: 'eligible', current: 'eligible', permitted: true },
        },
      },
    };
  const can = (fn: () => unknown) => {
    try {
      fn();
      return true;
    } catch (e) {
      if (e instanceof WorkError) return false;
      throw e;
    }
  };
  const administrative = can(() => financialPermission(preview, 'FIN-030', tenant, true)),
    sampleConsent = {
      purposeAllowed: true,
      optedOut: false,
      verifiedSender: invoiceSenderAvailable(t, 'email') || invoiceSenderAvailable(t, 'sms'),
    };
  const mayRemind = can(() =>
    financialPermission(withDeliveryProof(c, sampleConsent), 'FIN-049', tenant, true)
  );
  const settings = administrative
    ? (
        await db.query(
          'SELECT audience,client_id AS "clientId",name,mode,net_days AS days FROM billing_terms WHERE tenant_id=$1 AND active ORDER BY audience,name',
          [t]
        )
      ).rows
    : [];
  const rule = mayRemind
    ? ((
        await db.query(
          'SELECT first_days AS "firstDays",second_days AS "secondDays",first_message AS "firstMessage",second_message AS "secondMessage" FROM overdue_invoice_rules WHERE tenant_id=$1',
          [t]
        )
      ).rows[0] ?? null)
    : null;
  if (!invoiceId) return { administrative, mayRemind, settings, rule, recipients: [], deliveries: [] };
  const target = await financialInvoiceTarget(db, c, id(invoiceId));
  financialPermission(c, 'FIN-037', target, false);
  const inv = await invoiceNoticeRecord(db, t, invoiceId),
    recipients = [];
  for (const who of (
    await db.query(
      'SELECT id,display_name AS name FROM contacts WHERE tenant_id=$1 AND client_id=$2 AND hub_access ORDER BY display_name,id',
      [t, inv.client_id]
    )
  ).rows) {
    for (const chan of ['email', 'sms'] as const) {
      const info = await invoiceRecipient(db, t, invoiceId, inv.client_id, who.id, chan, false);
      if (info && can(() => financialPermission(withDeliveryProof(c, info.consent), 'FIN-035', target, true)))
        recipients.push({ id: who.id, name: who.name, channel: chan, address: info.address });
    }
  }
  const deliveries = (
    await db.query(
      `SELECT d.id,d.kind,d.channel,d.recipient_ref AS recipient,d.state,d.due_at AS "dueAt",q.phase,q.reason FROM invoice_deliveries d LEFT JOIN invoice_notice_dispatch q ON(q.tenant_id,q.id)=(d.tenant_id,d.id) WHERE d.tenant_id=$1 AND d.invoice_id=$2 AND d.channel IN('email','sms') ORDER BY d.due_at DESC,d.id LIMIT 100`,
      [t, invoiceId]
    )
  ).rows;
  return { administrative, mayRemind, settings, rule, recipients, deliveries };
}
export async function previewTerms(db: PoolClient, c: WorkContext, client: string, issue: string) {
  const t = c.actor.tenantId;
  financialPermission(c, 'FIN-037', await financialClientTarget(db, c, client), false);
  return resolveInvoiceTerms(db, t, client, day(issue));
}
export async function setOverdueRules(
  db: PoolClient,
  c: WorkContext,
  i: {
    commandId: string;
    firstDays?: number | null;
    secondDays?: number | null;
    firstMessage?: string;
    secondMessage?: string;
  }
) {
  const t = c.actor.tenantId,
    first = i.firstDays ?? null,
    second = i.secondDays ?? null,
    valid = (n: number | null) => n === null || (Number.isInteger(n) && n >= 1 && n <= 90);
  if (!valid(first) || !valid(second) || (second !== null && (first === null || second <= first)))
    return bad('Choose up to two increasing delays of 1–90 days.');
  financialPermission(
    withDeliveryProof(c, {
      purposeAllowed: true,
      optedOut: false,
      verifiedSender: invoiceSenderAvailable(t, 'email') || invoiceSenderAvailable(t, 'sms'),
    }),
    'FIN-049',
    { tenantId: t, id: t },
    true
  );
  for (const msg of [i.firstMessage, i.secondMessage]) {
    if (msg && msg.length > 1400)
      return bad('Reminder messages must leave space for the payment link within 1,600 characters.');
  }
  return financialCommand(db, c, 'invoice.configureOverdue', i, async () => {
    await db.query(
      `INSERT INTO overdue_invoice_rules(tenant_id,author_id,first_days,second_days,first_message,second_message) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id) DO UPDATE SET author_id=excluded.author_id,first_days=excluded.first_days,second_days=excluded.second_days,first_message=excluded.first_message,second_message=excluded.second_message,updated_at=now()`,
      [
        t,
        c.actor.memberId,
        first,
        second,
        textBody(i.firstMessage, defaultReminder),
        textBody(i.secondMessage, defaultReminder),
      ]
    );
    return { firstDays: first, secondDays: second };
  });
}
export function formatInvoiceNotice(input: string, k: string, channel: NoticeChannel, t: string) {
  const body = input + '\n\n' + invoiceHubLink(k, t);
  if (channel === 'sms' && body.length > 1600)
    return bad('Invoice SMS with its payment link must fit in 1,600 characters.');
  return body;
}
export async function deliverInvoice(
  db: PoolClient,
  c: WorkContext,
  i: {
    commandId: string;
    invoiceId: string;
    expectedRevision: number;
    contactId: string;
    channel: NoticeChannel;
    message?: string;
    includePdf?: boolean;
  }
) {
  if (!['email', 'sms'].includes(i.channel) || (i.includePdf && i.channel !== 'email'))
    return bad('Choose email for PDF attachments.');
  const t = c.actor.tenantId,
    k = uuid(i.invoiceId),
    inv = await invoiceNoticeRecord(db, t, k, true),
    target = await financialInvoiceTarget(db, c, k);
  const recipient = await invoiceRecipient(db, t, k, inv.client_id, i.contactId, i.channel, false);
  if (!recipient) return lost('The selected billing channel is unavailable.');
  financialPermission(withDeliveryProof(c, recipient.consent), 'FIN-035', target, true);
  return financialCommand(db, c, 'invoice.singleDelivery', i, async () => {
    if (!['draft', 'issued', 'paid'].includes(inv.state) || inv.revision !== i.expectedRevision)
      return conflict('Refresh the invoice before delivering.');
    if (inv.state === 'draft') await postInvoiceDraft(db, t, k, c.actor.memberId);
    const doc = await invoiceNoticeRecord(db, t, k),
      did = randomUUID(),
      subject = doc.business + ' · Invoice ' + doc.number,
      body = formatInvoiceNotice(textBody(i.message, 'Your invoice is ready.'), k, i.channel, t);
    const reply =
      i.channel === 'email'
        ? await documentReplyRoute(db, t, c.actor.memberId, doc.client_id, target, 'invoice', did, subject)
        : null;
    await db.query(
      `INSERT INTO invoice_deliveries(tenant_id,id,invoice_id,channel,recipient_ref,document_revision,include_pdf,kind,due_at,state,attempt_key,contact_id,sending_member_id) VALUES($1,$2,$3,$4,$5,$6,$7,'delivery',now(),'queued',$8,$9,$10)`,
      [
        t,
        did,
        k,
        i.channel,
        recipient.address,
        doc.revision,
        i.includePdf ?? false,
        'single/' + i.commandId,
        i.contactId,
        c.actor.memberId,
      ]
    );
    await db.query(
      'INSERT INTO invoice_notice_dispatch(tenant_id,id,subject,body,reply_to,include_pdf) VALUES($1,$2,$3,$4,$5,$6)',
      [t, did, subject, body, reply, i.includePdf ?? false]
    );
    return { id: did, channel: i.channel, recipient: recipient.address, state: 'queued' };
  });
}
