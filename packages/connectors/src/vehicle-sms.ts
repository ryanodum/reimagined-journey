import { createHmac, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
export interface ArrivalEnvelope {
  tenant: string;
  id: string;
  to: string;
  body: string;
  nonce: Buffer;
}
export interface SmsResult {
  state: 'accepted' | 'delivered' | 'retryable' | 'failed' | 'uncertain';
  ref?: string;
}
export interface ArrivalSms {
  send(db: PoolClient, envelope: ArrivalEnvelope): Promise<SmsResult>;
}
export function smsMode() {
  const mode = process.env.FSM_VEHICLE_SMS_MODE ?? 'simulator';
  if (
    !['production', 'simulator'].includes(mode) ||
    (process.env.NODE_ENV === 'production' && mode !== 'production')
  )
    throw new Error('Configure vehicle SMS delivery mode');
  return mode;
}
export function twilioAccount(tenant: string) {
  return (
    JSON.parse(process.env.FSM_TWILIO_ACCOUNTS ?? '{}') as Record<
      string,
      { accountSid: string; authToken: string; from: string }
    >
  )[tenant];
}
export function arrivalSenderAvailable(tenant: string): boolean {
  if (smsMode() === 'simulator') return true;
  try {
    const account = twilioAccount(tenant);
    return (
      /^AC[0-9a-f]{32}$/i.test(account?.accountSid ?? '') &&
      !!account?.authToken &&
      !!account?.from &&
      !!origin()
    );
  } catch {
    return false;
  }
}
function path(t: string, id: string) {
  return '/webhooks/vehicle/' + t + '/' + id;
}
function origin() {
  const mode = smsMode(),
    url = new URL(
      mode === 'production'
        ? (process.env.FSM_PUBLIC_WEBHOOK_ORIGIN ?? '')
        : (process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:4000')
    );
  if (
    url.search ||
    url.hash ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    (mode === 'production'
      ? url.protocol !== 'https:'
      : !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
  )
    throw new Error('Configure a trusted vehicle SMS callback origin');
  return url.origin;
}
function equal(a: string, b: string) {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
export function verifyVehicleSms(
  t: string,
  id: string,
  params: URLSearchParams,
  signature: string,
  nonce: Buffer
) {
  const mode = smsMode(),
    a = mode === 'production' ? twilioAccount(t) : null;
  if (mode === 'production' && (!a?.authToken || params.get('AccountSid') !== a.accountSid)) return false;
  if ([...params.keys()].some((key) => params.getAll(key).length !== 1)) return false;
  const url = origin() + path(t, id),
    fields = [...params.keys()]
      .sort()
      .map((k) => k + params.get(k))
      .join('');
  return equal(
    signature,
    createHmac(mode === 'production' ? 'sha1' : 'sha256', mode === 'production' ? a!.authToken : nonce)
      .update(url + fields)
      .digest('base64')
  );
}
export class TwilioArrivalSms implements ArrivalSms {
  async send(_db: PoolClient, m: ArrivalEnvelope): Promise<SmsResult> {
    const a = twilioAccount(m.tenant);
    if (!/^AC[0-9a-f]{32}$/i.test(a?.accountSid ?? '') || !a.authToken || !a.from) return { state: 'failed' };
    try {
      const res = await fetch(
        'https://api.twilio.com/2010-04-01/Accounts/' + a.accountSid + '/Messages.json',
        {
          method: 'POST',
          headers: {
            authorization: 'Basic ' + Buffer.from(a.accountSid + ':' + a.authToken).toString('base64'),
            'content-type': 'application/x-www-form-urlencoded'
          },
          body: new URLSearchParams({
            From: a.from,
            To: m.to,
            Body: m.body,
            StatusCallback: origin() + path(m.tenant, m.id)
          }),
          signal: AbortSignal.timeout(7000)
        }
      );
      if (res.status === 429) return { state: 'retryable' };
      if (!res.ok) return { state: res.status >= 500 ? 'uncertain' : 'failed' };
      const body = (await res.json()) as { sid?: string };
      return /^SM[0-9a-f]{32}$/i.test(body.sid ?? '')
        ? { state: 'accepted', ref: body.sid }
        : { state: 'uncertain' };
    } catch {
      return { state: 'uncertain' };
    }
  }
}
export class SimulatedArrivalSms implements ArrivalSms {
  async send(db: PoolClient, m: ArrivalEnvelope): Promise<SmsResult> {
    const ref = 'SM' + m.id.replaceAll('-', '');
    await db.query(
      'INSERT INTO vehicle_sms_sim_mailbox(tenant_id,id,recipient,body) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      [m.tenant, m.id, m.to, m.body]
    );
    const target = origin() + path(m.tenant, m.id),
      params = new URLSearchParams({ MessageSid: ref, MessageStatus: 'delivered' });
    const signature = createHmac('sha256', m.nonce)
      .update(target + 'MessageSid' + ref + 'MessageStatusdelivered')
      .digest('base64');
    try {
      const response = await fetch(target, {
        method: 'POST',
        headers: {
          'X-Fieldwork-Sim-Signature': signature,
          'content-type': 'application/x-www-form-urlencoded'
        },
        body: params,
        signal: AbortSignal.timeout(5000)
      });
      return response.ok ? { state: 'delivered', ref } : { state: 'retryable' };
    } catch {
      return { state: 'retryable' };
    }
  }
}
