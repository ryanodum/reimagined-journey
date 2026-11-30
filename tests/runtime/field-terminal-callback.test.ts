import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { seedFieldDay } from '../../apps/mobile/tests/seed-field-day.ts';
import { drainTerminalCallback } from '../../services/worker/src/terminal-callbacks.ts';

test('A delayed terminal callback posts the received amount once and credits a client whose invoice was already settled', async (t) => {
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  const appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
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
    identity = randomUUID(),
    email = identity + '@example.test',
    password = 'Terminal fixture password',
    invoice = randomUUID(),
    device = randomUUID(),
    gateway = randomUUID();
  await fixture.query(
    "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Field payments','US','USD')",
    [tenant]
  );
  await fixture.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),49900)",
    [tenant]
  );
  await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
    identity,
    email,
    await hashPassword(password)
  ]);
  await fixture.query(
    "INSERT INTO members(tenant_id,identity_id,display_name,role_key,state) VALUES($1,$2,'Owner','owner','active')",
    [tenant, identity]
  );
  const f = await seedFieldDay(fixture, tenant);
  await fixture.query(
    "INSERT INTO field_devices(tenant_id,id,member_id,install_key,platform) VALUES($1,$2,$3,gen_random_uuid(),'ios')",
    [tenant, device, f.member]
  );
  await fixture.query(
    "INSERT INTO payment_gateways(tenant_id,id,provider,country,credential_ref,merchant_ref,enabled) VALUES($1,$2,'stripe_connect','US','simulator:field','acct_sim',true)",
    [tenant, gateway]
  );
  await fixture.query(
    "INSERT INTO field_terminal_devices(tenant_id,device_id,mode,model,os_version,nfc,approved,location_ref,gateway_id) VALUES($1,$2,'tap','iPhone 15','18.2',true,true,'tml_simtest',$3)",
    [tenant, device, gateway]
  );
  await fixture.query(
    "INSERT INTO terminal_sim_rules(tenant_id,device_id,outcome,available_at) VALUES($1,$2,'delay',now()+interval '1 hour')",
    [tenant, device]
  );
  await fixture.query(
    "INSERT INTO invoices(id,tenant_id,number,client_id,property_id,state,currency,issued_on,subtotal_minor) VALUES($1,$2,'F-002',$3,$4,'issued','USD',current_date,4500)",
    [invoice, tenant, f.client, f.property]
  );
  await fixture.query(
    "INSERT INTO invoice_sources(tenant_id,invoice_id,job_id,tax_fingerprint) VALUES($1,$2,$3,'local')",
    [tenant, invoice, f.job]
  );
  const login = await fetch(origin + '/v1/session/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tenantId: tenant, email, password })
  });
  assert.equal(login.status, 200);
  const token = (await login.json()).accessToken;
  const body = { deviceId: device, invoiceId: invoice, commandId: randomUUID() },
    path = origin + '/v1/field/visits/' + f.today.id + '/card-present';
  const collect = (b = body) =>
    fetch(path, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(b)
    });
  const pending = await collect();
  assert.equal(pending.status, 200, await pending.clone().text());
  const attempt = await pending.json();
  assert.equal(attempt.status, 'processing');
  const replay = await collect();
  assert.equal((await replay.json()).id, attempt.id);
  assert.equal((await collect({ ...body, commandId: randomUUID() })).status, 409);
  const unsigned = await fetch(origin + '/v1/field/terminal/callback/' + tenant, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-fieldwork-terminal-signature': 't=' + Math.floor(Date.now() / 1000) + ',v1=' + '0'.repeat(64)
    },
    body: '{}'
  });
  assert.equal(unsigned.status, 401);
  // Another rail closes the invoice before the reader settlement reaches our webhook.
  await fixture.query("UPDATE invoices SET state='paid' WHERE tenant_id=$1 AND id=$2", [tenant, invoice]);
  await fixture.query(
    "UPDATE terminal_sim_intents SET settles_at=now()-interval '1 second' WHERE tenant_id=$1 AND attempt_id=$2",
    [tenant, attempt.id]
  );
  await Promise.all([
    drainTerminalCallback(worker, tenant, origin),
    drainTerminalCallback(worker, tenant, origin)
  ]);
  assert.equal((await (await collect()).json()).status, 'succeeded');
  const row = (
    await fixture.query(
      `SELECT p.principal_minor::int principal,c.original_minor::int credit,
  (SELECT count(*)::int FROM payment_allocations a WHERE (a.tenant_id,a.payment_id)=(p.tenant_id,p.id)) allocations,
  (SELECT sum(l.debit_minor-l.credit_minor)::int FROM journal_lines l WHERE (l.tenant_id,l.entry_id)=(p.tenant_id,p.posted_entry_id)) balance,
  s.callback_at IS NOT NULL acknowledged,s.callback_attempts attempts
  FROM payments p JOIN client_credits c ON(c.tenant_id,c.payment_id)=(p.tenant_id,p.id)
  JOIN terminal_sim_intents s ON(s.tenant_id,s.attempt_id)=(p.tenant_id,p.attempt_id)
  WHERE p.tenant_id=$1 AND p.attempt_id=$2`,
      [tenant, attempt.id]
    )
  ).rows;
  assert.deepEqual(row, [
    { principal: 4500, credit: 4500, allocations: 0, balance: 0, acknowledged: true, attempts: 1 }
  ]);
  await fixture.query(
    "UPDATE terminal_sim_rules SET outcome='decline',available_at=now() WHERE tenant_id=$1",
    [tenant]
  );
  const other = randomUUID();
  await fixture.query(
    "INSERT INTO invoices(id,tenant_id,number,client_id,property_id,state,currency,issued_on,subtotal_minor) VALUES($1,$2,'F-003',$3,$4,'issued','USD',current_date,4500)",
    [other, tenant, f.client, f.property]
  );
  await fixture.query(
    "INSERT INTO invoice_sources(tenant_id,invoice_id,job_id,tax_fingerprint) VALUES($1,$2,$3,'local')",
    [tenant, other, f.job]
  );
  const declined = await collect({ ...body, invoiceId: other, commandId: randomUUID() });
  assert.equal((await declined.json()).status, 'declined');
  await fixture.query("UPDATE terminal_sim_rules SET outcome='approve' WHERE tenant_id=$1", [tenant]);
  const approved = await collect({ ...body, invoiceId: other, commandId: randomUUID() });
  assert.equal((await approved.json()).status, 'succeeded');
  assert.equal(
    (await fixture.query('SELECT state FROM invoices WHERE tenant_id=$1 AND id=$2', [tenant, other])).rows[0]
      .state,
    'paid'
  );
});
