import { AsyncLocalStorage } from 'node:async_hooks';
import { type SmsReservation, reserveSmsBody, reserveSmsSegments, reserveImmediateSms, platformAddress, platformSender, providerToken, senderSettings } from '../../domains/src/comms-provisioning.ts';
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
type Account = {emailFrom?:string;resendKey?:string;resendWebhookSecret?:string;smsFrom?:string;twilioAccountSid?:string;twilioAuthToken?:string;reply?:string};
const webhookAccount = new AsyncLocalStorage<{tenant:string;account:Account}>();
export async function withTwilioWebhookAccount(db:PoolClient,t:string) {
  const s=await senderSettings(db,t);
  const account:Account | undefined=s?.sid ? {twilioAccountSid:s.sid,smsFrom:s.phone,twilioAuthToken:s.simulated?undefined:(await providerToken(db,t))??undefined} : undefined;
  return (next:()=>void)=>account ? webhookAccount.run({tenant:t,account},next) : next();
}
function config(t: string) {
  const scoped=webhookAccount.getStore();
  if (scoped?.tenant===t) return scoped.account;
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
export function quoteSenderAvailable(t: string, ch: Channel): boolean;
export function quoteSenderAvailable(t: string, ch: Channel, db: PoolClient): Promise<boolean>;
export function quoteSenderAvailable(t: string, ch: Channel, db?:PoolClient): boolean | Promise<boolean> {
  if (db) return tenantSenderAvailable(db,t,ch);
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
    ? !!((a?.emailFrom && a.resendKey) || (platformAddress() && process.env.RESEND_API_KEY))
    : !!(a?.smsFrom && a.twilioAccountSid && a.twilioAuthToken);
}
export function canUseCampaignSender(t:string,address:string):boolean;
export function canUseCampaignSender(t:string,address:string,db:PoolClient):Promise<boolean>;
export function canUseCampaignSender(t:string,address:string,db?:PoolClient):boolean|Promise<boolean>{
 if(db) return senderSettings(db,t).then(s=>
   canUseCampaignSender(t,address) || (!!platformAddress() && !!process.env.RESEND_API_KEY && !!s?.reply && s.reply.toLowerCase()===address.toLowerCase()));

 if(!production())return true;
 const from=config(t)?.emailFrom || platformAddress(),actual=from.match(/<([^<>]+)>$/)?.[1]??from;
 return actual.trim().toLowerCase()===address.toLowerCase()&&quoteSenderAvailable(t,'email');
}
export async function tenantSenderAvailable(db:PoolClient,t:string,ch:Channel) {
  if (!production() || ch==='email') return quoteSenderAvailable(t,ch);
  const s=await senderSettings(db,t);
  if (!s?.sid) return quoteSenderAvailable(t,ch);
  try { quoteWebhookOrigin(); } catch { return false; }
  return !!s.phone && s.state==='verified' && !s.simulated;
}
export async function tenantSmsSender(db:PoolClient,t:string,country:string) {
  if (!production()) return noticeSmsSender(t,country);
  const s=await senderSettings(db,t);
  return s?.sid ? s.state==='verified' && !s.simulated ? s.phone : null : noticeSmsSender(t,country);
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
  async send(db: PoolClient, m: Envelope): Promise<DeliveryResult> {
    return (await this.prepareWithReservation(db, m, reserveImmediateSms))();
  }
  async prepare(db:PoolClient,m:Envelope):Promise<()=>Promise<DeliveryResult>> {
    return this.prepareWithReservation(db, m, reserveSmsSegments);
  }
  private async prepareWithReservation(db: PoolClient, m: Envelope, reserve: SmsReservation): Promise<()=>Promise<DeliveryResult>> {
    const settings=typeof db?.query==='function' ? await senderSettings(db,m.tenantId) : undefined;
    const legacy=config(m.tenantId);
    let a:Account|undefined=legacy;
    if (m.channel==='sms' && settings?.sid) {
      a=settings.state==='verified' && !settings.simulated && settings.phone ?
        {smsFrom:settings.phone,twilioAccountSid:settings.sid,twilioAuthToken:(await providerToken(db,m.tenantId))??undefined} : undefined;
    } else if (m.channel==='email' && platformAddress() && process.env.RESEND_API_KEY && !(legacy?.emailFrom && legacy.resendKey)) {
      a={emailFrom:platformSender(settings?.name??''),resendKey:process.env.RESEND_API_KEY,reply:settings?.reply};
    }
    if(m.channel==='sms' && m.callbackKind!=='transactional') {
      try {quoteWebhookOrigin();} catch {a=undefined;}
    }
    if (m.channel === 'sms' && a?.smsFrom && a.twilioAccountSid && a.twilioAuthToken &&
        !await reserveSmsBody(db, m.tenantId, m.id, m.body, reserve))
      return async () => ({ state: 'rejected', code: 'sms_quota_exceeded' });
    return ()=>this.dispatch(a,m);
  }
  private async dispatch(a:Account|undefined,m:Envelope): Promise<DeliveryResult> {
    if (!a || (m.channel==='email' ? !a.emailFrom || !a.resendKey : !a.smsFrom || !a.twilioAccountSid || !a.twilioAuthToken))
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
          ...(m.cc?.length?{cc:m.cc}:{}),...(m.bcc?.length?{bcc:m.bcc}:{}),...((m.replyTo || a.reply)?{reply_to:m.replyTo || a.reply}:{}),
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
export async function prepareDispatch(db:PoolClient,m:Envelope,rail:QuoteMessenger=configuredQuoteMessenger()) {
  if (rail instanceof ProductionQuoteMessenger) return rail.prepare(db,m);
  return (transaction:<T>(work:(client:PoolClient)=>Promise<T>)=>Promise<T>)=>transaction(client=>rail.send(client,m));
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
  const secret = config(t)?.resendWebhookSecret ?? process.env.RESEND_WEBHOOK_SECRET;
  if (!secret?.startsWith('whsec_')) return false;
  const sig = createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
    .update(id + '.' + ts + '.' + raw)
    .digest('base64');
  return signatures.split(/\s+/).some((s) => s.startsWith('v1,') && equal(s.slice(3), sig));
}

export function noticeSmsSender(tenant:string,country:string){return production()?config(tenant)?.smsFrom??null:({US:'+16175550100',CA:'+14165550100',GB:'+447700900123'} as Record<string,string>)[country]??null;}
export function verifyNoticeInbound(t:string,url:string,values:URLSearchParams,signature:string){if(!production())return false;const a=config(t);if(!a?.twilioAuthToken||values.get('AccountSid')!==a.twilioAccountSid||values.get('To')!==a.smsFrom)return false;let raw=url;for(const key of Array.from(new Set(values.keys())).sort())for(const v of Array.from(new Set(values.getAll(key))).sort())raw+=key+v;return equal(createHmac('sha1',a.twilioAuthToken).update(raw).digest('base64'),signature);}
