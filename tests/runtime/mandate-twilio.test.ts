import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { PoolClient } from 'pg';
import {
  ProductionQuoteMessenger,
  verifyTwilioDelivery,
} from '../../packages/connectors/src/quote-messenger.ts';

test('Twilio mandate sender binds delivery status to the tenant and recurring message endpoint', async (t) => {
  const tenant = randomUUID(),
    id = randomUUID(),
    sid = 'AC' + '1'.repeat(32),
    reference = 'SM' + '2'.repeat(32),
    key = randomUUID();
  const vars = [
    'FSM_QUOTE_MESSAGES_MODE',
    'FSM_QUOTE_MESSAGING_ACCOUNTS',
    'FSM_QUOTE_WEBHOOK_ORIGIN',
  ] as const;
  const old = Object.fromEntries(vars.map((v) => [v, process.env[v]]));
  try {
    process.env.FSM_QUOTE_MESSAGES_MODE = 'production';
    process.env.FSM_QUOTE_MESSAGING_ACCOUNTS = JSON.stringify({
      [tenant]: { smsFrom: '+15185550180', twilioAccountSid: sid, twilioAuthToken: key },
    });
    process.env.FSM_QUOTE_WEBHOOK_ORIGIN = 'https://messages.example.test';
    const callback = 'https://messages.example.test/webhooks/recurring/twilio/' + tenant + '/' + id;
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      assert.equal(url, 'https://api.twilio.com/2010-04-01/Accounts/' + sid + '/Messages.json');
      assert.equal(init.method, 'POST');
      const form = new URLSearchParams(String(init.body));
      assert.equal(form.get('StatusCallback'), callback);
      assert.equal(form.get('To'), '+15185550181');
      assert.equal(form.get('From'), '+15185550180');
      return Response.json({ sid: reference }, { status: 201 });
    });
    const sent = await new ProductionQuoteMessenger().send({
      getTransactionStatus: () => 'I',
      query: async (sql: string) => {
        if (sql.includes('FROM tenants')) return { rows: [] };
        assert.match(sql, /fsm\.reserve_sms_segments/);
        return { rows: [{ allowed: true }] };
      },
    } as unknown as PoolClient, {
      tenantId: tenant,
      id,
      channel: 'sms',
      callbackKind: 'recurring',
      recipient: '+15185550181',
      body: 'Review your payment authorization in Client Hub.',
      subject: '',
      files: [],
    });
    assert.deepEqual(sent, { state: 'sent', providerRef: reference });
    const body = new URLSearchParams({ AccountSid: sid, MessageSid: reference, MessageStatus: 'delivered' });
    const signature = createHmac('sha1', key)
      .update(callback + 'AccountSid' + sid + 'MessageSid' + reference + 'MessageStatusdelivered')
      .digest('base64');
    assert(verifyTwilioDelivery(tenant, id, body, signature, 'recurring'));
    assert(!verifyTwilioDelivery(tenant, id, body, signature, 'quotes'));
    assert(!verifyTwilioDelivery(tenant, randomUUID(), body, signature, 'recurring'));
  } finally {
    for (const v of vars)
      if (old[v] === undefined) delete process.env[v];
      else process.env[v] = old[v];
  }
});
