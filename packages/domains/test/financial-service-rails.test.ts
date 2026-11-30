import test from 'node:test';
import assert from 'node:assert/strict';
import type { PoolClient } from 'pg';
import { StripeMoneyRail, PartnerLenderRail, type Agreement } from '../../connectors/src/money-services.ts';
import { stripeMoneyEvent } from '../../connectors/src/stripe-money-callbacks.ts';
import { AlternativeHostedPayments } from '../../connectors/src/alternative-payments.ts';
import type { InvoiceOrder } from '../../connectors/src/invoice-payments.ts';
const fixture = {
  tenant: 'tenant',
  id: 'contract',
  product: 'treasury',
  mode: 'production',
  partner: 'stripe',
  external: 'acct_sample',
  credential: 'env:FSM_MONEY_TEST',
} satisfies Agreement;
const empty = {} as PoolClient;
test('Stripe Treasury, Issuing and Capital contracts retain connected-account and offer boundaries', async (t) => {
  process.env.FSM_MONEY_TEST = JSON.stringify({
    secret: 'test',
    offerUrl: 'https://dashboard.stripe.com/capital',
  });
  t.after(() => delete process.env.FSM_MONEY_TEST);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (raw: string, opts: RequestInit) => {
    const url = new URL(raw),
      h = new Headers(opts.headers),
      form = new URLSearchParams(String(opts.body));
    calls++;
    assert.equal(url.hostname, 'api.stripe.com');
    if (url.pathname.endsWith('financing_offers')) {
      assert.equal(url.searchParams.get('connected_account'), 'acct_sample');
      assert(!h.has('Stripe-Account'));
      return Response.json({
        data: [
          {
            id: 'offer1',
            account: 'acct_sample',
            status: 'undelivered',
            expires_after: 1900000000,
            offered_terms: { advance_amount: 10000, fee_amount: 1000, withhold_rate: 0.05 },
          },
          { account: 'acct_other', id: 'private-other', status: 'accepted', offered_terms: {} },
        ],
        has_more: false,
      });
    }
    assert.equal(h.get('Stripe-Account'), 'acct_sample');
    assert(h.get('Idempotency-Key'));
    if (url.pathname.endsWith('outbound_transfers')) {
      assert.equal(form.get('financial_account'), 'fa_sample');
      assert.equal(form.get('amount'), '3000');
      return Response.json({ id: 'obt_sample' });
    }
    if (url.pathname.endsWith('/issuing/cards')) {
      assert.equal(form.get('financial_account'), 'fa_sample');
      assert.equal(form.get('shipping[address][country]'), 'US');
      return Response.json({ id: 'ic_physical', last4: '4242' });
    }
    assert.equal(form.get('status'), 'inactive');
    assert.equal(form.get('spending_controls[spending_limits][1][amount]'), '50000');
    return Response.json({ id: 'ic_sample' });
  });
  const r = new StripeMoneyRail();
  assert.equal(
    (
      await r.execute(empty, fixture, 'one', {
        type: 'transfer',
        accountRef: 'fa_sample',
        destinationRef: 'pm_verified',
        amountMinor: '3000',
      })
    ).ref,
    'obt_sample'
  );
  await r.execute(empty, fixture, 'two', {
    type: 'card',
    cardRef: 'ic_sample',
    dailyMinor: '5000',
    monthlyMinor: '50000',
    allowedCategories: ['hardware_stores'],
    frozen: true,
  });
  assert.equal(
    (
      await r.execute(empty, fixture, 'ship', {
        type: 'issueCard',
        accountRef: 'fa_sample',
        holderRef: 'ich_ok',
        shippingName: 'Owner',
        shippingAddress: {
          line1: '12 Lake St',
          city: 'Boston',
          state: 'MA',
          postal_code: '02101',
          country: 'US',
        },
      })
    ).lastFour,
    '4242'
  );
  const offers = (
    await r.execute(empty, { ...fixture, product: 'capital' }, 'three', { type: 'capitalOffers' })
  ).offers!;
  assert.equal(offers.length, 1);
  assert.equal(offers[0].rateBps, 500);
  assert.equal(calls, 4);
  const incoming = {
    id: 'evt_1',
    account: 'acct_sample',
    created: 1760000000,
    type: 'issuing_authorization.request',
    data: {
      object: {
        id: 'ia_1',
        card: 'ic_sample',
        currency: 'usd',
        pending_request: { amount: 4700 },
        merchant_data: { category: 'hardware_stores' },
      },
    },
  };
  assert.equal(stripeMoneyEvent(incoming, 'acct_sample')?.amountMinor, '4700');
  assert.equal(stripeMoneyEvent(incoming, 'acct_other'), null);
});
test('Private financing partners send consented data only to their explicitly installed HTTPS contract', async (t) => {
  process.env.FSM_MONEY_TEST = JSON.stringify({
    secret: 'partner-fixture',
    origin: 'https://partner.fixture.test',
    operations: { application: '/v1/applications' },
  });
  t.after(() => delete process.env.FSM_MONEY_TEST);
  t.mock.method(globalThis, 'fetch', async (uri: URL, init: RequestInit) => {
    assert.equal(String(uri), 'https://partner.fixture.test/v1/applications');
    const input = JSON.parse(String(init.body));
    assert.equal(input.operation.product, 'fundbox');
    assert.equal(input.commandId, 'consent');
    return Response.json({ ref: 'application', href: 'https://lender.fixture.test/apply' });
  });
  const result = await new PartnerLenderRail().execute(
    empty,
    { ...fixture, product: 'fundbox', partner: 'approved-lender-relay' },
    'consent',
    {
      type: 'application',
      product: 'fundbox',
      localId: 'case',
      amountMinor: '50000',
      invoices: [{ id: 'invoice', number: '47', openMinor: '50000', currency: 'USD' }],
    }
  );
  assert.equal(result.ref, 'application');
  await assert.rejects(
    new PartnerLenderRail().execute(empty, fixture, 'other', { type: 'confirm', applicationRef: 'case' }),
    /approved partner transport/
  );
});
test('Square, PayPal and Authorize.net hosted charges settle only after verified order, amount and currency', async (t) => {
  const configs: Record<string, unknown> = {
    square: { sandbox: true, accessToken: 'sq-token' },
    paypal_express: { sandbox: true, clientId: 'id', clientSecret: 'secret' },
    authorize_net: { sandbox: true, apiLoginId: 'merchant', transactionKey: 'tx' },
  };
  const saved = new Map<
    string,
    {
      provider_ref: string;
      order_ref: string;
      hosted_origin: string;
      expires_at: Date;
      confirmed_ref: string | null;
    }
  >();
  const db = {
    query: async (sql: string, v: unknown[]) => {
      if (sql.startsWith('INSERT')) {
        saved.set(String(v[1]), {
          provider_ref: String(v[3]),
          order_ref: String(v[4]),
          hosted_origin: String(v[6]),
          expires_at: new Date(String(v[7])),
          confirmed_ref: null,
        });
        return { rows: [] };
      }
      const row = saved.get(String(v[1]));
      return { rows: row ? [row] : [] };
    },
  } as unknown as PoolClient;
  let failAmount = false;
  const base: InvoiceOrder = {
    merchant: {
      tenantId: 'tenant',
      id: 'gateway',
      provider: 'square',
      merchantRef: 'location',
      country: 'US',
      credentialRef: 'env:FSM_GATEWAY_TEST',
    },
    invoiceId: 'invoice',
    attemptId: 'attempt-square',
    clientId: 'client',
    principalMinor: '10000',
    tipMinor: '1000',
    currency: 'USD',
  };
  t.mock.method(globalThis, 'fetch', async (uri: string, init: RequestInit) => {
    const path = new URL(uri).pathname;
    if (path.endsWith('/payment-links'))
      return Response.json({
        payment_link: { id: 'link1', order_id: 'order1', url: 'https://square.link/abcd' },
      });
    if (path.endsWith('/orders/order1'))
      return Response.json({
        order: {
          id: 'order1',
          reference_id: 'attempt-square',
          location_id: 'location',
          state: 'COMPLETED',
          tenders: [{ payment_id: 'sqpaid' }],
        },
      });
    if (path.endsWith('/payments/sqpaid'))
      return Response.json({
        payment: {
          id: 'sqpaid',
          status: 'COMPLETED',
          order_id: 'order1',
          total_money: { amount: failAmount ? 11001 : 11000, currency: 'USD' },
        },
      });
    if (path.endsWith('/oauth2/token')) return Response.json({ access_token: 'token' });
    if (path.endsWith('/checkout/orders'))
      return Response.json({
        id: 'pp1',
        links: [{ rel: 'payer-action', href: 'https://sandbox.paypal.com/checkout' }],
      });
    if (path.endsWith('/orders/pp1'))
      return Response.json({
        status: 'APPROVED',
        purchase_units: [
          {
            custom_id: 'attempt-paypal_express',
            payee: { merchant_id: 'location' },
            amount: { currency_code: 'USD', value: '110.00' },
          },
        ],
      });
    if (path.endsWith('/capture'))
      return Response.json({
        purchase_units: [
          {
            payments: {
              captures: [
                { id: 'cpp1', status: 'COMPLETED', amount: { currency_code: 'USD', value: '110.00' } },
              ],
            },
          },
        ],
      });
    const input = JSON.parse(String(init.body));
    if (input.getHostedPaymentPageRequest)
      return Response.json({ messages: { resultCode: 'Ok' }, token: 'single-use-token' });
    const session = saved.get('attempt-authorize_net')!;
    return Response.json({
      messages: { resultCode: 'Ok' },
      transaction: {
        transId: '503',
        order: { invoiceNumber: session.provider_ref },
        transactionStatus: 'settledSuccessfully',
        settleAmount: '110',
      },
    });
  });
  t.after(() => delete process.env.FSM_GATEWAY_TEST);
  for (const [provider, credentials] of Object.entries(configs)) {
    process.env.FSM_GATEWAY_TEST = JSON.stringify(credentials);
    const order = { ...base, attemptId: 'attempt-' + provider, merchant: { ...base.merchant, provider } };
    const rail = new AlternativeHostedPayments(),
      checkout = await rail.startCheckout(db, order, 'https://hub.fixture.test');
    assert(checkout.checkoutUrl);
    if (provider === 'authorize_net') saved.get(order.attemptId)!.confirmed_ref = '503';
    assert.equal((await rail.readCheckout(db, order, checkout.sessionRef)).charge?.principalMinor, '10000');
    if (provider === 'square') {
      failAmount = true;
      await assert.rejects(rail.readCheckout(db, order, checkout.sessionRef), /differs/);
      failAmount = false;
    }
  }
});

