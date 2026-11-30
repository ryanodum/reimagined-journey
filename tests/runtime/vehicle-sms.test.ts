import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { TwilioArrivalSms, verifyVehicleSms } from '../../packages/connectors/src/vehicle-sms.ts';
test('Vehicle SMS production port submits to the tenant Twilio account and validates the exact callback URL and body', async (t) => {
  const prev = {
    mode: process.env.FSM_VEHICLE_SMS_MODE,
    config: process.env.FSM_TWILIO_ACCOUNTS,
    url: process.env.FSM_PUBLIC_WEBHOOK_ORIGIN
  };
  const accountSid = 'AC' + 'a'.repeat(32),
    sid = 'SM' + '2'.repeat(32),
    authToken = 'test signing secret',
    tenant = randomUUID(),
    id = randomUUID(),
    nonce = randomBytes(32);
  process.env.FSM_VEHICLE_SMS_MODE = 'production';
  process.env.FSM_PUBLIC_WEBHOOK_ORIGIN = 'https://fleet.example.test';
  process.env.FSM_TWILIO_ACCOUNTS = JSON.stringify({
    [tenant]: { accountSid, authToken, from: '+16175550111' }
  });
  const url = 'https://fleet.example.test/webhooks/vehicle/' + tenant + '/' + id;
  try {
    const statuses = [201, 429, 503];
    t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
      assert.equal(input, 'https://api.twilio.com/2010-04-01/Accounts/' + accountSid + '/Messages.json');
      assert.equal(init.method, 'POST');
      const params = new URLSearchParams(String(init.body));
      assert.equal(params.get('StatusCallback'), url);
      assert.equal(params.get('To'), '+16175550112');
      assert.equal(
        new Headers(init.headers).get('Authorization'),
        'Basic ' + Buffer.from(accountSid + ':' + authToken).toString('base64')
      );
      return Response.json({ sid }, { status: statuses.shift() });
    });
    const port = new TwilioArrivalSms(),
      env = { tenant, id, nonce, to: '+16175550112', body: 'We are on our way.' };
    assert.deepEqual(await port.send({} as PoolClient, env), { state: 'accepted', ref: sid });
    assert.deepEqual(await port.send({} as PoolClient, env), { state: 'retryable' });
    assert.deepEqual(await port.send({} as PoolClient, env), { state: 'uncertain' });
    const fields = new URLSearchParams({
      MessageSid: sid,
      MessageStatus: 'delivered',
      AccountSid: accountSid
    });
    const signature = createHmac('sha1', authToken)
      .update(url + 'AccountSid' + accountSid + 'MessageSid' + sid + 'MessageStatusdelivered')
      .digest('base64');
    assert(verifyVehicleSms(tenant, id, fields, signature, nonce));
    fields.set('MessageStatus', 'failed');
    assert(!verifyVehicleSms(tenant, id, fields, signature, nonce));
  } finally {
    for (const [key, value] of [
      ['FSM_VEHICLE_SMS_MODE', prev.mode],
      ['FSM_TWILIO_ACCOUNTS', prev.config],
      ['FSM_PUBLIC_WEBHOOK_ORIGIN', prev.url]
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
