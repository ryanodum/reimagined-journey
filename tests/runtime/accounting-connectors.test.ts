import test from 'node:test';
import assert from 'node:assert/strict';
import type { PoolClient } from 'pg';
import {
  bookRail,
  BookError,
  xeroRequest,
  type BookConnection,
  type BookObject,
} from '../../packages/connectors/src/accounting.ts';
import { simAccounts } from '../../packages/domains/src/accounting-access.ts';
import { settlementRail } from '../../packages/connectors/src/settlements.ts';
import type { Merchant } from '../../packages/connectors/src/wallet.ts';

test('Production book transports propagate the correct realm, fresh SyncToken, tenant header, stable writes and exact refund amount', async (t) => {
  const calls: { url: URL; method: string; body: any; headers: Headers }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    const url = new URL(input),
      method = init.method ?? 'GET',
      headers = new Headers(init.headers),
      body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, method, headers, body });
    if (url.pathname.endsWith('/customer/13'))
      return Response.json({ Customer: { Id: '13', DisplayName: 'Remote only', SyncToken: '8' } });
    if (url.pathname.endsWith('/customer')) return Response.json({ Customer: { Id: '13', SyncToken: '9' } });
    if (url.pathname.endsWith('/CreditNotes'))
      return Response.json({ CreditNotes: [{ CreditNoteID: 'refund-credit' }] });
    if (url.pathname.endsWith('/Payments'))
      return Response.json({ Payments: [{ PaymentID: 'refund-payment' }] });
    return new Response('', { status: 404 });
  });
  const rail = bookRail(false),
    db = {} as PoolClient,
    c: BookConnection = {
      id: 'connection',
      tenant: 'fsm',
      provider: 'qbo',
      account: '123',
      access: 'test-accounting',
    },
    doc: BookObject = {
      kind: 'customer',
      id: 'customer',
      title: 'Local customer',
      currency: 'USD',
      day: '2026-11-30',
    };
  const ack = await rail.send(db, c, doc, simAccounts, 'stable-1', { id: '13', version: '3' });
  assert.deepEqual(ack, { id: '13', version: '9' });
  assert.match(calls[0].url.hostname, /quickbooks\.api\.intuit\.com$/);
  assert.equal(calls[1].url.searchParams.get('requestid'), 'stable-1');
  assert.equal(calls[1].body.SyncToken, '8');
  assert.equal(calls[1].body.DisplayName, 'Local customer');
  assert.equal(calls[1].headers.get('Authorization'), 'Bearer test-accounting');
  const refund: BookObject = {
    kind: 'refund',
    id: 'local-refund',
    title: 'Refund',
    currency: 'USD',
    day: '2026-11-30',
    principalMinor: '2000',
    tipMinor: '0',
    customer: 'x-customer',
  };
  assert.equal(
    (await rail.send(db, { ...c, provider: 'xero', account: 'x-tenant' }, refund, simAccounts, 'refund-1'))
      .id,
    'refund-credit',
  );
  assert.equal(calls[2].body.CreditNotes[0].LineItems[0].UnitAmount, 20);
  assert.deepEqual(calls[3].body.Payments[0].CreditNote, { CreditNoteID: 'refund-credit' });
  assert.equal(calls[3].body.Payments[0].Amount, 20);
  assert.equal(calls[2].headers.get('Xero-tenant-id'), 'x-tenant');
  assert.equal(calls[3].headers.get('Idempotency-Key'), 'refund-1-refund');
  assert.throws(
    () =>
      xeroRequest(
        {
          ...refund,
          kind: 'invoice',
          lines: [
            {
              description: 'Deduction',
              quantity: '1',
              amountMinor: '-100',
              unitMinor: '-100',
              taxable: false,
            },
          ],
        },
        simAccounts,
      ),
    BookError,
  );
});

test('Stripe Connect settlement reads scoped payout pages and independent provider charges, refunds, fees; it creates no payment', async (t) => {
  const m: Merchant = {
    id: 'gateway',
    tenantId: 'tenant',
    provider: 'stripe_connect',
    merchantRef: 'acct_01234',
    credentialRef: 'env:FSM_STRIPE_SECRET_KEY',
    country: 'US',
  };
  const existing = process.env.FSM_STRIPE_SECRET_KEY;
  process.env.FSM_STRIPE_SECRET_KEY = 'sk_test_contract';
  t.after(() => {
    if (existing !== undefined) process.env.FSM_STRIPE_SECRET_KEY = existing;
    else delete process.env.FSM_STRIPE_SECRET_KEY;
  });
  const calls: URL[] = [];
  t.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    const url = new URL(input);
    calls.push(url);
    assert.equal(url.hostname, 'api.stripe.com');
    assert.equal(new Headers(init.headers).get('Stripe-Account'), m.merchantRef);
    assert.equal(init.method ?? 'GET', 'GET');
    if (url.pathname.endsWith('/payouts/po_123'))
      return Response.json({
        id: 'po_123',
        status: 'paid',
        method: 'standard',
        amount: 6700,
        arrival_date: 1780000000,
        currency: 'usd',
      });
    if (url.pathname.endsWith('/balance_transactions'))
      return Response.json(
        url.searchParams.has('starting_after')
          ? {
              has_more: false,
              data: [
                { id: 'txn_refund', source: 're_23', type: 'refund', amount: -2000, fee: 0, currency: 'usd' },
              ],
            }
          : {
              has_more: true,
              data: [
                {
                  id: 'txn_capture',
                  source: 'ch_51',
                  type: 'charge',
                  amount: 9000,
                  fee: 300,
                  currency: 'usd',
                },
              ],
            },
      );
    if (url.pathname.endsWith('/charges/ch_51'))
      return Response.json({ id: 'ch_51', payment_intent: 'pi_62' });
    return new Response('', { status: 404 });
  });
  const rail = settlementRail(m),
    facts = await rail.facts({} as PoolClient, m, {
      id: 'evt_123',
      type: 'payout.paid',
      account: m.merchantRef,
      data: { object: { id: 'po_123' } },
    });
  assert.equal(facts.length, 1);
  const payout = facts[0];
  assert.equal(payout.kind, 'payout');
  if (payout.kind !== 'payout') assert.fail();
  assert.equal(payout.net, '6700');
  assert.deepEqual(
    payout.parts.map((p) => [p.kind, p.source, p.gross, p.fee]),
    [
      ['charge', 'pi_62', '9000', '300'],
      ['refund', 're_23', '-2000', '0'],
    ],
  );
  assert.equal(calls.at(-1)?.searchParams.get('starting_after'), 'txn_capture');
  await assert.rejects(
    () =>
      rail.facts({} as PoolClient, m, {
        id: 'evt_wrong',
        type: 'payout.paid',
        account: 'acct_other',
        data: { object: { id: 'po_123' } },
      }),
    /Incorrect connected merchant/,
  );
});
