import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {prepareSms,nextSmsWindow} from '../../../packages/domains/src/comms-provisioning.ts';
import { prepareDispatch } from '../../../packages/connectors/src/quote-messenger.ts';
import { sendHubNotification } from '../../../packages/domains/src/client-hub-mail.ts';
import { documentReplyRoute, liveNoticePolicy } from '../../../packages/domains/src/service-notices.ts';
import { financialInvoiceTarget, financialPermission } from '../../../packages/domains/src/financial-staff.ts';
import { renderFinancialInvoicePdf } from '../../../packages/domains/src/financial-batches.ts';
import { invoiceRecipient, formatInvoiceNotice } from '../../../packages/domains/src/invoice-notices.ts';
import { WorkError } from '../../../packages/domains/src/workforce-access.ts';
import { workerGrant } from './service-notices.ts';
async function transaction<T>(pool: Pool, t: string, fn: (db: PoolClient) => Promise<T>) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
    const out = await fn(db);
    await db.query('COMMIT');
    return out;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
async function scheduleOne(db: PoolClient, t: string, now: string) {
  // Most recent successful direct delivery for each billing contact selects the original channel.
  const row = (
    await db.query(
      `WITH original AS (SELECT DISTINCT ON(d.invoice_id,d.contact_id) d.* FROM invoice_deliveries d WHERE d.tenant_id=$1 AND d.kind='delivery' AND d.state='sent' AND d.channel IN('email','sms') AND d.contact_id IS NOT NULL ORDER BY d.invoice_id,d.contact_id,d.due_at DESC,d.id DESC)
 SELECT o.id AS original,o.invoice_id,o.document_revision,o.channel,o.contact_id,o.recipient_ref,o.sending_member_id,i.client_id,i.number,t.display_name AS business,slot.kind,slot.message,
 ((i.due_on+slot.days)+time '08:00') AT TIME ZONE t.timezone due_at FROM original o JOIN invoices i ON(i.tenant_id,i.id)=(o.tenant_id,o.invoice_id) JOIN tenants t ON t.id=o.tenant_id JOIN overdue_invoice_rules r ON r.tenant_id=t.id
 CROSS JOIN LATERAL(VALUES('overdue_1',r.first_days,r.first_message),('overdue_2',r.second_days,r.second_message))slot(kind,days,message)
 WHERE i.state='issued' AND i.due_on IS NOT NULL AND invoice_unallocated(o.tenant_id,i.id)>0 AND slot.days IS NOT NULL AND t.access_state='open'
 AND ((i.due_on+slot.days)+time '08:00') AT TIME ZONE t.timezone<=$2::timestamptz AND o.due_at<=$2::timestamptz
 AND NOT EXISTS(SELECT FROM invoice_deliveries past WHERE (past.tenant_id,past.invoice_id,past.contact_id,past.kind)=(o.tenant_id,i.id,o.contact_id,slot.kind))
 ORDER BY due_at,i.id,o.contact_id,slot.kind LIMIT 1 FOR UPDATE OF i SKIP LOCKED`,
      [t, now]
    )
  ).rows[0];
  if (!row) return false;
  const key = randomUUID(),
    insert = await db.query(
      `INSERT INTO invoice_deliveries(tenant_id,id,invoice_id,channel,recipient_ref,document_revision,kind,due_at,state,attempt_key,contact_id,sending_member_id,original_delivery_id)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,'queued',$9,$10,$11,$12) ON CONFLICT DO NOTHING`,
      [
        t,
        key,
        row.invoice_id,
        row.channel,
        row.recipient_ref,
        row.document_revision,
        row.kind,
        row.due_at,
        [row.invoice_id, row.contact_id, row.kind].join('/'),
        row.contact_id,
        row.sending_member_id,
        row.original,
      ]
    );
  if (insert.rowCount)
    await db.query(
      'INSERT INTO invoice_notice_dispatch(tenant_id,id,body,subject,next_at) VALUES($1,$2,$3,$4,$5)',
      [
        t,
        key,
        formatInvoiceNotice(row.message, row.invoice_id, row.channel, t),
        row.business + ' · Payment reminder for ' + row.number,
        now,
      ]
    );
  return true;
}
async function next(db: PoolClient, t: string, now: string, key?: string) {
  return (
    await db.query(
      `SELECT d.id,d.invoice_id,d.channel,d.contact_id,d.sending_member_id,d.recipient_ref,d.kind,d.original_delivery_id,d.document_revision,q.body,q.subject,q.reply_to,q.include_pdf,q.attempts,
 i.client_id,i.number,i.state AS invoice_state,i.revision,i.due_on,t.timezone,r.author_id,r.first_days,r.second_days,invoice_unallocated(d.tenant_id,i.id)::text AS outstanding
 FROM invoice_notice_dispatch q JOIN invoice_deliveries d ON(d.tenant_id,d.id)=(q.tenant_id,q.id) JOIN invoices i ON(i.tenant_id,i.id)=(d.tenant_id,d.invoice_id)
 JOIN tenants t ON t.id=d.tenant_id LEFT JOIN overdue_invoice_rules r ON r.tenant_id=d.tenant_id WHERE q.tenant_id=$1 AND ((q.phase='ready' AND $3::uuid IS NULL AND q.next_at<=$2) OR(q.phase='claim' AND q.id=$3)) AND d.state='queued' ORDER BY q.next_at,q.id LIMIT 1 FOR UPDATE OF q,i SKIP LOCKED`,
      [t, now, key ?? null]
    )
  ).rows[0];
}
async function prepare(db: PoolClient, t: string, row: Record<string, any>, now: string) {
  const reminder = row.kind !== 'delivery',
    sender = await liveNoticePolicy(db, t, row.sending_member_id);
  if (
    !sender ||
    !['issued', 'paid'].includes(row.invoice_state) ||
    (row.revision !== row.document_revision && !reminder)
  )
    return null;
  const recipient = await invoiceRecipient(
    db,
    t,
    row.invoice_id,
    row.client_id,
    row.contact_id,
    row.channel,
    reminder
  );
  if (!recipient || recipient.address.toLowerCase() !== row.recipient_ref.toLowerCase()) return null;
  const consent = recipient.consent,
    ctx = {
      actor: { tenantId: t },
      policy: { ...sender, evidence: { ...sender.evidence, communication: consent } },
    };
  const target = await financialInvoiceTarget(db, ctx, row.invoice_id);
  try {
    financialPermission(ctx, 'FIN-035', target, true);
  } catch (e) {
    if (e instanceof WorkError) return null;
    throw e;
  }
  if (reminder) {
    const days = row.kind === 'overdue_1' ? row.first_days : row.second_days,
      author = await liveNoticePolicy(db, t, row.author_id);
    if (!author || !days || row.invoice_state !== 'issued' || BigInt(row.outstanding) <= 0n) return null;
    const due = (
      await db.query("SELECT (($1::date+$2::int)+time '08:00') AT TIME ZONE $3 <= $4::timestamptz ok", [
        row.due_on,
        days,
        row.timezone,
        now,
      ])
    ).rows[0];
    if (!due.ok) return null;
    try {
      financialPermission(
        { policy: { ...author, evidence: { ...author.evidence, communication: consent } } },
        'FIN-049',
        { tenantId: t, id: t },
        true
      );
    } catch (e) {
      if (e instanceof WorkError) return null;
      throw e;
    }
    if (!(await workerGrant(db, author, 'FIN-049', { tenantId: t, id: t }, row.original_delivery_id, consent)))
      return null;
  }
  const reply =
    row.channel === 'email'
      ? await documentReplyRoute(
          db,
          t,
          row.sending_member_id,
          row.client_id,
          target,
          'invoice',
          row.id,
          row.subject
        )
      : undefined;
  return {
    tenantId: t,
    id: row.id,
    channel: row.channel as 'sms' | 'email',
    recipient: recipient.address,
    subject: row.subject,
    body: row.body,
    replyTo: reply,
    contact: row.contact_id as string,
    includePdf: Boolean(row.include_pdf),
    invoiceId: row.invoice_id as string,
    number: row.number as string,
  };
}
async function finish(
  db: PoolClient,
  t: string,
  key: string,
  phase: string,
  state: string,
  ref: string | null,
  reason: string | null
) {
  await db.query('UPDATE invoice_notice_dispatch SET phase=$3,reason=$4 WHERE tenant_id=$1 AND id=$2', [
    t,
    key,
    phase,
    reason,
  ]);
  await db.query(
    'UPDATE invoice_deliveries SET state=$3,provider_ref=coalesce($4,provider_ref) WHERE tenant_id=$1 AND id=$2',
    [t, key, state, ref]
  );
}
/** Optional instant is only injected by the deterministic local verification harness. */
export async function drainInvoiceNotices(pool: Pool, t: string, instant = new Date()) {
  const now = instant.toISOString();
  const result = await transaction(pool, t, async (db) => {
    const row = await next(db, t, now);
    if (!row) {
      const stale = await db.query(
        "UPDATE invoice_notice_dispatch SET phase=CASE WHEN send_started_at IS NULL THEN 'ready' ELSE 'unknown' END,reason=CASE WHEN send_started_at IS NOT NULL THEN 'awaiting_provider_confirmation' END WHERE tenant_id=$1 AND phase='claim' AND next_at<=$2::timestamptz-interval '2 minutes'",
        [t, now]
      );
      return { worked: !!stale.rowCount || (await scheduleOne(db, t, now)) };
    }
    const envelope = await prepare(db, t, row, now);
    if (!envelope) {
      await finish(db, t, row.id, 'suppressed', 'suppressed', null, 'ineligible');
      return { worked: true };
    }
    if (envelope.channel === 'email') {
      const pdf = envelope.includePdf ? await renderFinancialInvoicePdf(db, t, envelope.invoiceId) : null;
      await sendHubNotification(
        db,
        t,
        envelope.contact,
        {
          recipient: envelope.recipient,
          subject: envelope.subject,
          body: envelope.body,
          replyTo: envelope.replyTo,
          attachments: pdf
            ? [{ filename: envelope.number + '.pdf', content: pdf.toString('base64') }]
            : undefined,
        },
        envelope.id
      );
      await finish(
        db,
        t,
        row.id,
        'accepted',
        process.env.FSM_HUB_MAIL_MODE === 'production' ? 'queued' : 'sent',
        null,
        null
      );
      return { worked: true };
    }
    if(row.original_delivery_id) {
      const due=await nextSmsWindow(db,t,instant);
      if(due){await db.query('UPDATE invoice_notice_dispatch SET next_at=$3 WHERE tenant_id=$1 AND id=$2',[t,row.id,due]);return {worked:true};}
    }
    // Persist the claim before a potentially non-idempotent SMS send. A missing response waits for its signed provider receipt.
    await db.query(
      "UPDATE invoice_notice_dispatch SET phase='claim',send_started_at=NULL,attempts=attempts+1,next_at=$3 WHERE tenant_id=$1 AND id=$2",
      [t, row.id, now]
    );
    return { worked: true, sms: envelope, attempt: row.attempts + 1 };
  });
  if (!result.sms) return result.worked;
  const sms = result.sms;
  const started = await transaction(pool, t, async (db) => {
    const prior = await next(db, t, now, sms.id);
    if (!prior || prior.attempts !== result.attempt) return;
    if (!(await prepare(db, t, prior, now))) {
      await finish(db, t, sms.id, 'suppressed', 'suppressed', null, 'authorization_changed');
      return;
    }
    await db.query('UPDATE invoice_notice_dispatch SET send_started_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2',[t,sms.id]);
    const metered=await prepareSms(db,t,sms.id,sms.recipient,sms.body);
    if(metered.address===undefined){await finish(db,t,sms.id,'failed','failed',null,metered.error);return;}
    return prepareDispatch(db, {
      ...sms,recipient:metered.address,
      channel: 'sms',
      callbackKind: 'invoice-notices',
      files: [],
    });
  });
  if(!started) return true;
  const sent=await started(fn=>transaction(pool,t,fn));
  await transaction(pool,t,async db=>{
    const prior=await next(db,t,now,sms.id);
    if(!prior || prior.attempts!==result.attempt) return;
    if (sent.state === 'sent') await finish(db, t, sms.id, 'accepted', 'sent', sent.providerRef, null);
    else if (sent.state === 'retryable' && prior.attempts < 8) {
      await db.query(
        "UPDATE invoice_notice_dispatch SET phase='ready',next_at=$3::timestamptz+least(interval '1 hour',interval '30 seconds'*power(2,attempts)),reason=$4 WHERE tenant_id=$1 AND id=$2",
        [t, sms.id, now, sent.code]
      );
    } else
      await finish(
        db,
        t,
        sms.id,
        sent.state === 'uncertain' ? 'unknown' : 'failed',
        sent.state === 'uncertain' ? 'queued' : 'failed',
        null,
        sent.code
      );
  });
  return true;
}
