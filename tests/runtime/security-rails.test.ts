import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerSmsRails } from '../../packages/connectors/src/owner-verification.ts';
import type { PoolClient } from 'pg';
test('Twilio owner verification requires the selected account and confirmed provider message receipt', async (t) => {
  const sid = 'AC' + '1'.repeat(32),
    receipt = 'SM' + '2'.repeat(32),
    from = '+14155550181',
    recipient = '+14155550182';
  const keys = [
      'FSM_OWNER_TWILIO_ACCOUNT_SID',
      'FSM_OWNER_TWILIO_AUTH_TOKEN',
      'FSM_SECURITY_SMS_FROM',
    ] as const,
    previous = keys.map((k) => process.env[k]);
  Object.assign(process.env, {
    FSM_OWNER_TWILIO_ACCOUNT_SID: sid,
    FSM_OWNER_TWILIO_AUTH_TOKEN: 'contract-credential',
    FSM_SECURITY_SMS_FROM: from,
  });
  t.after(() =>
    keys.forEach((k, i) => {
      if (previous[i] === undefined) delete process.env[k];
      else process.env[k] = previous[i];
    }),
  );
  const mock = t.mock.method(globalThis, 'fetch', async (url: URL | string | Request, init?: RequestInit) => {
    assert.equal(String(url), 'https://api.twilio.com/2010-04-01/Accounts/' + sid + '/Messages.json');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    assert.equal(
      new Headers(init?.headers).get('authorization'),
      'Basic ' + Buffer.from(sid + ':contract-credential').toString('base64'),
    );
    const body = init?.body as URLSearchParams;
    assert.equal(body.get('To'), recipient);
    assert.equal(body.get('From'), from);
    assert.match(body.get('Body')!, /123456/);
    return Response.json({ sid: receipt, account_sid: sid }, { status: 201 });
  });
  const command = { tenantId: 'fixture', challengeId: 'fixture', number: recipient, code: '123456' };
  await ownerSmsRails.production.deliver({} as PoolClient, command);
  mock.mock.mockImplementationOnce(async () =>
    Response.json({ sid: receipt, account_sid: 'AC' + '3'.repeat(32) }, { status: 201 }),
  );
  await assert.rejects(ownerSmsRails.production.deliver({} as PoolClient, command), /not accepted/);
  mock.mock.mockImplementationOnce(async () => Response.json({ code: 21211 }, { status: 400 }));
  await assert.rejects(ownerSmsRails.production.deliver({} as PoolClient, command), /not accepted/);
});
