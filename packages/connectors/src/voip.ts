import { createHash, createHmac, randomUUID } from 'node:crypto';
import { escapeXml, phoneOrigin, telephonyMode } from './telephony.ts';
import { fixtureAudio, localVoicePhrases } from './voice-agent.ts';
import { linear } from './receptionist-audio.ts';
import { twilioAccount } from './vehicle-sms.ts';

export const voipPath = (tenant: string, operation: string) => '/webhooks/voip/' + tenant + '/' + operation;
export function memberEndpoint(tenant: string, id: string) {
  const endpoints = JSON.parse(process.env.FSM_VOIP_ENDPOINTS ?? '{}') as Record<
    string,
    Record<string, string>
  >;
  const number = endpoints[tenant]?.[id];
  return number && /^\+[1-9]\d{6,14}$/.test(number)
    ? number
    : 'client:' + tenant.replaceAll('-', '') + '_' + id.replaceAll('-', '');
}
export function browserVoiceToken(tenant: string, member: string) {
  if (telephonyMode() === 'simulator') return null;
  const identity = memberEndpoint(tenant, member);
  if (!identity.startsWith('client:')) return null;
  const account = twilioAccount(tenant),
    keys = JSON.parse(process.env.FSM_VOIP_SIGNING_KEYS ?? '{}')[tenant];
  if (!account || !keys?.keySid || !keys.secret)
    throw new Error('Configure a Twilio Voice API signing key for this workspace.');
  const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url'),
    now = Math.floor(Date.now() / 1000);
  const jwt =
    encode({ alg: 'HS256', typ: 'JWT', cty: 'twilio-fpa;v=1' }) +
    '.' +
    encode({
      iss: keys.keySid,
      sub: account.accountSid,
      jti: keys.keySid + '-' + randomUUID(),
      iat: now,
      nbf: now,
      exp: now + 3600,
      grants: { identity: identity.slice(7), voice: { incoming: { allow: true } } },
    });
  return jwt + '.' + createHmac('sha256', keys.secret).update(jwt).digest('base64url');
}
export async function dialVoip(tenant: string, key: string, from: string, to: string, member: string) {
  if (telephonyMode() === 'simulator')
    return (
      'CA' +
      createHash('sha256')
        .update(tenant + '/' + key)
        .digest('hex')
        .slice(0, 32)
    );
  const account = twilioAccount(tenant);
  if (!account) throw new Error('Configure this workspace’s Twilio account.');
  const callback = phoneOrigin() + voipPath(tenant, 'status');
  const body = new URLSearchParams({
    From: from,
    To: memberEndpoint(tenant, member),
    StatusCallback: callback,
    Twiml:
      '<Response><Dial callerId="' +
      escapeXml(from) +
      '" record="record-from-answer" recordingStatusCallback="' +
      escapeXml(callback) +
      '"><Number>' +
      escapeXml(to) +
      '</Number></Dial></Response>',
  });
  for (const event of ['answered', 'completed']) body.append('StatusCallbackEvent', event);
  const res = await fetch(
    'https://api.twilio.com/2010-04-01/Accounts/' + encodeURIComponent(account.accountSid) + '/Calls.json',
    {
      method: 'POST',
      headers: {
        Authorization:
          'Basic ' + Buffer.from(account.accountSid + ':' + account.authToken).toString('base64'),
      },
      body,
      signal: AbortSignal.timeout(10000),
    },
  );
  if (!res.ok) throw new Error('Twilio could not place the call (' + res.status + ').');
  const data = (await res.json()) as { sid?: string };
  if (!data.sid) throw new Error('Missing provider call ID.');
  return data.sid;
}
function simulatedPhrase(audio: string) {
  const phrases = ['request', 'human', 'move'] as const;
  return phrases[createHash('sha256').update(audio).digest()[0] % phrases.length];
}
export async function voicemailAudio(t: string, ref: string) {
  if (telephonyMode() === 'simulator') {
    const samples = await fixtureAudio(simulatedPhrase(ref)),
      wav = Buffer.alloc(44 + samples.length * 2);
    wav.write('RIFF');
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24);
    wav.writeUInt32LE(16000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(samples.length * 2, 40);
    samples.forEach((sample, n) => wav.writeInt16LE(linear(sample), 44 + n * 2));
    return wav;
  }
  const account = twilioAccount(t);
  const recording = /\/(RE[a-f0-9]{32})(?:\.wav)?$/i.exec(ref)?.[1];
  if (!account || !recording) throw new Error('Recording unavailable.');
  const res = await fetch(
    'https://api.twilio.com/2010-04-01/Accounts/' +
      encodeURIComponent(account.accountSid) +
      '/Recordings/' +
      recording +
      '.wav',
    {
      headers: {
        Authorization:
          'Basic ' + Buffer.from(account.accountSid + ':' + account.authToken).toString('base64'),
      },
      signal: AbortSignal.timeout(10000),
    },
  );
  if (!res.ok) throw new Error('Recording unavailable.');
  return Buffer.from(await res.arrayBuffer());
}
export function voicemailTranscript(audio: string, transcript?: string) {
  if (transcript?.trim()) return transcript.trim();
  return telephonyMode() === 'simulator' ? localVoicePhrases[simulatedPhrase(audio)] : null;
}
