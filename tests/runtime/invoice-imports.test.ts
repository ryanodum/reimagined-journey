import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { parseInvoiceFile } from '../../packages/domains/src/invoice-imports.ts';

const head = 'invoiceNumber,clientName,issuedOn,dueOn,currency,description,quantity,lineTotalMinor,taxable\n';
const line = (number: string, client = 'Avery') =>
  [number, client, '2026-05-01', '2026-06-01', 'USD', 'Pump service', '3', '1000', 'false'].join(',');
test('Invoice import enforces 5000 rows and 100 items per invoice at the actual parser', () => {
  const rows = Array.from({ length: 5000 }, (_, i) => line('B' + Math.floor(i / 100)));
  assert.equal(parseInvoiceFile(head + rows.join('\r\n')).rows, 5000);
  assert.throws(() => parseInvoiceFile(head + rows.concat(line('Another')).join('\n')), /5,000/);
  assert.throws(() => parseInvoiceFile(head + Array(101).fill(line('One')).join('\n')), /100 imported/);
  rows[4999] = line('B49').replace(',3,1000,', ',abc,1000,');
  assert.throws(() => parseInvoiceFile(head + rows.join('\n')), /quantity/);
});
test('HTTP invoice import uses total line prices, rolls back a bad final group, and reverses an untouched batch exactly once', async (t) => {
  const fx = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const api = await buildServer({ appPool, identityPool }),
    origin = await api.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await api.close();
    await Promise.all([fx.end(), appPool.end(), identityPool.end()]);
  });
  const tenant = randomUUID(),
    identity = randomUUID(),
    client = randomUUID(),
    email = identity + '@example.test',
    password = 'Import fixture password',
    key = randomUUID();
  await fx.query(
    "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Import workspace','US','USD')",
    [tenant]
  );
  await fx.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Core',1,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),4900)",
    [tenant]
  );
  await fx.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
    identity,
    email,
    await hashPassword(password)
  ]);
  await fx.query(
    "INSERT INTO members(tenant_id,identity_id,display_name,role_key,state) VALUES($1,$2,'Owner','owner','active')",
    [tenant, identity]
  );
  await fx.query("INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,'Avery','person')", [
    tenant,
    client
  ]);
  const login = await fetch(origin + '/v1/session/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tenantId: tenant, email, password })
  });
  const token = (await login.json()).accessToken;
  const send = (k: string, csv: string) =>
    fetch(origin + '/v1/invoice-imports/' + k + '/file', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'text/csv',
        'x-invoice-filename': 'historical.csv'
      },
      body: csv
    });
  const gql = async (q: string, v: object = {}) =>
    (
      await fetch(origin + '/api/graphql/2026-11-01', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ query: q, variables: v })
      })
    ).json();
  const csv = head + line('H-51') + '\n' + line('H-52'),
    bad = await send(key, csv.replace('H-52,Avery', 'H-52,Missing'));
  assert.equal(bad.status, 400, await bad.clone().text());
  assert.equal(
    (await fx.query('SELECT count(*)::int n FROM invoices WHERE tenant_id=$1', [tenant])).rows[0].n,
    0
  );
  const accepted = await send(key, csv);
  assert.equal(accepted.status, 200, await accepted.clone().text());
  assert.equal((await accepted.json()).documentCount, 2);
  assert.equal((await send(key, csv)).status, 200);
  assert.equal((await send(randomUUID(), csv)).status, 409);
  const rows = await fx.query(
    'SELECT number,total_minor::int total FROM invoices WHERE tenant_id=$1 AND import_id=$2 ORDER BY number',
    [tenant, key]
  );
  assert.deepEqual(rows.rows, [
    { number: 'H-51', total: 1000 },
    { number: 'H-52', total: 1000 }
  ]);
  assert.equal(
    (await fx.query('SELECT count(*)::int n FROM invoice_deliveries WHERE tenant_id=$1', [tenant])).rows[0].n,
    0
  );
  const history = await gql('{invoiceImports{id filename documentCount state}}');
  assert.equal(history.data?.invoiceImports[0].id, key, JSON.stringify(history));
  const undo = 'mutation($b:ID!){revertInvoiceImport(batchId:$b){state documentCount}}';
  for (let i = 0; i < 2; i++) {
    const result = await gql(undo, { b: key });
    assert.equal(result.data?.revertInvoiceImport.state, 'reverted', JSON.stringify(result));
  }
  assert.equal(
    (
      await fx.query(
        'SELECT count(*)::int n FROM journal_entries WHERE tenant_id=$1 AND reversal_of IS NOT NULL',
        [tenant]
      )
    ).rows[0].n,
    2
  );
  assert.equal(
    (
      await fx.query(
        "SELECT sum(l.debit_minor-l.credit_minor)::int n FROM journal_lines l JOIN chart_accounts a ON(a.tenant_id,a.id)=(l.tenant_id,l.account_id) WHERE l.tenant_id=$1 AND a.control_role='accounts_receivable'",
        [tenant]
      )
    ).rows[0].n,
    0
  );
  const touched = randomUUID();
  assert.equal((await send(touched, head + line('H-60') + '\n' + line('H-61'))).status, 200);
  await fx.query(
    "UPDATE invoices SET allow_card=false,revision=revision+1 WHERE tenant_id=$1 AND number='H-61'",
    [tenant]
  );
  assert.equal((await gql(undo, { b: touched })).errors[0].extensions.code, 'CONFLICT');
  assert.equal(
    (
      await fx.query(
        "SELECT count(*)::int n FROM invoices WHERE tenant_id=$1 AND import_id=$2 AND state='issued'",
        [tenant, touched]
      )
    ).rows[0].n,
    2
  );
});
