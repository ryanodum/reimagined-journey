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
import { settlementRail, SettlementError } from '../../packages/connectors/src/settlements.ts';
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
    if (url.pathname.endsWith('/CreditNotes') && method==='GET') return Response.json({CreditNotes:[]});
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
  assert.match(calls[2].url.searchParams.get('where')!,/CreditNoteNumber/);
  const [creditNote,refundPayment] = calls.filter(c=>c.method==='PUT' && c.url.hostname==='api.xero.com');
  assert.equal(creditNote.body.CreditNotes[0].LineItems[0].UnitAmount, 20);
  assert.deepEqual(refundPayment.body.Payments[0].CreditNote, { CreditNoteID: 'refund-credit' });
  assert.equal(refundPayment.body.Payments[0].Amount, 20);
  assert.equal(creditNote.headers.get('Xero-tenant-id'), 'x-tenant');
  assert.equal(refundPayment.headers.get('Idempotency-Key'), 'refund-1-refund');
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
    if (url.pathname.endsWith('/refunds/re_23'))
      return Response.json({
        id: 're_23', status: 'succeeded', payment_intent: 'pi_62', amount: 2000,
        currency: 'usd', created: 1780000000, metadata: {},
      });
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
  assert.equal(calls.filter(url => url.pathname.endsWith('/balance_transactions')).at(-1)?.searchParams.get('starting_after'), 'txn_capture');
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

test('Stripe verifies dispute state and posts only balance movements returned for the connected merchant', async (t) => {
  const m: Merchant = {
    id: 'gateway', tenantId: 'tenant', provider: 'stripe_connect', merchantRef: 'acct_01234',
    credentialRef: 'env:FSM_STRIPE_SECRET_KEY', country: 'US',
  };
  const existing = process.env.FSM_STRIPE_SECRET_KEY;
  process.env.FSM_STRIPE_SECRET_KEY = 'sk_test_contract';
  t.after(() => {
    if (existing !== undefined) process.env.FSM_STRIPE_SECRET_KEY = existing;
    else delete process.env.FSM_STRIPE_SECRET_KEY;
  });

  const id = 'dp_321';
  const created = Date.UTC(2026, 10, 30, 11) / 1000;
  const debit = {
    id: 'txn_debit', object: 'balance_transaction', source: id, currency: 'usd',
    amount: -10000, fee: 1500, net: -11500, created,
  };
  const partial = {
    ...debit, id: 'txn_partial', source: { object: 'dispute', id }, amount: 3500,
    fee: -200, net: 3700, created: created + 86400,
  };
  const release = {
    ...debit, id: 'txn_release', amount: 6500, fee: 0, net: 6500, created: created + 172800,
  };
  let response: Record<string, unknown>;
  const evidenceKeys: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.host, 'api.stripe.com');
    assert.equal(url.pathname, '/v1/disputes/' + id);
    const headers = new Headers(init.headers);
    assert.equal(headers.get('Stripe-Account'), m.merchantRef);
    if (init.method === 'POST') {
      const fields = new URLSearchParams(String(init.body));
      assert.equal(fields.get('submit'), 'true');
      assert.equal(fields.get('evidence[uncategorized_text]'), 'Customer authorization');
      evidenceKeys.push(headers.get('Idempotency-Key')!);
      return Response.json({ id });
    }
    assert.equal(init.method, 'GET');
    assert.equal(url.searchParams.get('expand[]'), 'charge');
    return Response.json(response);
  });
  const rail = settlementRail(m);
  const read = async (
    status: string, balances: unknown, overrides: Record<string, unknown> = {},
    eventType = 'charge.dispute.updated', eventCreated?: number,
  ) => {
    response = {
      object: 'dispute', id, status, charge: { object: 'charge', id: 'ch_42', payment_intent: 'pi_62' },
      payment_intent: 'pi_62', currency: 'usd', amount: 10000, balance_transactions: balances,
      evidence_details: { due_by: created + 86400 }, created, ...overrides,
    };
    const facts = await rail.facts({} as PoolClient, m, {
      id: 'evt_915', type: eventType, created: eventCreated, account: m.merchantRef, data: { object: { id } },
    });
    assert.equal(facts.length, 1);
    const result = facts[0];
    if (result.kind !== 'dispute') assert.fail('Expected a dispute fact.');
    return result;
  };
  const statuses = [
    ['warning_needs_response', 'inquiry_needs_response'],
    ['warning_under_review', 'inquiry_submitted'],
    ['warning_closed', 'inquiry_closed'],
    ['needs_response', 'needs_response'],
    ['under_review', 'submitted'],
    ['won', 'won'],
    ['lost', 'lost'],
    ['prevented', 'prevented'],
  ];
  for (const [wire, state] of statuses) {
    const result = await read(wire, []);
    assert.equal(result.state, state);
    assert.equal(result.intent, 'pi_62');
    assert.equal(result.fee, '0');
    assert.deepEqual(result.movements, []);
  }
  const withdrawal = { ref: debit.id, amount: '-10000', fee: '1500', day: '2026-11-30' };
  const charged = await read('needs_response', [debit, debit], {}, 'charge.dispute.funds_withdrawn');
  assert.equal(charged.day, '2026-11-30');
  const decided = await read('lost', [debit], {}, 'charge.dispute.closed', created + 2 * 86400);
  assert.equal(decided.day, '2026-12-02');
  assert.deepEqual(decided.movements, [withdrawal]);
  await assert.rejects(() => read('lost', [debit], {}, 'charge.dispute.closed', -1), /timestamp/);
  await assert.rejects(() => read('lost', [debit], {}, 'charge.dispute.closed', 0.5), /timestamp/);
  assert.equal(charged.fee, '1500');
  assert.deepEqual(charged.movements, [withdrawal]);
  assert.deepEqual((await read('won', [debit], {}, 'charge.dispute.closed')).movements, [withdrawal]);
  const returned = await read('won', [debit, partial, release, partial], {}, 'charge.dispute.funds_reinstated');
  assert.equal(returned.fee, '1500');
  assert.deepEqual(returned.movements, [
    withdrawal,
    { ref: partial.id, amount: '3500', fee: '-200', day: '2026-12-01' },
    { ref: release.id, amount: '6500', fee: '0', day: '2026-12-02' },
  ]);
  for (const row of [
    { ...debit, source: 'dp_999' }, { ...debit, source: { id, object: 'charge' } },
    { ...debit, currency: 'cad' }, { ...debit, net: -11499 }, { ...debit, fee: 1.5 },
    { ...debit, amount: '-10000' }, { ...debit, id: 'txn_bad/ref' }, { ...debit, created: null },
    { ...debit, object: 'charge' },
  ]) {
    await assert.rejects(() => read('lost', [row]), SettlementError);
  }
  await assert.rejects(() => read('won', [debit, { ...debit, fee: 0, net: debit.amount }]), /Conflicting/);
  await assert.rejects(() => read('lost', null), /Missing processor dispute balance transactions/);
  await assert.rejects(() => read('future_state', []), /Unsupported processor dispute status/);
  await assert.rejects(() => read('withdrawn', []), /Unsupported processor dispute status/);
  await assert.rejects(() => read('won', [], {}, 'charge.dispute.unsupported'), /Unsupported settlement event/);
  await assert.rejects(() => read('lost', [], { id: 'dp_999' }), /Incorrect processor dispute/);
  await assert.rejects(() => read('won', [], { payment_intent: 'pi_999' }), /payment intents differ/);
  await assert.rejects(() => read('lost', [], { payment_intent: null, charge: 'ch_42' }), SettlementError);
  assert.equal((await read('won', [], { charge: 'ch_42', payment_intent: { object: 'payment_intent', id: 'pi_62' } })).intent, 'pi_62');

  const fields = { uncategorized_text: 'Customer authorization' };
  await rail.evidence(m, id, fields, 'inquiry');
  await rail.evidence(m, id, fields, 'inquiry');
  await rail.evidence(m, id, fields, 'dispute');
  await rail.evidence(m, id, fields);
  assert.match(evidenceKeys[0], /^[a-f0-9]{64}$/);
  assert.match(evidenceKeys[2], /^[a-f0-9]{64}$/);
  assert.equal(evidenceKeys[0], evidenceKeys[1]);
  assert.equal(evidenceKeys[2], evidenceKeys[3]);
  assert.notEqual(evidenceKeys[0], evidenceKeys[2]);
});

