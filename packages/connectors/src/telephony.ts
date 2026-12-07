import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { twilioAccount, type SmsResult } from './vehicle-sms.ts';
export type TelephonyMode = 'simulator' | 'production';
export function telephonyMode(): TelephonyMode {
  const value = process.env.FSM_TELEPHONY_MODE ?? 'simulator';
  if (
    (value !== 'production' && value !== 'simulator') ||
    (value === 'simulator' && process.env.NODE_ENV === 'production')
  )
    throw new Error('Configure the telephony provider');
  return value;
}
export function phoneOrigin(mode:TelephonyMode=telephonyMode()) {
  const sim = mode === 'simulator';
  const url = new URL(
    sim
      ? (process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:4000')
      : (process.env.FSM_PUBLIC_WEBHOOK_ORIGIN ?? '')
  );
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    (!sim && url.protocol !== 'https:') ||
    (sim && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  )
    throw new Error('Invalid telephony callback origin');
  return url.origin;
}
export const providerPath = (
  tenant: string,
  name: 'call' | 'sms' | 'terminal' | 'transfer' | 'delivery',
  id?: string
) => `/webhooks/telephony/${tenant}/${name}${id ? '/' + id : ''}`;
export function signPhone(
  key: Buffer | string,
  url: string,
  fields: URLSearchParams,
  mode: TelephonyMode
) {
  const canonical = [...fields.keys()]
    .sort()
    .map((k) => k + fields.get(k))
    .join('');
  return createHmac(mode === 'production' ? 'sha1' : 'sha256', key)
    .update(url + canonical)
    .digest('base64');
}
export async function localKey(db: PoolClient, t: string) {
  const row = (
    await db.query<{ secret: Buffer }>('SELECT secret FROM comms_simulator_keys WHERE tenant_id=$1', [t])
  ).rows[0];
  if (!row) throw new Error('Simulator credentials unavailable');
  return row.secret;
}
export async function providerVerified(
  db: PoolClient,
  t: string,
  url: string,
  fields: URLSearchParams,
  sig?: string,
  mode:TelephonyMode=telephonyMode()
) {
  if (!sig || sig.length > 128 || [...fields.keys()].some((k) => fields.getAll(k).length !== 1))
    return false;
  const a = mode === 'production' ? twilioAccount(t) : undefined;
  if (
    mode === 'production' &&
    (!a?.authToken || (fields.has('AccountSid') && fields.get('AccountSid') !== a.accountSid))
  )
    return false;
  const expected = Buffer.from(signPhone(a?.authToken ?? (await localKey(db, t)), url, fields, mode)),
    given = Buffer.from(sig);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
export async function simCallback(key: Buffer, path: string, body: Record<string, string>) {
  if (telephonyMode() !== 'simulator') throw new Error('Local telephony is disabled');
  const url = phoneOrigin() + path,
    form = new URLSearchParams(body);
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-fsm-telephony-signature': signPhone(key, url, form, 'simulator')
    },
    body: form,
    signal: AbortSignal.timeout(6500)
  });
}
export function escapeXml(value: string) {
  return value.replace(
    /[<>&'\"]/g,
    (x) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[x]!
  );
}
export interface NumberRegistration {
  providerId: string;
  number: string;
}
export interface TextEnvelope {
  tenant: string;
  id: string;
  from: string;
  to: string;
  body: string;
  mediaUrls?: string[];
}
export interface TransferEnvelope {
  tenant: string;
  conversation: string;
  callSid: string;
  destination: string;
  from: string;
}
export interface TelephonyRail {
  registerNumber(tenant: string, number: string): Promise<NumberRegistration>;
  announceVerification(
    db: PoolClient,
    tenant: string,
    from: string,
    to: string,
    code: string
  ): Promise<void>;
  send(db: PoolClient, m: TextEnvelope): Promise<SmsResult>;
  transfer(localKey: Buffer | null, m: TransferEnvelope): Promise<'submitted' | 'failed' | 'uncertain'>;
}
export async function twilio(t: string, path: string, params: URLSearchParams, method = 'POST') {
  const a = twilioAccount(t);
  if (!/^AC[0-9a-f]{32}$/i.test(a?.accountSid ?? '') || !a.authToken)
    throw new Error('Configure the Twilio account');
  const url = 'https://api.twilio.com/2010-04-01/Accounts/' + a.accountSid + '/' + path;
  return fetch(method === 'GET' ? url + '?' + params : url, {
    method,
    headers: {
      authorization: 'Basic ' + Buffer.from(a.accountSid + ':' + a.authToken).toString('base64'),
      'content-type': 'application/x-www-form-urlencoded'
    },
    ...(method === 'GET' ? {} : { body: params }),
    signal: AbortSignal.timeout(8000)
  });
}
export class TwilioTelephony implements TelephonyRail {
  async announceVerification(_db: PoolClient, t: string, from: string, to: string, code: string) {
    const digits = code.split('').join(', ');
    const xml =
      '<Response><Say>Your Fieldwork telephone verification code is ' +
      digits +
      '. Again, ' +
      digits +
      '.</Say></Response>';
    const response = await twilio(
      t,
      'Calls.json',
      new URLSearchParams({ From: from, To: to, Twiml: xml, Timeout: '25' })
    );
    if (!response.ok) throw new Error('Telephone confirmation could not be delivered.');
  }
  async registerNumber(t: string, n: string) {
    const r = await twilio(
      t,
      'IncomingPhoneNumbers.json',
      new URLSearchParams({ PhoneNumber: n, PageSize: '1' }),
      'GET'
    );
    if (!r.ok) throw new Error('Number ownership could not be confirmed');
    const numbers = (
      (await r.json()) as { incoming_phone_numbers?: { sid: string; phone_number: string }[] }
    ).incoming_phone_numbers;
    const found = numbers?.find((x) => x.phone_number === n && /^PN[a-f0-9]{32}$/i.test(x.sid));
    if (!found) throw new Error('Use a number in the connected Twilio account');
    const update = await twilio(
      t,
      `IncomingPhoneNumbers/${found.sid}.json`,
      new URLSearchParams({
        VoiceUrl: phoneOrigin() + providerPath(t, 'call'),
        VoiceMethod: 'POST',
        SmsUrl: phoneOrigin() + providerPath(t, 'sms'),
        SmsMethod: 'POST',
        StatusCallback: phoneOrigin() + providerPath(t, 'terminal'),
        StatusCallbackMethod: 'POST'
      })
    );
    if (!update.ok) throw new Error('Twilio could not register the callbacks');
    return { providerId: found.sid, number: n };
  }
  async send(_db: PoolClient, m: TextEnvelope): Promise<SmsResult> {
    try {
      const p = new URLSearchParams({
        From: m.from,
        To: m.to,
        Body: m.body,
        StatusCallback: phoneOrigin() + providerPath(m.tenant, 'delivery', m.id)
      });
      for (const u of m.mediaUrls ?? []) p.append('MediaUrl', u);
      const r = await twilio(m.tenant, 'Messages.json', p);
      if (r.status === 429) return { state: 'retryable' };
      if (!r.ok) return { state: r.status >= 500 ? 'uncertain' : 'failed' };
      const { sid } = (await r.json()) as { sid: string };
      return /^SM[0-9a-f]{32}$/i.test(sid) ? { state: 'accepted', ref: sid } : { state: 'uncertain' };
    } catch {
      return { state: 'uncertain' };
    }
  }
  async transfer(_key: Buffer | null, m: TransferEnvelope) {
    try {
      const action = escapeXml(phoneOrigin() + providerPath(m.tenant, 'transfer', m.conversation));
      const xml = `<Response><Dial timeout="20" answerOnBridge="true" callerId="${escapeXml(m.from)}" action="${action}"><Number>${escapeXml(m.destination)}</Number></Dial></Response>`;
      const r = await twilio(m.tenant, `Calls/${m.callSid}.json`, new URLSearchParams({ Twiml: xml }));
      return r.ok ? 'submitted' : r.status < 500 ? 'failed' : 'uncertain';
    } catch {
      return 'uncertain';
    }
  }
}
export class SimulatedTelephony implements TelephonyRail {
  async announceVerification(db: PoolClient, t: string, _from: string, to: string, code: string) {
    await db.query(
      'INSERT INTO receptionist_sim_verification_calls(tenant_id,destination,announcement) VALUES($1,$2,$3)',
      [t, to, code]
    );
  }
  async registerNumber(_t: string, n: string) {
    return { providerId: 'local:' + n, number: n };
  }
  async send(db: PoolClient, m: TextEnvelope): Promise<SmsResult> {
    const sid = 'SM' + m.id.replaceAll('-', '');
    await db.query(
      'INSERT INTO comms_sim_sms_mailbox(tenant_id,id,recipient,body,media_hashes) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
      [
        m.tenant,
        m.id,
        m.to,
        m.body,
        await Promise.all(
          (m.mediaUrls ?? []).map(async (u) => {
            if (new URL(u).origin !== phoneOrigin())
              throw new Error('Unexpected simulator media origin');
            const res = await fetch(u, { redirect: 'error', signal: AbortSignal.timeout(5000) });
            if (!res.ok) throw new Error('Provider could not retrieve media');
            return createHash('sha256')
              .update(new Uint8Array(await res.arrayBuffer()))
              .digest('hex');
          })
        )
      ]
    );
    const r = await simCallback(await localKey(db, m.tenant), providerPath(m.tenant, 'delivery', m.id), {
      MessageSid: sid,
      MessageStatus: 'delivered'
    });
    return r.ok ? { state: 'delivered', ref: sid } : { state: 'retryable' };
  }
  async transfer(key: Buffer | null, m: TransferEnvelope) {
    if (!key) return 'failed';
    const answering = (process.env.FSM_TELEPHONY_SIM_ANSWERED_NUMBERS ?? '').split(',').map(n => n.trim());
    const res = await simCallback(key, providerPath(m.tenant, 'transfer', m.conversation), {
      CallSid: m.callSid,
      DialCallStatus: answering.includes(m.destination) ? 'completed' : 'no-answer',
      To: m.from
    });
    return res.ok ? 'submitted' : 'failed';
  }
}
export function telephony(): TelephonyRail {
  return telephonyMode() === 'production' ? new TwilioTelephony() : new SimulatedTelephony();
}
