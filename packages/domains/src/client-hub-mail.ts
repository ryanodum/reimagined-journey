import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import type { Pool, PoolClient } from 'pg';
import { setTimeout as wait } from 'node:timers/promises';
import { requireHubOrigin } from './hub-origin.ts';

import {platformAddress, platformSender} from './comms-provisioning.ts';
interface Mail {
  senderName?:string;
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
  const sender=(await db.query(`SELECT coalesce(s.email_sender_name,t.display_name) name,s.company_reply_email reply
    FROM tenants t LEFT JOIN communication_settings s ON s.tenant_id=t.id WHERE t.id=$1`,[t])).rows[0];
  const envelope={...mail,senderName:sender?.name,replyTo:mail.replyTo || sender?.reply || undefined};
  const bytes = Buffer.concat([cipher.update(JSON.stringify(envelope), 'utf8'), cipher.final()]);
  await db.query('INSERT INTO fsm_hub_mail.deliveries(tenant_id,id,encrypted_envelope) VALUES($1,$2,$3)', [
    t,
    deliveryId ?? randomUUID(),
    Buffer.concat([iv, cipher.getAuthTag(), bytes]),
  ]);
}
async function mailTransaction<T>(pool:Pool,tenant:string,work:(db:PoolClient)=>Promise<T>) {
  const db=await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SET LOCAL ROLE fsm_hub_mail_delivery');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)",[tenant]);
    const result=await work(db);
    await db.query('COMMIT');
    return result;
  } catch (e) {await db.query('ROLLBACK');throw e;} finally {db.release();}
}
export async function deliverHubMail(pool: Pool, tenant: string): Promise<boolean> {
  const address=platformAddress(),secret=process.env.RESEND_API_KEY;
  if (!address || !secret) throw new Error('Verified sender and Resend API credentials are required');
  const claimed=await mailTransaction(pool,tenant,async db=>{
    const row=(await db.query(`SELECT id,encrypted_envelope,attempt_count FROM fsm_hub_mail.deliveries WHERE tenant_id=$1
      AND due_at<=now() AND acknowledged_at IS NULL AND dead_at IS NULL ORDER BY due_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,[tenant])).rows[0];
    if (!row) return false;
    if((await db.query('SELECT fsm.suppress_stale_invoice_mail($1,$2) suppressed',[tenant,row.id])).rows[0].suppressed) return true;
    const currentKey=key();
    let mail:Mail;
    try {mail=openEnvelope(row.encrypted_envelope,currentKey);} catch {
      await db.query('UPDATE fsm_hub_mail.deliveries SET dead_at=now() WHERE tenant_id=$1 AND id=$2',[tenant,row.id]);return true;
    }
    await db.query("UPDATE fsm_hub_mail.deliveries SET due_at=now()+interval '2 minutes',attempt_count=attempt_count+1 WHERE tenant_id=$1 AND id=$2",[tenant,row.id]);
    return {id:row.id,attempt:row.attempt_count+1,mail};
  });
  if(typeof claimed==='boolean') return claimed;
  const {id,attempt,mail}=claimed;
  let ok=false;
  try {
    ok=(await fetch('https://api.resend.com/emails',{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),
      headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json','Idempotency-Key':id},
      body:JSON.stringify({from:mail.senderName?platformSender(mail.senderName,address):address,to:[mail.recipient],subject:mail.subject,
        text:mail.body,reply_to:mail.replyTo,attachments:mail.attachments})})).ok;
  } catch { /* Retry with the same provider idempotency key. */ }
  await mailTransaction(pool,tenant,db=>db.query(`UPDATE fsm_hub_mail.deliveries SET acknowledged_at=CASE WHEN $3 THEN now() END,
    dead_at=CASE WHEN NOT $3 AND attempt_count>=8 THEN now() END,due_at=now()+make_interval(secs=>power(2,least(10,attempt_count))::int),
    encrypted_envelope=CASE WHEN $3 THEN ''::bytea ELSE encrypted_envelope END WHERE tenant_id=$1 AND id=$2 AND attempt_count=$4`,[tenant,id,ok,attempt]));
  return true;
}
export async function drainHubMail(pool:Pool,tenant:string) {
  if(process.env.FSM_HUB_MAIL_MODE==='production') await deliverHubMail(pool,tenant);
}
if (import.meta.main) {
  const url = process.env.FSM_HUB_MAIL_DATABASE_URL,
    tenants = process.env.FSM_WORKER_TENANTS?.split(',').map((x) => x.trim());
  if (!url) throw new Error('Set the mail database connection.');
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
      const active=tenants ?? (await pool.query('SELECT fsm.list_active_worker_tenants() id')).rows.map(r=>r.id);
      for (const tenant of active) {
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
