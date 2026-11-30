import { estimatedSettlementDate } from '../../packages/domains/src/settlement-calendar.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PoolClient } from 'pg';
import { StripeInstantPayouts } from '../../packages/connectors/src/instant-payouts.ts';
import type { StripeTransport } from '../../packages/connectors/src/stripe-connect.ts';
import type { Merchant } from '../../packages/connectors/src/wallet.ts';
test('Stripe instant payouts verify the connected debit card, net limit and idempotent processor command', async () => {
  const seen: { path: string; body?: URLSearchParams; key?: string }[] = [],
    m: Merchant = {
      id: 'gateway',
      tenantId: 'account',
      provider: 'stripe_connect',
      merchantRef: 'acct_test',
      credentialRef: 'env:FSM_STRIPE_SECRET_KEY',
      country: 'CA',
    };
  const wire: StripeTransport = async (merchant, method, path, body, key) => {
    assert.equal(merchant, m);
    seen.push({ path, body, key });
    if (method === 'GET' && path.startsWith('balance?'))
      return Response.json({
        instant_available: [
          {
            currency: 'cad',
            amount: 10100,
            net_available: [
              { amount: 10000, destination: 'card_123' },
              { amount: 10000, destination: 'ba_456' },
              { amount: 10000, destination: 'card_999' },
            ],
          },
        ],
      });
    if (path.includes('external_accounts/'))
      return Response.json({
        id: path.split('/').at(-1),
        funding: path.endsWith('999') ? 'credit' : 'debit',
        last4: '4242',
        available_payout_methods: ['standard', 'instant'],
      });
    assert.equal(method, 'POST');
    assert.equal(path, 'payouts');
    return Response.json({
      id: 'po_123',
      currency: 'cad',
      amount: 10000,
      arrival_date: 1796070000,
      method: 'instant',
      destination: 'card_123',
    });
  };
  const db = {} as PoolClient,
    rail = new StripeInstantPayouts(wire);
  assert.deepEqual(await rail.debitCards(db, m, 'CAD'), [
    { destination: 'card_123', limitMinor: '10000', lastFour: '4242' },
  ]);
  const order = {
    commandId: 'command',
    destination: 'card_123',
    currency: 'CAD',
    netMinor: '10000',
    feeMinor: '100',
  };
  assert.equal((await rail.submit(db, m, order)).ref, 'po_123');
  assert.deepEqual(Object.fromEntries(seen.at(-1)!.body!), {
    amount: '10000',
    currency: 'cad',
    destination: 'card_123',
    method: 'instant',
    'metadata[fsm_instant_order]': 'command',
  });
  assert.equal(seen.at(-1)?.key, 'instant/command');
});

test('National payout estimates follow the published clearing calendars across observed holidays', () => {
  assert.equal(estimatedSettlementDate('US', '2026-12-24', 2), '2026-12-29');
  assert.equal(estimatedSettlementDate('CA', '2026-12-24', 2), '2026-12-30');
  assert.equal(estimatedSettlementDate('CA', '2027-12-23', 2), '2027-12-29');
  assert.equal(estimatedSettlementDate('CA', '2027-03-25', 2), '2027-03-30');
  assert.equal(estimatedSettlementDate('US', '2026-07-02', 2), '2026-07-06');
  assert.equal(estimatedSettlementDate('US', '2027-07-01', 2), '2027-07-06');
  assert.equal(estimatedSettlementDate('US', '2026-11-20', 4), '2026-11-27');
  assert.equal(estimatedSettlementDate('US', '2026-11-20', 5), '2026-11-30');
  assert.equal(estimatedSettlementDate('GB', '2026-11-30', 2), null);
  assert.equal(estimatedSettlementDate('CA', '2027-12-31', 2), null);
});
