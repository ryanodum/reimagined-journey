import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LiveCustomerPort,
  customerCredential,
  normalizeReferral,
  normalizeHatch,
} from '../../packages/connectors/src/customer-partner-rails.ts';
test('Hatch and Broadly Zaps use scoped HTTPS hooks and provider-specific payloads; input adapters validate timing, direction and participant identity', async (t) => {
  const old = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = old;
  });
  const packets: Record<string, unknown>[] = [];
  globalThis.fetch = async (u, o) => {
    assert.equal(String(u), 'https://hooks.zapier.com/hooks/catch/1234/test-key/');
    assert.equal(o?.redirect, 'error');
    packets.push(JSON.parse(String(o?.body)));
    return Response.json({ status: 'success', id: 'zap-ack' });
  };
  const client = {
    clientId: 'tenant-client',
    contactId: 'crm-contact',
    name: 'Kai Garden',
    email: 'kai@example.test',
    phone: null,
    address: null,
  };
  for (const [key, topic, action] of [
    ['hatch', 'contact.sync', 'create_contact'],
    ['broadly', 'visit.completed', 'create_customer_transaction'],
  ] as const) {
    const c = customerCredential(key, {
      secret: 'https://hooks.zapier.com/hooks/catch/1234/test-key/',
      account: 'licensed business',
    });
    const rail = new LiveCustomerPort(key, c);
    const result = await rail.send({
      eventId: 'delivery-42',
      topic,
      occurredAt: '2026-11-30T14:30:00Z',
      client,
    });
    assert.equal(result.state, 'accepted');
    assert.equal(packets.at(-1)?.action, action);
    assert.equal(packets.at(-1)?.external_id, 'crm-contact');
    assert.equal(packets.at(-1)?.account, 'licensed business');
    assert.equal(packets.at(-1)?.event_id, 'delivery-42');
  }
  assert.throws(() =>
    customerCredential('hatch', { account: 'a', secret: 'https://other.example/hooks/catch/1234/test-key/' }),
  );
  const e = {
    eventId: 'h1',
    email: 'KAI@EXAMPLE.TEST',
    body: 'Please move our visit',
    channel: 'sms',
    direction: 'inbound',
    occurredAt: '2026-11-30T12:00:00Z',
  };
  assert.equal(normalizeHatch(e).email, 'kai@example.test');
  assert.throws(() => normalizeHatch({ ...e, channel: 'unverified' }));
  assert.throws(() => normalizeHatch({ ...e, occurredAt: 'unknown' }));
  assert.throws(() =>
    normalizeReferral({
      referralId: 'r',
      referrerEmail: 'kai@example.test',
      email: 'KAI@EXAMPLE.TEST',
      name: 'Kai',
      description: 'a project',
    }),
  );
});
