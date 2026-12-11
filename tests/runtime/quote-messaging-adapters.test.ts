import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { PoolClient } from 'pg';
import {
  ProductionQuoteMessenger,
  verifyTwilioDelivery,
  verifyResendDelivery
} from '../../packages/connectors/src/quote-messenger.ts';

test('production quote messaging sends real Resend and Twilio request formats, validates signatures, and handles ambiguous transport results', async () => {
  const oldFetch = globalThis.fetch,
    env = ['FSM_QUOTE_MESSAGES_MODE', 'FSM_QUOTE_MESSAGING_ACCOUNTS', 'FSM_QUOTE_WEBHOOK_ORIGIN'] as const;
  const original = Object.fromEntries(env.map((k) => [k, process.env[k]])),
    t = randomUUID(),
    id = randomUUID();
  const sid = 'AC' + '2'.repeat(32),
    secret = 'example-local-key',
    svix = Buffer.from('example-private-hook-secret');
  process.env.FSM_QUOTE_MESSAGES_MODE = 'production';
  process.env.FSM_QUOTE_WEBHOOK_ORIGIN = 'https://callbacks.example.test';
  process.env.FSM_QUOTE_MESSAGING_ACCOUNTS = JSON.stringify({
    [t]: {
      emailFrom: 'Service <team@example.test>',
      smsFrom: '+15085550105',
      twilioAccountSid: sid,
      twilioAuthToken: secret,
      resendKey: 'local-fixture',
      resendWebhookSecret: 'whsec_' + svix.toString('base64')
    }
  });
  const requests: { url: string; init: RequestInit }[] = [];
  try {
    globalThis.fetch = async (url, init) => {
      requests.push({ url: String(url), init: init! });
      return Response.json({ id: 'email-1', sid: 'sms-1' });
    };
    const messenger = new ProductionQuoteMessenger(),
      db = {
      getTransactionStatus: () => 'I',
      query: async (sql: string) => {
        if (sql.includes('FROM tenants')) return { rows: [] };
        assert.match(sql, /fsm\.reserve_sms_segments/);
        return { rows: [{ allowed: true }] };
      },
    } as unknown as PoolClient;
    const base = {
      tenantId: t,
      id,
      recipient: 'a@example.test',
      body: 'View your estimate',
      subject: 'Estimate',
      files: [{ name: 'Estimate.pdf', mime: 'application/pdf', bytes: Buffer.from('%PDF-1.7') }]
    };
    assert.deepEqual(await messenger.send(db, { ...base, channel: 'email' }), {
      state: 'sent',
      providerRef: 'email-1'
    });
    assert.equal(requests[0].url, 'https://api.resend.com/emails');
    assert.equal(new Headers(requests[0].init.headers).get('idempotency-key'), id);
    assert.equal(
      JSON.parse(String(requests[0].init.body)).attachments[0].content,
      base.files[0].bytes.toString('base64')
    );
    const sms = { ...base, channel: 'sms' as const, recipient: '+15085550999', files: [] };
    assert.deepEqual(await messenger.send(db, sms), { state: 'sent', providerRef: 'sms-1' });
    const encoded = new URLSearchParams(String(requests[1].init.body)),
      callback = 'https://callbacks.example.test/webhooks/quotes/twilio/' + t + '/' + id;
    assert.equal(encoded.get('StatusCallback'), callback);
    assert.equal(encoded.get('To'), sms.recipient);
    assert.match(String(new Headers(requests[1].init.headers).get('authorization')), /^Basic /);
    const body = new URLSearchParams({ AccountSid: sid, MessageSid: 'sms-1', MessageStatus: 'delivered' });
    const signature = createHmac('sha1', secret)
      .update(
        callback +
          [...body.keys()]
            .sort()
            .map((k) => k + body.get(k))
            .join('')
      )
      .digest('base64');
    assert(verifyTwilioDelivery(t, id, body, signature));
    assert(!verifyTwilioDelivery(t, randomUUID(), body, signature));
    const payload = '{"type":"email.sent"}',
      now = 1800000000000,
      timestamp = String(now / 1000),
      msgId = 'msg_a';
    const sig =
      'v1,' +
      createHmac('sha256', svix)
        .update(msgId + '.' + timestamp + '.' + payload)
        .digest('base64');
    assert(verifyResendDelivery(t, msgId, timestamp, payload, sig, now));
    assert(!verifyResendDelivery(t, msgId, timestamp, payload + ' ', sig, now));
    assert(!verifyResendDelivery(t, msgId, timestamp, payload, sig, now + 301000));
    globalThis.fetch = async () => {
      throw new Error('response lost');
    };
    assert.equal((await messenger.send(db, sms)).state, 'uncertain');
    assert.equal((await messenger.send(db, { ...base, channel: 'email' })).state, 'retryable');
  } finally {
    globalThis.fetch = oldFetch;
    for (const k of env) {
      if (original[k] === undefined) delete process.env[k];
      else process.env[k] = original[k];
    }
  }
});