test('Authorize.net recovers a lost payment callback before releasing an expired hosted reservation', async (t) => {
  const merchant = {
    tenantId: 'tenant',
    id: 'gateway',
    provider: 'authorize_net',
    merchantRef: 'merchant',
    country: 'US',
    credentialRef: 'env:FSM_GATEWAY_EXPIRYTEST',
  };
  const order: InvoiceOrder = {
    merchant,
    invoiceId: 'invoice',
    attemptId: 'attempt',
    clientId: 'client',
    principalMinor: '10000',
    tipMinor: '500',
    currency: 'USD',
  };
  process.env.FSM_GATEWAY_EXPIRYTEST = JSON.stringify({
    sandbox: true,
    apiLoginId: 'merchant',
    transactionKey: 'key',
  });
  t.after(() => delete process.env.FSM_GATEWAY_EXPIRYTEST);
  const session = { order_ref: 'order', confirmed_ref: null, expires_at: new Date(Date.now() - 60 * 60_000) };
  const db = { query: async () => ({ rows: [session] }) } as unknown as PoolClient;
  const ref = 'invoice-ref';
  let settled = true,
    wrongCurrency = false,
    reportingUnavailable = false;
  t.mock.method(globalThis, 'fetch', async (_uri: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    const ok = (payload: object) => Response.json({ messages: { resultCode: 'Ok' }, ...payload });
    if (request.getUnsettledTransactionListRequest) {
      if (reportingUnavailable)
        return Response.json({ messages: { resultCode: 'Error', message: [{ code: 'E00007' }] } });
      return ok({ transactions: [], totalNumInResultSet: 0 });
    }
    if (request.getSettledBatchListRequest) return ok({ batchList: [{ batchId: '301' }] });
    if (request.getTransactionListRequest)
      return ok({
        transactions: settled
          ? [{ transId: '502', invoiceNumber: ref, transactionStatus: 'settledSuccessfully' }]
          : [],
        totalNumInResultSet: settled ? 1 : 0,
      });
    assert.equal(request.getTransactionDetailsRequest.transId, '502');
    return ok({
      transaction: {
        transId: '502',
        order: { invoiceNumber: ref },
        transactionStatus: 'settledSuccessfully',
        settleAmount: '105.00',
        currencyCode: wrongCurrency ? 'CAD' : 'USD',
      },
    });
  });
  const rail = new AlternativeHostedPayments();
  assert.equal((await rail.readCheckout(db, order, ref)).charge?.principalMinor, '10000');
  wrongCurrency = true;
  await assert.rejects(rail.readCheckout(db, order, ref), /differs/);
  settled = false;
  assert.equal((await rail.readCheckout(db, order, ref)).status, 'expired');
  reportingUnavailable = true;
  await assert.rejects(rail.readCheckout(db, order, ref), /rejected/);
});
