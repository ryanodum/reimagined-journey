import test from 'node:test';
import assert from 'node:assert/strict';
import type { PoolClient } from 'pg';
import { StripeInvoicePayments, type InvoiceOrder } from '../../packages/connectors/src/invoice-payments.ts';

test('Hosted invoice checkout and off-session payments verify connected merchant, amount, currency and remote metadata', async (t) => {
  const env = 'FSM_STRIPE_SECRET_KEY_INVOICE_TEST',
    old = process.env[env];
  process.env[env] = 'sk_fixture';
  t.after(() => {
    if (old === undefined) delete process.env[env];
    else process.env[env] = old;
  });
  const o: InvoiceOrder = {
    merchant: {
      id: 'gateway',
      tenantId: 'tenant',
      merchantRef: 'acct_fixture',
      country: 'US',
      provider: 'stripe_connect',
      credentialRef: 'env:' + env
    },
    invoiceId: 'invoice',
    clientId: 'client',
    attemptId: 'reservation',
    principalMinor: '4000',
    tipMinor: '150',
    currency: 'USD'
  };
  const metadata:Record<string,string> = {
    fsm_tenant: 'tenant',
    fsm_invoice: 'invoice',
    fsm_client: 'client',
    fsm_attempt: 'reservation',
    fsm_principal: '4000',
    fsm_tip: '150'
  };
  let amount = 4150,
    ref = 'reservation',
    decline = false;
  let receiptMethod: 'apple_pay'|'google_pay'|'us_bank_account'='apple_pay';
  const captured: { key: string | null; body: URLSearchParams; path: string }[] = [];
  const rail = new StripeInvoicePayments(async (url, opts) => {
    const req = new Request(url, opts),
      body = new URLSearchParams(await req.text()),
      path = new URL(req.url).pathname;
    assert.equal(req.headers.get('Stripe-Account'), 'acct_fixture');
    assert.equal(req.headers.get('authorization'), 'Bearer sk_fixture');
    captured.push({ body, path, key: req.headers.get('Idempotency-Key') });
    const intent = {
      id: 'pi_test',
      currency: 'usd',
      amount,
      amount_received: decline ? 0 : amount,
      status: decline ? 'requires_payment_method' : 'succeeded',
      latest_charge:{payment_method_details:receiptMethod==='us_bank_account'?{type:receiptMethod}:{type:'card',card:{wallet:{type:receiptMethod}}}},
      metadata: { ...metadata, fsm_attempt: ref },
      last_payment_error: decline ? {} : null
    };
    if (path.startsWith('/v1/checkout/sessions'))
      return Response.json({
        id: 'cs_test',
        url: 'https://checkout.stripe.com/c/pay/cs_test',
        expires_at: 1800000000,
        status: 'complete',
        currency: 'usd',
        client_reference_id: ref,
        amount_total: amount,
        metadata,
        payment_intent: intent
      });
    if (decline) return Response.json({ error: { payment_intent: intent } }, { status: 402 });
    return Response.json(intent);
  });
  const db = {} as PoolClient;
  const checkout = await rail.startCheckout(db, o, 'https://portal.example.test');
  assert.equal(checkout.sessionRef, 'cs_test');
  await rail.startCheckout(db, o, 'https://portal.example.test');
  assert.equal(captured[0].key, captured[1].key);
  assert.ok(captured[0].key);
  assert.equal(captured[0].body.get('payment_intent_data[metadata][fsm_invoice]'), 'invoice');
  assert.equal(captured[0].body.get('line_items[1][price_data][unit_amount]'), '150');
  assert.equal((await rail.readCheckout(db, o, 'cs_test')).charge?.status, 'succeeded');
  assert.equal(
    (await rail.chargeOffSession(db, o, { customerRef: 'cus_A', methodRef: 'pm_A' })).status,
    'succeeded'
  );
  assert.equal(captured.at(-1)?.body.get('off_session'), 'true');
  decline = true;
  assert.equal(
    (await rail.chargeOffSession(db, o, { customerRef: 'cus_A', methodRef: 'pm_B', type: 'us_bank_account' }))
      .status,
    'declined'
  );
  assert.equal(captured.at(-1)?.body.get('payment_method_types[]'), 'us_bank_account');
  decline = false;
  await rail.startCheckout(db,{...o,channel:'ach'},'https://portal.example.test');
  const bankBody=captured.at(-1)!.body;
  assert.equal(bankBody.get('payment_method_types[]'),'us_bank_account');
  assert.equal(bankBody.get('payment_method_options[us_bank_account][verification_method]'),'automatic');
  assert.equal(bankBody.has('bank_account[account_number]'),false);
  for (const wallet of ['apple_pay','google_pay'] as const) {
    receiptMethod=wallet;
    assert.equal((await rail.retrieveIntent(db,o,'pi_test')).walletBrand,wallet);
  }
  await assert.rejects(rail.retrieveIntent(db,{...o,channel:'ach'},'pi_test'), /approved bank payment method/);
  receiptMethod='us_bank_account';
  assert.equal((await rail.retrieveIntent(db,{...o,channel:'ach'},'pi_test')).status,'succeeded');
  const deposit:InvoiceOrder={...o,invoiceId:null,quoteId:'quote',tipMinor:'0'};
  delete metadata.fsm_invoice;
  metadata.fsm_quote='quote';metadata.fsm_tip='0';amount=4000;
  await rail.startCheckout(db,deposit,'https://portal.example.test');
  const requested=captured.at(-1)!.body;
  assert.equal(requested.get('metadata[fsm_quote]'),'quote');
  assert.equal(requested.get('payment_intent_data[metadata][fsm_quote]'),'quote');
  assert.equal(requested.has('metadata[fsm_invoice]'),false);
  assert.equal(new URL(requested.get('success_url')!).searchParams.get('kind'),'quote');
  assert.equal((await rail.retrieveIntent(db,deposit,'pi_test')).status,'succeeded');
  metadata.fsm_quote='other';
  await assert.rejects(rail.retrieveIntent(db,deposit,'pi_test'),/could not be verified/);
  delete metadata.fsm_quote;
  metadata.fsm_invoice='invoice';metadata.fsm_tip='150';
  amount = 4000;
  await assert.rejects(rail.retrieveIntent(db, o, 'pi_test'), /could not be verified/);
  amount = 4150;
  ref = 'other';
  await assert.rejects(rail.readCheckout(db, o, 'cs_test'), /does not match/);
});
