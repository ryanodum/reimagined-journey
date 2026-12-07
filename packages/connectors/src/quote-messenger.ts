import type { PoolClient } from 'pg';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
type Channel = 'email' | 'sms';
export interface Envelope {
  tenantId: string;
  id: string;
  channel: Channel;
  callbackKind?: 'transactional' | 'quotes' | 'recurring' | 'retention' | 'automations' | 'books' | 'service-notices' | 'invoice-notices';
  recipient: string;
  subject: string;
  body: string;
  html?: string;
  cc?: string[]; bcc?: string[]; replyTo?: string;
  files: { name: string; mime: string; bytes: Buffer }[];
}
export type DeliveryResult =
  | { state: 'sent'; providerRef: string }
  | { state: 'retryable' | 'rejected' | 'uncertain'; code: string };
export interface QuoteMessenger {
  send(db: PoolClient, message: Envelope): Promise<DeliveryResult>;
}
function config(t: string) {
  let all: Record<
    string,
    {
      emailFrom?: string;
      smsFrom?: string;
      twilioAccountSid?: string;
      twilioAuthToken?: string;
      resendKey?: string;
      resendWebhookSecret?: string;
    }
  > = {};
  try {
    all = JSON.parse(process.env.FSM_QUOTE_MESSAGING_ACCOUNTS ?? '{}');
  } catch {
    throw new Error('Invalid quote messaging account configuration');
  }
  return all[t];
}
function production() {
  const mode = process.env.FSM_QUOTE_MESSAGES_MODE ?? 'simulator';
  if (
    (mode !== 'production' && mode !== 'simulator') ||
    (process.env.NODE_ENV === 'production' && mode !== 'production')
  )
    throw new Error('Select production quote messaging for production deployments');
  return mode === 'production';
}
export function quoteSenderAvailable(t: string, ch: Channel): boolean {
  if (!production()) return true;
  if (ch === 'sms') {
    try {
      quoteWebhookOrigin();
    } catch {
      return false;
    }
  }
  const a = config(t);
  return ch === 'email'
    ? !!(a?.emailFrom && a.resendKey)
    : !!(a?.smsFrom && a.twilioAccountSid && a.twilioAuthToken);
}
export function canUseCampaignSender(t:string,address:string){
 if(!production())return true;
 const from=config(t)?.emailFrom??'',actual=from.match(/<([^<>]+)>$/)?.[1]??from;
 return actual.trim().toLowerCase()===address.toLowerCase()&&quoteSenderAvailable(t,'email');
}
export async function simulatedMessagingFailure(db:PoolClient,m:Pick<Envelope,'tenantId'|'channel'|'recipient'>):Promise<Exclude<DeliveryResult,{state:'sent'}>|null>{
    const rule = (
      await db.query<{ outcome: 'retryable' | 'rejected' | 'uncertain' }>(
        `UPDATE quote_delivery_sim_rules SET remaining=remaining-1
    WHERE tenant_id=$1 AND channel=$2 AND recipient=$3 AND remaining>0 RETURNING outcome`,
        [m.tenantId, m.channel, m.recipient]
      )
    ).rows[0];
  return rule ? {state:rule.outcome,code:'simulated_'+rule.outcome} : null;
}
export class SandboxQuoteMessenger implements QuoteMessenger {
  async send(db: PoolClient, m: Envelope): Promise<DeliveryResult> {
    if (m.callbackKind === 'transactional') {
      await db.query('INSERT INTO transactional_sms_mailbox(tenant_id,id,recipient,body) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
        [m.tenantId,m.id,m.recipient,m.body]);
      return { state:'sent', providerRef:'sim-'+m.id };
    }
    const failure=await simulatedMessagingFailure(db,m);
    if(failure)return failure;
    if(m.callbackKind==='invoice-notices'){
      if(m.channel!=='sms')return{state:'rejected',code:'unsupported_invoice_channel'};
      await db.query('INSERT INTO invoice_sms_mailbox(tenant_id,id,recipient,message) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[m.tenantId,m.id,m.recipient,m.body]);
      return {state:'sent',providerRef:'sim-'+m.id};
    }
    if (m.callbackKind === 'service-notices') {
      const files=m.files.map(f=>({name:f.name,mime:f.mime,content:f.bytes.toString('base64')}));
      await db.query('INSERT INTO service_notice_sim_mailbox(tenant_id,id,channel,recipient,subject,body,html,files,cc,bcc,reply_to) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING',[m.tenantId,m.id,m.channel,m.recipient,m.subject,m.body,m.html??null,JSON.stringify(files),m.cc??[],m.bcc??[],m.replyTo??null]);
      return { state:'sent', providerRef:'sim-'+m.id };
    }
    await db.query(
      `INSERT INTO quote_delivery_sim_mailbox(tenant_id,id,channel,recipient,subject,body,reply_to,files) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
      [
        m.tenantId,
        m.id,
        m.channel,
        m.recipient,
        m.subject,
        m.body,
        m.replyTo??null,
        JSON.stringify(
          m.files.map((f) => ({
            name: f.name,
            mime: f.mime,
            bytes: f.bytes.byteLength,
            sha256: createHash('sha256').update(f.bytes).digest('hex')
          }))
        )
      ]
    );
    await db.query('INSERT INTO quote_sim_callbacks(tenant_id,id) VALUES($1,$2) ON CONFLICT DO NOTHING', [
      m.tenantId,
      m.id
    ]);
    return { state: 'sent', providerRef: 'sim-' + m.id };
  }
}
export class ProductionQuoteMessenger implements QuoteMessenger {
  async send(_db: PoolClient, m: Envelope): Promise<DeliveryResult> {
    const a = config(m.tenantId);
    if (!a || !quoteSenderAvailable(m.tenantId, m.channel))
      return { state: 'rejected', code: 'sender_unavailable' };
    const email = m.channel === 'email',
      url = email
        ? 'https://api.resend.com/emails'
        : 'https://api.twilio.com/2010-04-01/Accounts/' +
          encodeURIComponent(a.twilioAccountSid!) +
          '/Messages.json';
    const payload = email
      ? JSON.stringify({
          from: a.emailFrom,
          to: [m.recipient],
          ...(m.cc?.length?{cc:m.cc}:{}),...(m.bcc?.length?{bcc:m.bcc}:{}),...(m.replyTo?{reply_to:m.replyTo}:{}),
          subject: m.subject,
          text: m.body,
          ...(m.html?{html:m.html}:{}),
          tags: [{ name: 'message_id', value: m.id }],
          attachments: m.files.map((f) => ({
            filename: f.name,
            content: f.bytes.toString('base64'),
            content_type: f.mime
          }))
        })
      : new URLSearchParams({
          From: a.smsFrom!,
          To: m.recipient,
          Body: m.body,
          ...(m.callbackKind==='transactional' ? {} : {StatusCallback: new URL('/webhooks/' + (m.callbackKind ?? 'quotes') + '/twilio/' + m.tenantId + '/' + m.id, quoteWebhookOrigin())
            .href})
        }).toString();
    const headers: Record<string, string> = email
      ? {
          authorization: 'Bearer ' + a.resendKey,
          'content-type': 'application/json',
          'idempotency-key': m.id
        }
      : {
          authorization:
            'Basic ' + Buffer.from(a.twilioAccountSid + ':' + a.twilioAuthToken).toString('base64'),
          'content-type': 'application/x-www-form-urlencoded'
        };
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: payload,
        redirect: 'error',
        signal: AbortSignal.timeout(6000)
      });
      if (res.status === 429) return { state: 'retryable', code: 'rate_limited' };
      if (res.status >= 500)
        return { state: email ? 'retryable' : 'uncertain', code: 'provider_' + res.status };
      if (!res.ok) return { state: 'rejected', code: 'provider_' + res.status };
      const data = (await res.json()) as { id?: string; sid?: string };
      const ref = email ? data.id : data.sid;
      return typeof ref === 'string' && ref.length > 0
        ? { state: 'sent', providerRef: ref }
        : { state: email ? 'retryable' : 'uncertain', code: 'missing_receipt' };
    } catch {
      return { state: email ? 'retryable' : 'uncertain', code: 'transport_timeout' };
    }
  }
}
export function configuredQuoteMessenger(): QuoteMessenger {
  return production() ? new ProductionQuoteMessenger() : new SandboxQuoteMessenger();
}

export function quoteWebhookOrigin() {
  const url = new URL(process.env.FSM_QUOTE_WEBHOOK_ORIGIN ?? 'https://invalid.local');
  if (
    url.protocol !== 'https:' ||
    url.hostname === 'invalid.local' ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    url.username ||
    url.password
  )
    throw new Error('Configure an HTTPS quote webhook origin');
  return url.origin;
}
function equal(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
export function verifyTwilioDelivery(t: string, id: string, values: URLSearchParams, signature: string, kind: 'quotes' | 'recurring' | 'retention' | 'automations' | 'books' | 'service-notices' | 'invoice-notices' = 'quotes') {
  if (!production()) return false;
  const account = config(t);
  if (!account?.twilioAuthToken || account.twilioAccountSid !== values.get('AccountSid')) return false;
  let signed = new URL('/webhooks/' + kind + '/twilio/' + t + '/' + id, quoteWebhookOrigin()).href;
  for (const key of [...new Set(values.keys())].sort()) {
    for (const value of [...new Set(values.getAll(key))].sort()) signed += key + value;
  }
  return equal(createHmac('sha1', account.twilioAuthToken).update(signed).digest('base64'), signature);
}
export function verifyResendDelivery(
  t: string,
  id: string,
  ts: string,
  raw: string,
  signatures: string,
  now = Date.now()
) {
  if (!production() || !id || !/^[0-9]{10}$/.test(ts) || Math.abs(now / 1000 - Number(ts)) > 300)
    return false;
  const secret = config(t)?.resendWebhookSecret;
  if (!secret?.startsWith('whsec_')) return false;
  const sig = createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
    .update(id + '.' + ts + '.' + raw)
    .digest('base64');
  return signatures.split(/\s+/).some((s) => s.startsWith('v1,') && equal(s.slice(3), sig));
}

export function noticeSmsSender(tenant:string,country:string){return production()?config(tenant)?.smsFrom??null:({US:'+16175550100',CA:'+14165550100',GB:'+447700900123'} as Record<string,string>)[country]??null;}
export function verifyNoticeInbound(t:string,url:string,values:URLSearchParams,signature:string){if(!production())return false;const a=config(t);if(!a?.twilioAuthToken||values.get('AccountSid')!==a.twilioAccountSid||values.get('To')!==a.smsFrom)return false;let raw=url;for(const key of Array.from(new Set(values.keys())).sort())for(const v of Array.from(new Set(values.getAll(key))).sort())raw+=key+v;return equal(createHmac('sha1',a.twilioAuthToken).update(raw).digest('base64'),signature);}
