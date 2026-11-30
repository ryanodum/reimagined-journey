import test from 'node:test';
import { drainSimulatedSettlement } from '../../packages/domains/src/processor-settlement.ts';
import { drainWalletDetachment } from '../../packages/domains/src/wallet.ts';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { issueInvoiceDocument } from '../../packages/domains/src/financial-invoices.ts';
import { drainInvoiceCallback } from '../../services/worker/src/invoice-callbacks.ts';

test('Verified customers save cards and US bank mandates, review transient check OCR, pay invoices and revoke subsequent use', async (t) => {
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
  const identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const worker = new Pool({
    connectionString: process.env.FSM_TEST_DATABASE_URL,
    options: '-c role=fsm_worker_runtime'
  });
  const server = await buildServer({ appPool, identityPool }),
    origin = await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await server.close();
    await Promise.all([fixture.end(), appPool.end(), identityPool.end(), worker.end()]);
  });
  const tenant = randomUUID(),
    client = randomUUID(),
    contact = randomUUID(),
    property = randomUUID(),
    gateway = randomUUID(),
    email = contact + '@example.test';
  await fixture.query(
    "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Billing work','US','USD')",
    [tenant]
  );
  await fixture.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Core',1,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),4900)",
    [tenant]
  );
  await fixture.query("INSERT INTO clients(tenant_id,id,kind,display_name) VALUES($1,$2,'person','Client')", [
    tenant,
    client
  ]);
  await fixture.query(
    "INSERT INTO contacts(tenant_id,id,client_id,display_name,billing_contact,hub_access) VALUES($1,$2,$3,'Billing contact',true,true)",
    [tenant, contact, client]
  );
  await fixture.query(
    "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)",
    [tenant, contact, email]
  );
  await fixture.query(
    "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'1 Main Street','Boston','US')",
    [tenant, property, client]
  );
  await fixture.query(
    "INSERT INTO payment_gateways(tenant_id,id,provider,country,credential_ref,merchant_ref,enabled) VALUES($1,$2,'stripe_connect','US','simulator:invoice','acct_test',true)",
    [tenant, gateway]
  );
  const secondContact = randomUUID(),
    secondary = secondContact + '@example.test';
  await fixture.query(
    "INSERT INTO contacts(tenant_id,id,client_id,display_name,billing_contact,hub_access) VALUES($1,$2,$3,'Other approved contact',true,true)",
    [tenant, secondContact, client]
  );
  await fixture.query(
    "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)",
    [tenant, secondContact, secondary]
  );
  const db = await appPool.connect();
  let invoice: string, full: string;
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
    const i = {
      tenantId: tenant,
      clientId: client,
      propertyId: property,
      issuedOn: '2026-11-30',
      dueOn: '2026-12-30',
      currency: 'USD',
      lines: [{ description: 'Service', quantity: '1', unitPriceMinor: '10000', taxable: false }]
    };
    invoice = (await issueInvoiceDocument(db, { ...i, sourceKey: 'partial', allowPartial: true })).id;
    full = (await issueInvoiceDocument(db, { ...i, sourceKey: 'full', allowPartial: false })).id;
    await db.query('COMMIT');
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
  let token = '';
  async function http(path: string, body?: unknown) {
    const res = await fetch(origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { code: res.status, data: await res.json() };
  }
  assert.equal((await http('/hub/access/request', { tenantId: tenant, email })).code, 202);
  const mail = (
    await fixture.query('SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 LIMIT 1', [
      tenant
    ])
  ).rows[0];
  const challenge = /#verify=([^\s]+)/.exec(mail.body_text)![1];
  const session = await http('/hub/access/exchange', { token: challenge });
  assert.equal(session.code, 200);
  token = session.data.token ?? session.data.sessionToken;

  const call = async (path: string, body?: unknown) => {
    const r = await http(path, body);
    assert.equal(r.code, 200, JSON.stringify(r));
    return r.data;
  };
  const base = '/hub/invoices/' + invoice,
    bank = '/hub/wallet/banks';
  assert.equal((await call(bank)).available, false);
  assert.equal((await http(bank, { commandId: randomUUID(), entry: 'manual' })).code, 403);
  await fixture.query(
    'UPDATE payment_gateways SET ach_transaction_limit_minor=15000,ach_day_limit_minor=30000,ach_30_day_limit_minor=60000 WHERE tenant_id=$1',
    [tenant]
  );
  await fixture.query('UPDATE invoices SET allow_ach=true WHERE tenant_id=$1', [tenant]);
  assert.equal((await call(bank)).available, true);
  const start = (entry: string) => call(bank, { commandId: randomUUID(), entry });
  const action = (setup: string, op: string) => bank + '/' + setup + '/' + op;
  assert.equal((await http(bank, { commandId: randomUUID(), entry: 'check_scan' })).code, 403);
  await fixture.query(
    "INSERT INTO check_scan_enrollments(tenant_id,gateway_id,approval_reference) VALUES($1,$2,'synthetic-lab')",
    [tenant, gateway]
  );
  await fixture.query(
    "UPDATE subscriptions SET plan='Grow',state='trial',valid_during=tstzrange(now()-interval '1 day',now()+interval '12 days','[)') WHERE tenant_id=$1",
    [tenant]
  );
  assert.equal((await http(bank, { commandId: randomUUID(), entry: 'check_scan' })).code, 403);
  await fixture.query("UPDATE subscriptions SET plan='Core',state='paid' WHERE tenant_id=$1", [tenant]);
  assert.equal((await call(bank)).canScan, true);
  const s = await start('check_scan'),
    details = { routing: '110000000', account: '000123456789', kind: 'checking' },
    accept = { holder: 'Test account holder', holderType: 'individual', consent: true };
  assert.equal((await http(action(s.id, 'authorize'), { ...accept, details })).code, 400);
  const synthetic = await readFile(new URL('./fixtures/synthetic-check.png', import.meta.url));
  assert.equal(
    (await http(action(s.id, 'scan'), { photo: Buffer.from('corrupt simulated image').toString('base64') }))
      .code,
    400
  );
  assert.deepEqual(await call(action(s.id, 'scan'), { photo: synthetic.toString('base64') }), {
    routing: details.routing,
    account: details.account
  });
  assert.equal((await http(action(s.id, 'authorize'), { ...accept, details, consent: false })).code, 400);
  assert.equal((await call(action(s.id, 'authorize'), { ...accept, details })).state, 'pending');
  assert.deepEqual((await call(base + '/saved-methods')).methods, []);
  const scan = await call(action(s.id, 'verify'), { amounts: [32, 45] });
  assert.equal(scan.state, 'verified');
  assert.equal(scan.lastFour, '6789');
  const manual = await start('manual');
  assert.equal(
    (await http(action(manual.id, 'authorize'), { ...accept, details: { ...details, routing: '110000001' } }))
      .code,
    409
  );
  assert.equal((await call(action(manual.id, 'authorize'), { ...accept, details })).state, 'pending');
  for (const expected of ['pending', 'pending', 'failed', 'failed'])
    assert.equal((await call(action(manual.id, 'verify'), { amounts: [12, 13] })).state, expected);
  const dec = await start('manual');
  await call(action(dec.id, 'authorize'), { ...accept, details: { ...details, account: '1234500001111' } });
  assert.equal((await call(action(dec.id, 'verify'), { descriptor: 'SM11AA' })).state, 'verified');
  const login = await start('plaid'),
    other = await start('plaid'),
    granted = await call(action(login.id, 'simulate'), { choice: 'savings' });
  assert.equal((await http(action(other.id, 'authorize'), { ...accept, ...granted })).code, 409);
  const linked = await call(action(login.id, 'authorize'), { ...accept, ...granted });
  assert.equal(linked.state, 'pending');
  assert.equal((await call(action(login.id, 'verify'), { amounts: [32, 45] })).state, 'verified');
  assert.equal(linked.lastFour, '4321');
  const saved = await call('/hub/wallet/setup', { commandId: randomUUID(), consent: true });
  await call('/hub/wallet/simulate', { setupId: saved.setupId, outcome: 'visa' });
  const card = await call('/hub/wallet/complete', { setupId: saved.setupId });
  assert.ok(
    (await call(base + '/saved-methods')).methods.some((m: { id: string }) => m.id === card.methodId)
  );
  const body = { amountMinor: '2000', commandId: randomUUID(), methodId: card.methodId, consent: true };
  const primaryToken = token;
  assert.equal((await http('/hub/access/request', { tenantId: tenant, email: secondary })).code, 202);
  const otherMail = (
    await fixture.query(
      'SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2',
      [tenant, secondary]
    )
  ).rows[0].body_text;
  const otherSession = await call('/hub/access/exchange', { token: /#verify=([^\s]+)/.exec(otherMail)![1] });
  token = otherSession.sessionToken;
  assert.equal((await call(base + '/payment-options')).outstandingMinor, '10000');
  assert.deepEqual((await call(base + '/saved-methods')).methods, []);
  assert.equal((await http(base + '/pay-saved', { ...body, commandId: randomUUID() })).code, 404);
  assert.equal((await http(action(s.id, 'revoke'), {})).code, 404);
  token = primaryToken;
  assert.equal((await http(base + '/pay-saved', { ...body, consent: false })).code, 400);
  assert.equal((await http('/hub/invoices/' + full + '/pay-saved', body)).code, 403);
  assert.equal((await call(base + '/pay-saved', body)).status, 'succeeded');
  assert.equal((await call(base + '/pay-saved', body)).status, 'succeeded');
  const debit = { ...body, commandId: randomUUID(), methodId: scan.methodId, amountMinor: '1250' };
  const begun = await call(base + '/pay-saved', debit);
  assert.equal(begun.status, 'processing');
  assert.equal((await call(base + '/pay-saved', debit)).attemptId, begun.attemptId);
  assert.equal((await call(base + '/saved-methods')).pending.id, begun.attemptId);
  assert.equal((await call(base + '/payment-options')).availableMinor, '6750');
  await fixture.query(
    "UPDATE invoice_sim_intents SET settles_at=now()-interval '1 second' WHERE tenant_id=$1 AND attempt_id=$2",
    [tenant, begun.attemptId]
  );
  await drainInvoiceCallback(worker, tenant, origin);
  assert.equal((await call(base + '/saved-status', { attemptId: begun.attemptId })).status, 'succeeded');
  assert.equal((await call(base + '/payment-options')).outstandingMinor, '6750');
  assert.deepEqual(
    (
      await fixture.query(
        'SELECT method,principal_minor::int amount FROM payments WHERE tenant_id=$1 ORDER BY method',
        [tenant]
      )
    ).rows,
    [
      { method: 'ach', amount: 1250 },
      { method: 'card', amount: 2000 }
    ]
  );
  await drainSimulatedSettlement(worker, tenant, origin);
  assert.deepEqual(
    (await fixture.query('SELECT amount_minor::int fee FROM processor_fees WHERE tenant_id=$1', [tenant]))
      .rows,
    [{ fee: 13 }]
  );
  await fixture.query('DELETE FROM check_scan_enrollments WHERE tenant_id=$1', [tenant]);
  assert.equal((await call(bank)).canScan, false);
  assert.equal((await call(action(s.id, 'revoke'), {})).state, 'revoked');
  assert.equal((await http(base + '/pay-saved', { ...debit, commandId: randomUUID() })).code, 404);
  await drainWalletDetachment(worker, tenant);
  assert.equal(
    (
      await fixture.query('SELECT detached FROM bank_link_simulations WHERE tenant_id=$1 AND setup_id=$2', [
        tenant,
        s.id
      ])
    ).rows[0].detached,
    true
  );
  for (const table of [
    'customer_bank_setups',
    'bank_authorizations',
    'bank_link_simulations',
    'payment_methods'
  ]) {
    const serialized = JSON.stringify(
      (await fixture.query('SELECT * FROM ' + table + ' WHERE tenant_id=$1', [tenant])).rows
    );
    for (const secret of [
      details.routing,
      details.account,
      granted.publicToken,
      synthetic.toString('base64').slice(0, 100)
    ])
      assert.equal(serialized.includes(secret), false);
  }
  // A UK customer may save a card for a future charge; the merchant's US bank and scan options disappear.
  await fixture.query("UPDATE tenants SET country='GB',currency='GBP' WHERE id=$1", [tenant]);
  await fixture.query(
    "UPDATE payment_gateways SET country='GB',ach_transaction_limit_minor=NULL,ach_day_limit_minor=NULL,ach_30_day_limit_minor=NULL WHERE tenant_id=$1",
    [tenant]
  );
  assert.equal((await call(bank)).available, false);
  assert.equal((await http(bank, { entry: 'plaid', commandId: randomUUID() })).code, 403);
  const british = await call('/hub/wallet/setup', { commandId: randomUUID(), consent: true });
  await call('/hub/wallet/simulate', { setupId: british.setupId, outcome: 'mastercard' });
  const debitCard = await call('/hub/wallet/complete', { setupId: british.setupId });
  const uk = await appPool.connect();
  let gbp: string;
  try {
    await uk.query('BEGIN');
    await uk.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
    gbp = (
      await issueInvoiceDocument(uk, {
        tenantId: tenant,
        clientId: client,
        propertyId: property,
        issuedOn: '2026-11-30',
        dueOn: '2026-12-30',
        currency: 'GBP',
        sourceKey: 'uk',
        allowPartial: false,
        lines: [{ description: 'Service', quantity: '1', unitPriceMinor: '5099', taxable: false }]
      })
    ).id;
    await uk.query('COMMIT');
  } catch (e) {
    await uk.query('ROLLBACK');
    throw e;
  } finally {
    uk.release();
  }
  const ukResult = await call('/hub/invoices/' + gbp + '/pay-saved', {
    methodId: debitCard.methodId,
    commandId: randomUUID(),
    consent: true,
    amountMinor: '5099'
  });
  assert.equal(ukResult.status, 'succeeded');
  assert.deepEqual(
    (
      await fixture.query(
        'SELECT currency,principal_minor::text amount FROM payments WHERE tenant_id=$1 AND attempt_id=$2',
        [tenant, ukResult.attemptId]
      )
    ).rows,
    [{ currency: 'GBP', amount: '5099' }]
  );
});
