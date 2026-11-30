import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { issueInvoiceDocument } from '../../packages/domains/src/financial-invoices.ts';
import { drainInvoiceCallback } from '../../services/worker/src/invoice-callbacks.ts';

test('Invoice checkout authorizes only delivered documents, reserves partial principal, isolates tips and reconciles signed delayed callbacks once', async (t) => {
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
  const base = '/hub/invoices/' + invoice,
    opt = await http(base + '/payment-options');
  assert.equal(opt.code, 200, JSON.stringify(opt));
  assert.equal(opt.data.outstandingMinor, '10000');
  assert.equal(opt.data.allowPartial, true);
  assert.equal((await http('/hub/invoices/' + randomUUID() + '/payment-options')).code, 404);
  const body = { commandId: randomUUID(), amountMinor: '2500', tipMinor: '300' };
  assert.equal((await http('/hub/invoices/' + full + '/checkout', body)).code, 409);
  const start = await http(base + '/checkout', body);
  assert.equal(start.code, 200, JSON.stringify(start));
  assert.equal(start.data.simulator, true);
  assert.equal((await http(base + '/checkout', body)).data.attemptId, start.data.attemptId);
  assert.equal((await http(base + '/payment-options')).data.availableMinor, '7500');
  assert.equal(
    (await http(base + '/checkout', { ...body, commandId: randomUUID(), amountMinor: '9000' })).code,
    409
  );
  const delay = await http(base + '/simulate', { attemptId: start.data.attemptId, choice: 'delay' });
  assert.equal(delay.code, 200, JSON.stringify(delay));
  assert.equal(delay.data.status, 'processing');
  await fixture.query(
    "UPDATE invoice_sim_intents SET settles_at=now()-interval '1 second' WHERE tenant_id=$1 AND attempt_id=$2",
    [tenant, start.data.attemptId]
  );
  await Promise.all([
    drainInvoiceCallback(worker, tenant, origin),
    drainInvoiceCallback(worker, tenant, origin)
  ]);
  assert.equal((await http(base + '/refresh', { attemptId: start.data.attemptId })).data.status, 'succeeded');
  assert.equal((await http(base + '/payment-options')).data.outstandingMinor, '7500');
  assert.deepEqual(
    (
      await fixture.query(
        'SELECT principal_minor::int principal,tip_minor::int tip FROM payments WHERE tenant_id=$1',
        [tenant]
      )
    ).rows,
    [{ principal: 2500, tip: 300 }]
  );
  const second = await http(base + '/checkout', { commandId: randomUUID(), amountMinor: '7500' });
  assert.equal(second.code, 200);
  assert.equal(
    (await http(base + '/simulate', { attemptId: second.data.attemptId, choice: 'decline' })).data.status,
    'declined'
  );
  assert.equal((await http(base + '/payment-options')).data.availableMinor, '7500');
  // A processor-issued limit and an invoice opt-in are independently required.
  assert.equal((await http(base+'/payment-options')).data.allowAch,false);
  await fixture.query('UPDATE invoices SET allow_ach=true WHERE tenant_id=$1 AND id=$2',[tenant,invoice]);
  assert.equal((await http(base+'/payment-options')).data.allowAch,false);
  await fixture.query('UPDATE payment_gateways SET ach_transaction_limit_minor=2600,ach_day_limit_minor=3000,ach_30_day_limit_minor=3500 WHERE tenant_id=$1 AND id=$2',[tenant,gateway]);
  assert.equal((await http(base+'/payment-options')).data.allowAch,true);
  const bank=await http(base+'/checkout',{commandId:randomUUID(),amountMinor:'2500',channel:'ach'});
  assert.equal(bank.code,200,JSON.stringify(bank));const bankId=bank.data.attemptId;
  const authorized=await http(base+'/simulate',{attemptId:bankId,choice:'approve'});
  assert.equal(authorized.data.status,'processing',JSON.stringify(authorized));
  assert.equal((await http(base+'/checkout',{commandId:randomUUID(),amountMinor:'1500',channel:'ach'})).code,409);
  assert.equal((await fixture.query('SELECT count(*)::int n FROM payments WHERE tenant_id=$1 AND attempt_id=$2',[tenant,bankId])).rows[0].n,0);
  await fixture.query("UPDATE invoice_sim_intents SET settles_at=now()-interval '1 second' WHERE tenant_id=$1 AND attempt_id=$2",[tenant,bankId]);
  for (let i=0;i<2;i++) assert.equal((await http(base+'/refresh',{attemptId:bankId})).data.status,'succeeded');
  assert.deepEqual((await fixture.query('SELECT method,principal_minor::text amount FROM payments WHERE tenant_id=$1 AND attempt_id=$2',[tenant,bankId])).rows,[{method:'ach',amount:'2500'}]);
  await fixture.query("UPDATE payment_attempts SET created_at=now()-interval '2 days' WHERE tenant_id=$1 AND id=$2",[tenant,bankId]);
  assert.equal((await http(base+'/checkout',{commandId:randomUUID(),amountMinor:'2000',channel:'ach'})).code,409);
  for (const wallet of ['apple_pay','google_pay']){
    const w=await http(base+'/checkout',{commandId:randomUUID(),amountMinor:'500'});
    assert.equal((await http(base+'/simulate',{attemptId:w.data.attemptId,choice:wallet})).data.status,'succeeded');
    assert.equal((await fixture.query('SELECT method FROM payments WHERE tenant_id=$1 AND attempt_id=$2',[tenant,w.data.attemptId])).rows[0].method,wallet);
  }
  await fixture.query("UPDATE invoice_deliveries SET state='failed' WHERE tenant_id=$1 AND invoice_id=$2", [
    tenant,
    invoice
  ]);
  assert.equal((await http(base + '/refresh', { attemptId: start.data.attemptId })).code, 404);
});
