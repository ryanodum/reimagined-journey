import { createHash, createHmac, randomUUID } from 'node:crypto';
import {
  escapeXml,
  phoneOrigin,
  telephonyMode,
  twilio,
  providerPath,
  type TelephonyMode,
} from './telephony.ts';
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
export function browserVoiceToken(tenant: string, member: string,mode=telephonyMode()) {
  if (mode === 'simulator') return null;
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
      grants: {
        identity: identity.slice(7),
        voice: {
          incoming: { allow: true },
          ...(keys.applicationSid ? { outgoing: { application_sid: keys.applicationSid } } : {}),
        },
      },
    });
  return jwt + '.' + createHmac('sha256', keys.secret).update(jwt).digest('base64url');
}
export async function dialVoip(
  tenant: string,
  key: string,
  from: string,
  to: string,
  member: string,
  mode = telephonyMode(),
  record = true,
) {
  if (mode === 'simulator')
    return (
      'CA' +
      createHash('sha256')
        .update(tenant + '/' + key)
        .digest('hex')
        .slice(0, 32)
    );
  const account = twilioAccount(tenant);
  if (!account) throw new Error('Configure this workspace’s Twilio account.');
  const callback = phoneOrigin(mode) + voipPath(tenant, 'status');
  const body = new URLSearchParams({
    From: from,
    To: memberEndpoint(tenant, member),
    StatusCallback: callback,
    Twiml:
      '<Response><Dial callerId="' +
      escapeXml(from) +
      '" record="' +
      (record ? 'record-from-answer' : 'do-not-record') +
      '" recordingStatusCallback="' +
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
export async function searchAvailableNumbers(t: string, mode: TelephonyMode, country: string, area: string) {
  if (!['US', 'CA', 'GB'].includes(country) || !/^\d{0,5}$/.test(area))
    throw new Error('Choose a country and numeric area code.');
  if (mode === 'simulator')
    return Array.from(
      { length: 10 },
      (_, i) =>
        (country === 'GB' ? '+44' + (area || '20') : '+1' + (area || '617')) +
        '55501' +
        String(i).padStart(2, '0'),
    );
  const params = new URLSearchParams({ VoiceEnabled: 'true', SmsEnabled: 'true', PageSize: '20' });
  if (area) params.set('AreaCode', area);
  const res = await twilio(t, 'AvailablePhoneNumbers/' + country + '/Local.json', params, 'GET');
  if (!res.ok) throw new Error('Number search unavailable.');
  return ((await res.json()).available_phone_numbers as { phone_number: string }[]).map(
    (n) => n.phone_number,
  );
}
export async function provisionPhoneNumber(t: string, mode: TelephonyMode, number: string) {
  if (mode === 'simulator') return 'PN' + createHash('sha256').update(number).digest('hex').slice(0, 32);
  const root = phoneOrigin(mode);
  const params = new URLSearchParams({
    PhoneNumber: number,
    VoiceUrl: root + providerPath(t, 'call'),
    SmsUrl: root + providerPath(t, 'sms'),
    StatusCallback: root + providerPath(t, 'terminal'),
  });
  // Recover purchases that succeeded at the carrier before the database committed.
  const owned = await twilio(
    t,
    'IncomingPhoneNumbers.json',
    new URLSearchParams({ PhoneNumber: number }),
    'GET',
  );
  if (!owned.ok) throw new Error('Unable to confirm number ownership.');
  const existing = (await owned.json()).incoming_phone_numbers.find(
    (n: { phone_number: string }) => n.phone_number === number,
  );
  if (existing && existing.voice_url !== params.get('VoiceUrl'))
    throw new Error('Number is already configured for another line.');
  const res = await twilio(
    t,
    existing
      ? 'IncomingPhoneNumbers/' + encodeURIComponent(existing.sid) + '.json'
      : 'IncomingPhoneNumbers.json',
    params,
  );
  if (!res.ok) throw new Error('Number no longer available.');
  return (await res.json()).sid as string;
}
export async function connectedChild(t: string, sid: string) {
  const response = await twilio(
    t,
    'Calls.json',
    new URLSearchParams({ ParentCallSid: sid, Status: 'in-progress' }),
    'GET',
  );
  const child = response.ok ? (await response.json()).calls[0]?.sid : null;
  if (!child) throw new Error('Wait until both parties have connected.');
  return child as string;
}
export async function conferenceControl(
  t: string,
  sid: string,
  key: string,
  direction: string,
  action: string,
  targets: string[],
  from: string,
) {
  if (!/^CA[0-9a-f]{32}$/i.test(sid)) throw new Error('Invalid provider call.');
  const name = 'fw-' + key;
  const lookup = async () => {
    const r = await twilio(
      t,
      'Conferences.json',
      new URLSearchParams({ FriendlyName: name, Status: 'in-progress' }),
      'GET',
    );
    if (!r.ok) throw new Error('Conference lookup unavailable.');
    return (await r.json()).conferences[0]?.sid as string | undefined;
  };
  let conference = await lookup();
  if (!conference) {
    const child = await connectedChild(t, sid);
    const bridge = (label: string) =>
      '<Dial><Conference beep="false" participantLabel="' +
      label +
      '" startConferenceOnEnter="true">' +
      name +
      '</Conference></Dial>';
    await redirectVoice(t, child, bridge(direction === 'inbound' ? 'staff' : 'customer'), 'production');
    await redirectVoice(t, sid, bridge(direction === 'inbound' ? 'customer' : 'staff'), 'production');
    for (let n = 0; n < 6 && !conference; n++) {
      await new Promise((r) => setTimeout(r, 200));
      conference = await lookup();
    }
    if (!conference) throw new Error('Conference is connecting. Try the control again.');
  }
  const path = 'Conferences/' + encodeURIComponent(conference) + '/Participants';
  const update = async (label: string, values: Record<string, string>) => {
    const r = await twilio(t, path + '/' + label + '.json', new URLSearchParams(values));
    if (!r.ok) throw new Error('Provider could not update participant.');
  };
  if (action === 'hold' || action === 'resume')
    return update('customer', { Hold: String(action === 'hold') });
  if (action === 'mute' || action === 'unmute') return update('staff', { Muted: String(action === 'mute') });
  if (action === 'finish_transfer') {
    const members = await twilio(t, path + '.json', new URLSearchParams(), 'GET');
    if (
      !members.ok ||
      !(await members.json()).participants.some(
        (p: { label?: string; status: string }) =>
          p.label?.startsWith('consult-') && p.status === 'connected',
      )
    )
      throw new Error('Wait for the transfer destination to answer.');
    await update('customer', { Hold: 'false' });
    const result = await twilio(t, path + '/staff.json', new URLSearchParams(), 'DELETE');
    if (!result.ok) throw new Error('Unable to disconnect transferring staff.');
    return;
  }
  if (action === 'warm') {
    await update('customer', { Hold: 'true' });
    for (const dest of targets) {
      const r = await twilio(
        t,
        path + '.json',
        new URLSearchParams({
          From: from,
          To: dest,
          Label: 'consult-' + targets.indexOf(dest),
          EarlyMedia: 'false',
          Beep: 'false',
        }),
      );
      if (!r.ok) {
        await update('customer', { Hold: 'false' });
        throw new Error('Consultation could not be connected.');
      }
    }
  }
}
export async function redirectVoice(t: string, sid: string, xml: string, mode: TelephonyMode) {
  if (mode === 'simulator') return;
  if (!/^CA[0-9a-f]{32}$/i.test(sid)) throw new Error('Call unavailable at provider.');
  const r = await twilio(
    t,
    'Calls/' + sid + '.json',
    new URLSearchParams({ Twiml: '<Response>' + xml + '</Response>' }),
  );
  if (!r.ok) throw new Error('Provider could not redirect the call.');
}
function simulatedPhrase(audio: string) {
  const phrases = ['request', 'human', 'move'] as const;
  return phrases[createHash('sha256').update(audio).digest()[0] % phrases.length];
}
export async function voicemailAudio(t: string, ref: string,mode=telephonyMode()) {
  if (mode === 'simulator') {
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