test('Mapped invoice voids use provider lifecycle actions and require confirmation', async t => {
  const calls: {url: URL; method: string; body: any; headers: Headers}[]=[];
  let confirmed=true;
  t.mock.method(globalThis,'fetch',async (input: URL, init: RequestInit) => {
    const url=new URL(input), method=init.method ?? 'GET';
    calls.push({url,method,body:init.body ? JSON.parse(String(init.body)) : undefined,headers:new Headers(init.headers)});
    if (url.pathname.endsWith('/invoice/81')) return Response.json({Invoice:{Id:'81',SyncToken:'17',TotalAmt:100}});
    if (url.pathname.endsWith('/invoice')) return Response.json({Invoice:{Id:'81',SyncToken:'18',TotalAmt:confirmed ? 0 : 100}});
    return Response.json({Invoices:[{InvoiceID:'x81',Status:confirmed ? 'VOIDED' : 'AUTHORISED'}]});
  });
  const rail=bookRail(false), db={} as PoolClient;
  const doc:BookObject={kind:'invoice',id:'local-invoice',title:'INV-81',currency:'USD',day:'2026-12-01',lifecycle:'void',totalMinor:'0'};
  const c:BookConnection={id:'connection',tenant:'fixture',account:'1234',provider:'qbo',access:'token'};
  assert.deepEqual(await rail.send(db,c,doc,simAccounts,'void-command',{id:'81',version:'3'}),{id:'81',version:'18'});
  assert.equal(calls[1].method,'POST');
  assert.equal(calls[1].url.searchParams.get('operation'),'void');
  assert.equal(calls[1].url.searchParams.get('requestid'),'void-command');
  assert.deepEqual(calls[1].body,{Id:'81',SyncToken:'17'});
  const xero={...c,provider:'xero' as const};
  await rail.send(db,xero,doc,simAccounts,'void-command',{id:'x81',version:'3'});
  assert.equal(calls[2].method,'POST');
  assert.equal(calls[2].url.pathname,'/api.xro/2.0/Invoices/x81');
  assert.equal(calls[2].headers.get('Idempotency-Key'),'void-command');
  assert.deepEqual(calls[2].body.Invoices,[{InvoiceID:'x81',Status:'VOIDED'}]);
  confirmed=false;
  await assert.rejects(rail.send(db,c,doc,simAccounts,'void-c',{id:'81',version:'3'}),/did not confirm/);
  await assert.rejects(rail.send(db,xero,doc,simAccounts,'void-c',{id:'x81',version:'3'}),/did not confirm/);
});
