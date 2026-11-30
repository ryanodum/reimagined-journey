import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  StripeTerminalRail,
  SimulatedTerminalRail,
  simulatorTerminalReferences,
  type TerminalOrder
} from '../../packages/connectors/src/field-terminal.ts';
import { supportedDevice } from '../../packages/domains/src/field-terminal.ts';

test('Stripe Terminal scopes intents, reader actions, enrollment and Tap to Pay session tokens to the connected merchant', async (t) => {
  const env = 'FSM_STRIPE_SECRET_KEY_TERMINAL_FIXTURE',
    old = process.env[env];
  process.env[env] = 'sk_test_fixture';
  t.after(() => {
    if (old === undefined) delete process.env[env];
    else process.env[env] = old;
  });
  const tenant = randomUUID(),
    id = randomUUID(),
    merchant = {
      id: randomUUID(),
      tenantId: tenant,
      country: 'US',
      merchantRef: 'acct_fixture',
      provider: 'stripe_connect',
      credentialRef: 'env:' + env
    };
  const order: TerminalOrder = {
    tenant,
    attempt: id,
    device: randomUUID(),
    merchant,
    amountMinor: '2499',
    currency: 'USD',
    mode: 'tap',
    readerRef: null
  };
  let received = 2499,
    tag = id,
    confirmed = false;
  const calls: { method: string; path: string; fields: URLSearchParams; key: string | null }[] = [];
  const rail = new StripeTerminalRail(async (url, opts) => {
    const req = new Request(url, opts),
      path = new URL(req.url).pathname,
      fields = new URLSearchParams(await req.text());
    assert.equal(req.headers.get('Stripe-Account'), merchant.merchantRef);
    assert.equal(req.headers.get('authorization'), 'Bearer sk_test_fixture');
    calls.push({ method: req.method, path, fields, key: req.headers.get('Idempotency-Key') });
    if (path === '/v1/terminal/locations/tml_A') return Response.json({ id: 'tml_A' });
    if (path === '/v1/terminal/readers/tmr_A') return Response.json({ id: 'tmr_A', location: 'tml_A' });
    if (path === '/v1/terminal/readers/tmr_other')
      return Response.json({ id: 'tmr_other', location: 'tml_B' });
    if (path === '/v1/terminal/connection_tokens') return Response.json({ secret: 'pst_test_fixture' });
    if (path === '/v1/terminal/readers/tmr_A/process_payment_intent') {
      confirmed = true;
      return Response.json({ id: 'tmr_A' });
    }
    return Response.json({
      id: 'pi_fixture',
      amount: 2499,
      amount_received: received,
      currency: 'usd',
      client_secret: 'pi_fixture_secret',
      metadata: { fsm_tenant: tenant, fsm_attempt: tag },
      status: confirmed ? 'succeeded' : 'requires_payment_method'
    });
  });
  const db = {} as PoolClient;
  assert.equal((await rail.create(db, order)).status, 'requires_presentation');
  assert.equal((await rail.create(db, order)).clientSecret, 'pi_fixture_secret');
  assert.equal(calls[0].key, calls[1].key);
  assert.ok(calls[0].key);
  assert.equal(calls[0].fields.get('payment_method_types[]'), 'card_present');
  assert.equal(calls[0].fields.get('capture_method'), 'automatic');
  await rail.verifyEnrollment(merchant, 'tml_A', 'tmr_A');
  await assert.rejects(rail.verifyEnrollment(merchant, 'tml_A', 'tmr_other'), /not registered/);
  assert.equal(await rail.connectionToken(merchant, 'tml_A'), 'pst_test_fixture');
  assert.equal(calls.at(-1)?.fields.get('location'), 'tml_A');
  assert.equal((await rail.create(db, { ...order, mode: 'reader', readerRef: 'tmr_A' })).status, 'succeeded');
  assert.equal(
    calls.find((c) => c.path.endsWith('process_payment_intent'))?.fields.get('payment_intent'),
    'pi_fixture'
  );
  received--;
  await assert.rejects(rail.retrieve(db, order, 'pi_fixture'), /could not be reconciled/);
  received++;
  tag = randomUUID();
  await assert.rejects(rail.retrieve(db, order, 'pi_fixture'), /could not be reconciled/);
  const local = new SimulatedTerminalRail(),
    refs = simulatorTerminalReferences(merchant);
  await local.verifyEnrollment(merchant, refs.locationRef, refs.readerRef);
  await assert.rejects(
    local.verifyEnrollment({ ...merchant, id: randomUUID() }, refs.locationRef, refs.readerRef),
    /simulator location/
  );
});
test('Terminal eligibility distinguishes OS, device hardware, country, reader mode and networks', () => {
  const iphone = {
    platform: 'ios',
    mode: 'tap' as const,
    model: 'iPhone XR',
    nfc: true,
    os_version: '16.4',
    approved: true,
    location_ref: 'tml_fixture',
    reader_ref: null
  };
  assert(supportedDevice(iphone, 'US', false));
  assert(supportedDevice({ ...iphone, model: 'iPhone SE (2nd generation)' }, 'US', false));
  assert(!supportedDevice({ ...iphone, model: 'iPhone X' }, 'US', false));
  assert(!supportedDevice({ ...iphone, platform: 'web' }, 'US', false));
  assert(!supportedDevice({ ...iphone, os_version: '15.6' }, 'US', false));
  assert(!supportedDevice({ ...iphone, model: 'iPad Pro' }, 'US', false));
  assert(!supportedDevice({ ...iphone, platform: 'android', os_version: '12' }, 'US', false, 'discover'));
  assert(!supportedDevice(iphone, 'CA', false, 'interac'));
  assert(!supportedDevice(iphone, 'GB', false));
  assert(supportedDevice({ ...iphone, mode: 'reader', reader_ref: 'tmr_A' }, 'US', false));
  assert(!supportedDevice({ ...iphone, mode: 'reader', reader_ref: 'tmr_A' }, 'CA', false));
});
