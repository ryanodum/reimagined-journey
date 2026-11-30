import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  TwilioTelephony,
  providerVerified,
  providerPath,
  signPhone
} from '../../packages/connectors/src/telephony.ts';
import { receivePhoneMedia } from '../../packages/connectors/src/phone-media.ts';
test('Twilio production registration, MMS, transfer and signed status use the bound account and HTTPS callback origin', async () => {
  const before = {
      mode: process.env.FSM_TELEPHONY_MODE,
      accounts: process.env.FSM_TWILIO_ACCOUNTS,
      origin: process.env.FSM_PUBLIC_WEBHOOK_ORIGIN
    },
    original = globalThis.fetch,
    t = randomUUID(),
    sid = 'AC' + '1'.repeat(32),
    secret = 'mock-auth-secret',
    number = '+16175550130',
    out = 'SM' + '2'.repeat(32),
    provider = 'PN' + '3'.repeat(32),
    call = 'CA' + '4'.repeat(32),
    id = randomUUID(),
    host = 'https://hooks.fieldwork.example';
  const requests: { url: string; headers: Headers; body: URLSearchParams; method: string }[] = [];
  process.env.FSM_TELEPHONY_MODE = 'production';
  process.env.FSM_PUBLIC_WEBHOOK_ORIGIN = host;
  process.env.FSM_TWILIO_ACCOUNTS = JSON.stringify({
    [t]: { accountSid: sid, authToken: secret, from: number }
  });
  const db = {} as PoolClient;
  try {
    globalThis.fetch = async (u, init) => {
      const url = String(u),
        req = {
          url,
          method: init?.method ?? 'GET',
          headers: new Headers(init?.headers),
          body: new URLSearchParams(init?.body as URLSearchParams)
        };
      requests.push(req);
      assert.equal(
        req.headers.get('authorization'),
        'Basic ' + Buffer.from(sid + ':' + secret).toString('base64')
      );
      assert(url.startsWith('https://api.twilio.com/2010-04-01/Accounts/' + sid + '/'));
      if (req.method === 'GET')
        return Response.json({ incoming_phone_numbers: [{ sid: provider, phone_number: number }] });
      if (url.endsWith('Messages.json')) return Response.json({ sid: out });
      return Response.json({ sid });
    };
    const rail = new TwilioTelephony();
    assert.equal((await rail.registerNumber(t, number)).providerId, provider);
    assert.equal(requests[1].body.get('VoiceUrl'), host + providerPath(t, 'call'));
    assert.equal(requests[1].body.get('SmsUrl'), host + providerPath(t, 'sms'));
    const media = host + '/sample-only.jpg';
    assert.deepEqual(
      await rail.send(db, {
        tenant: t,
        id,
        to: '+16175550133',
        from: number,
        body: 'Service photo',
        mediaUrls: [media]
      }),
      { state: 'accepted', ref: out }
    );
    assert.equal(requests[2].body.get('StatusCallback'), host + providerPath(t, 'delivery', id));
    assert.deepEqual(requests[2].body.getAll('MediaUrl'), [media]);
    assert.equal(
      await rail.transfer(null, {
        tenant: t,
        conversation: id,
        callSid: call,
        destination: '+16175550134',
        from: number
      }),
      'submitted'
    );
    assert.match(requests[3].body.get('Twiml')!, /answerOnBridge="true"/);
    assert(requests[3].body.get('Twiml')!.includes(host + providerPath(t, 'transfer', id)));
    const target = host + providerPath(t, 'delivery', id),
      params = new URLSearchParams({ AccountSid: sid, MessageSid: out, MessageStatus: 'delivered' }),
      signature = signPhone(secret, target, params, 'production');
    assert(await providerVerified(db, t, target, params, signature));
    params.set('MessageStatus', 'failed');
    assert.equal(await providerVerified(db, t, target, params, signature), false);
    params.append('AccountSid', sid);
    assert.equal(await providerVerified(db, t, target, params, signature), false);
    await assert.rejects(receivePhoneMedia(db, t, out, 'http://127.0.0.1/private', 'image/jpeg'), /source/);
    globalThis.fetch = async () => new Response(null, { status: 429 });
    assert.deepEqual(await rail.send(db, { tenant: t, id, to: number, from: number, body: 'Delayed' }), {
      state: 'retryable'
    });
    globalThis.fetch = async () => new Response(null, { status: 503 });
    assert.deepEqual(await rail.send(db, { tenant: t, id, to: number, from: number, body: 'Delayed' }), {
      state: 'uncertain'
    });
  } finally {
    globalThis.fetch = original;
    for (const [k, v] of Object.entries({
      FSM_TELEPHONY_MODE: before.mode,
      FSM_TWILIO_ACCOUNTS: before.accounts,
      FSM_PUBLIC_WEBHOOK_ORIGIN: before.origin
    })) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
