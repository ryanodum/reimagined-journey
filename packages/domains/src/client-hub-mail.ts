import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import type { Pool, PoolClient } from 'pg';
import { setTimeout as wait } from 'node:timers/promises';
import { requireHubOrigin } from './hub-origin.ts';

interface Mail {
  recipient: string;
  subject: string;
  body: string;
  attachments?: { filename: string; content: string }[];
  replyTo?:string;
}
function key(): Buffer {
  const v = process.env.FSM_HUB_MAIL_KEY ?? '';
  if (!/^[\da-f]{64}$/i.test(v)) throw new Error('FSM_HUB_MAIL_KEY requires a 256-bit key encoded in hex');
  return Buffer.from(v, 'hex');
}
function openEnvelope(blob: Buffer, current: Buffer): Mail {
  const previous = (process.env.FSM_HUB_MAIL_PREVIOUS_KEYS ?? '').split(',').map(v=>v.trim()).filter(v=>/^[a-f0-9]{64}$/i.test(v));
  for (const candidate of [current, ...previous.map(v=>Buffer.from(v,'hex'))]) {
    try {
      const cipher = createDecipheriv('aes-256-gcm', candidate, blob.subarray(0,12));
      cipher.setAuthTag(blob.subarray(12,28));
      return JSON.parse(Buffer.concat([cipher.update(blob.subarray(28)),cipher.final()]).toString());
    } catch { /* Try the next rotation key. */ }
  }
  throw new Error('Unreadable mail envelope');
}
export async function sendHubMail(
  db: PoolClient,
  t: string,
  contact: string,
  email: string,
  challenge: string,
  returnInvoiceId?: string,
) {
  const production = process.env.FSM_HUB_MAIL_MODE === 'production';
  if (process.env.NODE_ENV === 'production' && !production)
    throw new Error('Production portal requires a production mail transport');
  const origin = requireHubOrigin({
    production,
    message: 'A secure portal origin is required',
  });
  const link = new URL('/', origin.origin);
  link.searchParams.set('tenant', t);
  if (returnInvoiceId) {
    link.searchParams.set('kind','invoice');
    link.searchParams.set('document',returnInvoiceId);
  }
  link.hash = new URLSearchParams({ verify: challenge }).toString();
  const mail: Mail = {
    recipient: email,
    subject: 'Your secure Client Hub sign-in link',
    body:
      'Use this link within 30 minutes to verify your email and access your Client Hub.\n\n' +
      link.toString() +
      '\n\nIf you did not request this message, you may ignore it.',
  };
  return sendHubNotification(db, t, contact, mail);
}
export async function sendHubNotification(db: PoolClient, t: string, contact: string | null, mail: Mail, deliveryId?:string) {
  const production = process.env.FSM_HUB_MAIL_MODE === 'production';
  if (process.env.NODE_ENV === 'production' && !production)
    throw new Error('Production portal requires a production mail transport');
  if (!production) {
    const fields=[t, deliveryId??randomUUID(), contact, mail.recipient, mail.subject, mail.body,mail.replyTo??null];
    if(mail.attachments?.length){
      await db.query('INSERT INTO fsm_hub_mail.local_mailbox(tenant_id,id,contact_id,recipient,subject,body_text,reply_to,attachments) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[...fields,JSON.stringify(mail.attachments)]);
    } else {
      await db.query('INSERT INTO fsm_hub_mail.local_mailbox(tenant_id,id,contact_id,recipient,subject,body_text,reply_to) VALUES($1,$2,$3,$4,$5,$6,$7)',fields);
    }
    return;
  }
  await enqueueEncryptedMail(db, t, mail,deliveryId);
}
export async function enqueueEncryptedMail(db: PoolClient, t: string, mail: Mail,deliveryId?:string) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key(), iv);
  const bytes = Buffer.concat([cipher.update(JSON.stringify(mail), 'utf8'), cipher.final()]);
  await db.query('INSERT INTO fsm_hub_mail.deliveries(tenant_id,id,encrypted_envelope) VALUES($1,$2,$3)', [
    t,
    deliveryId ?? randomUUID(),
    Buffer.concat([iv, cipher.getAuthTag(), bytes]),
  ]);
}
export async function deliverHubMail(pool: Pool, tenant: string): Promise<boolean> {
  const from = process.env.FSM_HUB_FROM_EMAIL,
    secret = process.env.RESEND_API_KEY;
  if (!from || !secret) throw new Error('Verified sender and Resend API credentials are required');
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SET LOCAL ROLE fsm_hub_mail_delivery');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
    const row = (
      await db.query<{ id: string; encrypted_envelope: Buffer }>(
        `SELECT id,encrypted_envelope FROM fsm_hub_mail.deliveries WHERE tenant_id=$1
     AND due_at<=now() AND acknowledged_at IS NULL AND dead_at IS NULL ORDER BY due_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [tenant],
      )
    ).rows[0];
    if (!row) {
      await db.query('COMMIT');
      return false;
    }
    if((await db.query('SELECT fsm.suppress_stale_invoice_mail($1,$2) suppressed',[tenant,row.id])).rows[0].suppressed){await db.query('COMMIT');return true;}
    const currentKey = key();
    let mail: Mail;
    try {
      mail = openEnvelope(row.encrypted_envelope, currentKey);
    } catch {
      await db.query('UPDATE fsm_hub_mail.deliveries SET dead_at=now(),attempt_count=attempt_count+1 WHERE tenant_id=$1 AND id=$2',[tenant,row.id]);
      await db.query('COMMIT');
      return true;
    }
    let ok = false;
    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + secret,
          'Content-Type': 'application/json',
          'Idempotency-Key': row.id,
        },
        body: JSON.stringify({ from, to: [mail.recipient], subject: mail.subject, text: mail.body,reply_to:mail.replyTo,attachments:mail.attachments }),
        signal: AbortSignal.timeout(5000),
      });
      ok = response.ok;
    } catch {
      /* A retry uses the same provider idempotency key. */
    }
    await db.query(
      `UPDATE fsm_hub_mail.deliveries SET attempt_count=attempt_count+1,acknowledged_at=CASE WHEN $3 THEN now() END,
      dead_at=CASE WHEN NOT $3 AND attempt_count>=7 THEN now() END,due_at=now()+make_interval(secs=>power(2,attempt_count)::int),
      encrypted_envelope=CASE WHEN $3 THEN ''::bytea ELSE encrypted_envelope END WHERE tenant_id=$1 AND id=$2`,
      [tenant, row.id, ok],
    );
    await db.query('COMMIT');
    return true;
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  } finally {
    db.release();
  }
}
if (import.meta.main) {
  const url = process.env.FSM_HUB_MAIL_DATABASE_URL,
    tenants = process.env.FSM_WORKER_TENANTS?.split(',').map((x) => x.trim());
  if (!url || !tenants?.length) throw new Error('Set the mail database connection and assigned tenant UUIDs');
  const pool = new pg.Pool({ connectionString: url });
  let stopping = false;
  process.once('SIGTERM', () => {
    stopping = true;
  });
  process.once('SIGINT', () => {
    stopping = true;
  });
  try {
    while (!stopping) {
      for (const tenant of tenants) {
        if (stopping) break;
        try { await deliverHubMail(pool,tenant); }
        catch { console.error('Hub mail delivery failed',tenant); }
      }
      await wait(500);
    }
  } finally {
    await pool.end();
  }
}
