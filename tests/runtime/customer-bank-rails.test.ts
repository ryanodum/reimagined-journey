import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { StripePlaidBankRail } from '../../packages/connectors/src/customer-bank.ts';
import { StripeInvoicePayments } from '../../packages/connectors/src/invoice-payments.ts';
import type { BankContext } from '../../packages/connectors/src/customer-bank.ts';
import type { InvoiceOrder } from '../../packages/connectors/src/invoice-payments.ts';
test('Plaid item and selected account bind to the issued Link token and Stripe verifies the mandate before saved debit', async (t) => {
  const names = ['PLAID_CLIENT_ID', 'PLAID_SECRET', 'FSM_PLAID_ENV', 'FSM_STRIPE_SECRET_KEY_CUSTOMERBANK'];
  const before = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  Object.assign(process.env, {
    PLAID_CLIENT_ID: 'contract-client',
    PLAID_SECRET: 'contract-secret',
    FSM_PLAID_ENV: 'sandbox',
    FSM_STRIPE_SECRET_KEY_CUSTOMERBANK: 'sk_test_contract'
  });
  t.after(() => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const c: BankContext = {
    setup: randomUUID(),
    client: randomUUID(),
    tenant: randomUUID(),
    customer: 'cus_Sample',
    merchant: {
      id: randomUUID(),
      tenantId: '',
      provider: 'stripe_connect',
      merchantRef: 'acct_Contract',
      country: 'US',
      credentialRef: 'env:FSM_STRIPE_SECRET_KEY_CUSTOMERBANK'
    }
  };
  c.merchant.tenantId = c.tenant;
  let verified = false,
    remove = 0,
    exchange = 0,
    wrongOwner = false;
  const identity = { fsm_tenant: c.tenant, fsm_client: c.client, fsm_setup: c.setup },
    pm = {
      id: 'pm_TestBank',
      customer: c.customer,
      type: 'us_bank_account',
      us_bank_account: { last4: '6789' }
    };
  const setup = () => ({
    id: 'seti_TestBank',
    customer: wrongOwner ? 'cus_Different' : c.customer,
    status: verified ? 'succeeded' : 'requires_action',
    payment_method: pm,
    metadata: identity,
    mandate: verified ? 'mandate_TestBank' : null,
    next_action: verified ? null : { type: 'verify_with_microdeposits' }
  });
  const transport: typeof fetch = async (url, opts) => {
    const u = new URL(String(url)),
      h = new Headers(opts?.headers);
    assert.equal(opts?.redirect, 'error');
    if (u.hostname === 'sandbox.plaid.com') {
      assert.equal(h.get('PLAID-CLIENT-ID'), 'contract-client');
      assert.equal(h.get('PLAID-SECRET'), 'contract-secret');
      const b = JSON.parse(String(opts?.body));
      if (u.pathname === '/link/token/create') {
        assert.deepEqual(b.products, ['auth']);
        assert.deepEqual(b.country_codes, ['US']);
        assert.equal(b.user.client_user_id, c.tenant + '/' + c.client + '/' + c.setup);
        return Response.json({ link_token: 'link-test-01' });
      }
      if (u.pathname === '/link/token/get') {
        assert.equal(b.link_token, 'link-test-01');
        return Response.json({
          link_token: 'link-test-01',
          link_sessions: [
            {
              results: {
                item_add_results: [{ public_token: 'public-test-01', accounts: [{ id: 'selected' }] }]
              }
            }
          ]
        });
      }
      if (u.pathname === '/item/public_token/exchange') {
        assert.equal(b.public_token, 'public-test-01');
        exchange++;
        return Response.json({ access_token: 'access-temporary' });
      }
      if (u.pathname === '/auth/get') {
        assert.equal(b.access_token, 'access-temporary');
        assert.deepEqual(b.options.account_ids, ['selected']);
        return Response.json({
          accounts: [{ account_id: 'selected', subtype: 'checking', type: 'depository' }],
          numbers: { ach: [{ account_id: 'selected', routing: '110000000', account: '000123456789' }] }
        });
      }
      if (u.pathname === '/item/remove') {
        assert.equal(b.access_token, 'access-temporary');
        remove++;
        return Response.json({ removed: true });
      }
    }
    assert.equal(u.hostname, 'api.stripe.com');
    assert.equal(h.get('Stripe-Account'), c.merchant.merchantRef);
    assert.equal(h.get('authorization'), 'Bearer sk_test_contract');
    const fields = new URLSearchParams(opts?.body as URLSearchParams);
    if (u.pathname === '/v1/setup_intents') {
      assert.equal(fields.get('metadata[fsm_client]'), c.client);
      assert.equal(fields.get('customer'), c.customer);
      assert.equal(fields.get('usage'), 'off_session');
      assert.equal(fields.get('payment_method_data[us_bank_account][routing_number]'), '110000000');
      assert.equal(fields.get('mandate_data[customer_acceptance][online][ip_address]'), '192.0.2.1');
      assert.equal(
        fields.get('payment_method_options[us_bank_account][verification_method]'),
        'microdeposits'
      );
      assert.ok(h.get('Idempotency-Key'));
      return Response.json(setup());
    }
    if (u.pathname === '/v1/setup_intents/seti_TestBank/verify_microdeposits') {
      assert.equal(fields.get('descriptor_code'), 'SM11AA');
      verified = true;
      return Response.json(setup());
    }
    if (u.pathname === '/v1/setup_intents/seti_TestBank') {
      assert.equal(opts?.method, 'GET');
      return Response.json(setup());
    }
    assert.fail('Unexpected provider contract path ' + u.pathname);
  };
  const rail = new StripePlaidBankRail(transport),
    link = await rail.link(c);
  await assert.rejects(
    rail.fromPlaid(c, link, 'public-from-different-session', 'selected', 'Example Customer', 'individual')
  );
  await assert.rejects(
    rail.fromPlaid(c, link, 'public-test-01', 'not-selected', 'Example Customer', 'individual')
  );
  assert.equal(exchange, 0);
  const bank = await rail.fromPlaid(c, link, 'public-test-01', 'selected', 'Example Customer', 'individual');
  assert.equal(exchange, 1);
  assert.equal(remove, 1);
  const pending = await rail.create(c, 'plaid', bank, { ip: '192.0.2.1', userAgent: 'test browser' });
  assert.equal(pending.state, 'pending');
  assert.equal(pending.mandate, null);
  assert.equal((await rail.verify(c, pending.ref, 'SM11AA')).state, 'verified');
  wrongOwner = true;
  await assert.rejects(rail.read(c, pending.ref));
  const o: InvoiceOrder = {
    merchant: c.merchant,
    attemptId: randomUUID(),
    invoiceId: randomUUID(),
    clientId: c.client,
    channel: 'ach',
    principalMinor: '2000',
    tipMinor: '100',
    currency: 'USD'
  };
  const method = { customerRef: c.customer, methodRef: 'pm_TestBank', type: 'us_bank_account' as const };
  let mismatch = false;
  const charges = new StripeInvoicePayments(async (url, opts) => {
    assert.equal(new URL(String(url)).pathname, '/v1/payment_intents');
    assert.equal(new Headers(opts?.headers).get('Stripe-Account'), c.merchant.merchantRef);
    const f = opts?.body as URLSearchParams;
    assert.equal(
      f.get('return_url'),
      'https://portal.example.test/?kind=invoice&document=' + o.invoiceId + '&savedPayment=' + o.attemptId
    );
    assert.equal(f.get('payment_method_types[]'), 'us_bank_account');
    assert.equal(f.get('amount'), '2100');
    const meta = Object.fromEntries(
      Array.from(f.entries())
        .filter(([k]) => k.startsWith('metadata['))
        .map(([k, v]) => [k.slice(9, -1), v])
    );
    return Response.json({
      id: 'pi_Contract',
      customer: c.customer,
      payment_method: mismatch ? 'pm_Unrelated' : method.methodRef,
      amount: 2100,
      currency: 'usd',
      status: 'processing',
      metadata: meta
    });
  });
  const db = {} as PoolClient;
  assert.equal(
    (await charges.chargeSaved(db, o, method, 'https://portal.example.test')).status,
    'processing'
  );
  mismatch = true;
  await assert.rejects(charges.chargeSaved(db, o, method, 'https://portal.example.test'));
});
