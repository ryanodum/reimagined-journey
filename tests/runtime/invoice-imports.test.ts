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

  await t.test('Concurrent commands for the same invoice number commit exactly once', async () => {
    const keys = [randomUUID(), randomUUID()];
    const replies = await Promise.all(keys.map(k => send(k, head + line('SAME-NUMBER'))));
    assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 409]);
    const committed = await fx.query(`SELECT i.issue_entry_id,e.posted FROM invoices i
      JOIN journal_entries e ON (e.tenant_id,e.id)=(i.tenant_id,i.issue_entry_id)
      WHERE i.tenant_id=$1 AND i.import_id=ANY($2::uuid[]) AND i.number='SAME-NUMBER'`, [tenant,keys]);
    assert.equal(committed.rowCount,1);
    assert.equal(committed.rows[0].posted,true);
    assert.equal((await fx.query('SELECT FROM invoice_import_sources WHERE tenant_id=$1 AND import_id=ANY($2::uuid[])',[tenant,keys])).rowCount,1);
  });

  await t.test('Intersect customer selectors and protect delivered invoices', async () => {
    const duplicateClient = randomUUID(),
      property = randomUUID(),
      address = 'shared@example.test';
    await fx.query("INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,'Blair','person')", [
      tenant,
      duplicateClient,
    ]);
    for (const who of [client, duplicateClient]) {
      const contact = randomUUID();
      await fx.query("INSERT INTO contacts(tenant_id,id,client_id,display_name) VALUES($1,$2,$3,'Billing')", [
        tenant,
        contact,
        who,
      ]);
      await fx.query(
        "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value) VALUES($1,$2,'email',$3)",
        [tenant, contact, address],
      );
    }
    await fx.query(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'1 Sample','Test','US')",
      [tenant, property, client],
    );
    const matchFile = (fields: string[], values: string[], number: string) =>
      [
        [
          'invoiceNumber',
          ...fields,
          'issuedOn',
          'dueOn',
          'currency',
          'description',
          'quantity',
          'lineTotalMinor',
        ].join(','),
        [number, ...values, '2026-05-01', '2026-06-01', 'USD', 'Service', '1', '750'].join(','),
      ].join('\n');
    assert.equal((await send(randomUUID(), matchFile(['clientEmail'], [address], 'AMBIGUOUS'))).status, 400);
    assert.equal(
      (await send(randomUUID(), matchFile(['clientId', 'clientName'], [client, 'Blair'], 'DISAGREE'))).status,
      400,
    );
    assert.equal(
      (
        await send(
          randomUUID(),
          matchFile(['clientId', 'propertyId'], [duplicateClient, property], 'WRONG-PROPERTY'),
        )
      ).status,
      400,
    );
    const delivered = randomUUID();
    assert.equal(
      (
        await send(
          delivered,
          matchFile(
            ['clientName', 'clientEmail', 'propertyId'],
            ['aVeRy', address.toUpperCase(), property],
            'DELIVERED',
          ),
        )
      ).status,
      200,
    );
    await fx.query(
      `INSERT INTO invoice_deliveries(tenant_id,invoice_id,channel,recipient_ref,document_revision,kind,due_at,state,attempt_key)
      SELECT tenant_id,id,'email',$2,revision,'delivery',now(),'sent','fixture-delivery' FROM invoices WHERE tenant_id=$1 AND number='DELIVERED'`,
      [tenant, address],
    );
    const protectedResult = await gql(undo, { b: delivered });
    assert.equal(protectedResult.errors?.[0].extensions.code, 'CONFLICT');
    assert.equal(
      (await fx.query("SELECT state FROM invoices WHERE tenant_id=$1 AND number='DELIVERED'", [tenant])).rows[0]
        .state,
      'issued',
    );
  });

  await t.test('Reversion sees a delivery that committed while acquiring its invoice row locks', async () => {
    const batch=randomUUID();
    assert.equal((await send(batch,head+line('DELIVERY-RACE-A')+'\n'+line('DELIVERY-RACE-B'))).status,200);
    const mail=await fx.connect();
    let revert:ReturnType<typeof gql> | undefined;
    try {
      await mail.query('BEGIN');
      const pid=(await mail.query('SELECT pg_backend_pid() pid')).rows[0].pid;
      await mail.query(`INSERT INTO invoice_deliveries(tenant_id,invoice_id,channel,recipient_ref,document_revision,kind,due_at,state,attempt_key)
        SELECT tenant_id,id,'email','recipient@example.test',revision,'delivery',now(),'sent','pending-mail'
        FROM invoices WHERE tenant_id=$1 AND number='DELIVERY-RACE-B'`,[tenant]);
      revert=gql(undo,{b:batch});
      const until=Date.now()+10000;
      while(!(await fx.query('SELECT FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))',[pid])).rowCount){
        assert.ok(Date.now()<until,'reversion did not wait for the incoming delivery');
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      await mail.query('COMMIT');
    }finally{await mail.query('ROLLBACK');mail.release();}
    const result=await revert!;
    assert.equal(result.errors?.[0].extensions.code,'CONFLICT');
    assert.equal((await fx.query("SELECT count(*)::int n FROM invoices WHERE tenant_id=$1 AND import_id=$2 AND state='issued'",[tenant,batch])).rows[0].n,2);
  });

  await t.test('Freeze exact gross and dated tax amounts and advance the invoice sequence', async () => {
    // The CSV total is authoritative even when four decimal places of per-unit
    // price cannot reproduce it. Freeze the dated component and explicit line tax.
    const profile = randomUUID(),
      rate = randomUUID(),
      retired = randomUUID();
    await fx.query(
      "INSERT INTO tax_profiles(tenant_id,id,name,region,discount_order,is_default) VALUES($1,$2,'Local','US','proportional',true)",
      [tenant, profile],
    );
    await fx.query(
      "INSERT INTO tax_rates(tenant_id,id,name,jurisdiction,rate,effective_on,retired_on) VALUES($1,$2,'Current','Town',0.125,'2025-01-01',null),($1,$3,'Old','Town',0.1,'2024-01-01','2025-01-01')",
      [tenant, rate, retired],
    );
    await fx.query('INSERT INTO tax_components(tenant_id,tax_profile_id,tax_rate_id) VALUES($1,$2,$3),($1,$2,$4)', [
      tenant,
      profile,
      rate,
      retired,
    ]);
    const decimalBatch = randomUUID();
    const precise = [
      'invoiceNumber,clientId,issuedOn,dueOn,currency,description,quantity,lineTotalMinor,taxable,discountMinor,taxRateBps',
      [
        'INV-000500',
        client,
        '2026-05-01',
        '2026-06-01',
        'USD',
        'Bulk parts',
        '1234567',
        '1000',
        'true',
        '101',
        '',
      ].join(','),
      ['INV-000500', client, '2026-05-01', '2026-06-01', 'USD', 'Setup', '1', '123', 'true', '0', '250'].join(','),
      ['EX-1', client, '2026-05-01', '2026-06-01', 'USD', 'Other', '1', '50', 'false', '0', ''].join(','),
    ].join('\n');
    const posted = await send(decimalBatch, precise);
    assert.equal(posted.status, 200, await posted.clone().text());
    const doc = (
      await fx.query(
        "SELECT id,subtotal_minor,discount_minor,tax_minor,total_minor,issue_entry_id,discount_order FROM invoices WHERE tenant_id=$1 AND number='INV-000500'",
        [tenant],
      )
    ).rows[0];
    assert.deepEqual(
      [doc.subtotal_minor, doc.discount_minor, doc.tax_minor, doc.total_minor, doc.discount_order],
      ['1123', '101', '115', '1137', 'proportional'],
    );
    assert.deepEqual(
      (
        await fx.query(
          `SELECT a.control_role,sum(l.debit_minor-l.credit_minor)::text amount FROM journal_lines l
      JOIN chart_accounts a ON(a.tenant_id,a.id)=(l.tenant_id,l.account_id) WHERE l.tenant_id=$1 AND l.entry_id=$2 GROUP BY a.control_role ORDER BY a.control_role`,
          [tenant, doc.issue_entry_id],
        )
      ).rows,
      [
        { control_role: 'accounts_receivable', amount: '1137' },
        { control_role: 'sales_discounts', amount: '101' },
        { control_role: 'sales_revenue', amount: '-1123' },
        { control_role: 'sales_tax_payable', amount: '-115' },
      ],
    );
    assert.equal(
      (await fx.query('SELECT last_invoice FROM financial_document_sequences WHERE tenant_id=$1', [tenant])).rows[0]
        .last_invoice,
      '501',
    );
    assert.deepEqual(
      (
        await fx.query(
          'SELECT rate_id,tax_minor FROM invoice_tax_lines WHERE tenant_id=$1 AND invoice_id=$2 ORDER BY tax_minor DESC',
          [tenant, doc.id],
        )
      ).rows,
      [
        { rate_id: rate, tax_minor: '112' },
        { rate_id: null, tax_minor: '3' },
      ],
    );
    assert.equal((await gql(undo, { b: decimalBatch })).data.revertInvoiceImport.state, 'reverted');
  });

  await t.test('A claimed durable import checks its grant after obtaining the posting slot', async () => {
    const gate=await fx.connect(),change=await fx.connect(),command=randomUUID();
    try {
      await gate.query('BEGIN');
      const pid=(await gate.query("SELECT pg_backend_pid() pid,pg_advisory_xact_lock(hashtextextended('invoice-import/'||$1::text,0))",[tenant])).rows[0].pid;
      const queued=await fetch(origin+'/v1/staff-operations/'+command,{
        method:'POST',headers:{authorization:'Bearer '+token,'content-type':'text/csv','x-invoice-filename':'queued.csv'},
        body:head+line('REVOKED-WHILE-WAITING')
      });
      assert.equal(queued.status,202,await queued.clone().text());
      const until=Date.now()+10000;
      while(!(await fx.query('SELECT FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))',[pid])).rowCount) {
        assert.ok(Date.now()<until,'worker did not reach the occupied invoice posting slot');
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      await change.query('BEGIN');
      await change.query("SET LOCAL lock_timeout='1500ms'");
      await change.query(`INSERT INTO member_permissions(tenant_id,member_id,capability,action,effect,changed_by)
        SELECT tenant_id,id,'invoices','import','deny',id FROM members WHERE tenant_id=$1 AND state='active'`,[tenant]);
      await change.query('COMMIT');
      await gate.query('COMMIT');
      const deadline=Date.now()+12000;
      let receipt;
      do {
        receipt=(await fx.query('SELECT state,error_code,affected FROM fsm_office.operations WHERE tenant_id=$1 AND id=$2',[tenant,command])).rows[0];
        if(receipt?.state==='failed'||receipt?.state==='completed') break;
        assert.ok(Date.now()<deadline,'worker did not settle the revoked command');
        await new Promise(resolve=>setTimeout(resolve,20));
      }while(true);
      assert.deepEqual(receipt,{state:'failed',error_code:'FORBIDDEN',affected:null});
      assert.equal((await fx.query('SELECT FROM invoice_imports WHERE tenant_id=$1 AND id=$2',[tenant,command])).rowCount,0);
      assert.equal((await fx.query("SELECT FROM invoices WHERE tenant_id=$1 AND number='REVOKED-WHILE-WAITING'",[tenant])).rowCount,0);
    }finally{
      await gate.query('ROLLBACK');gate.release();
      await change.query('ROLLBACK');change.release();
      await fx.query("DELETE FROM member_permissions WHERE tenant_id=$1 AND capability='invoices' AND action='import'",[tenant]);
    }
  });

  await t.test('Serialize revocation and period close while unrelated customer creation completes', async () => {
    // Hold the invoice sequence, then wait for the authorized upload to reach posting.
    // Policy changes and logout must wait; ordinary customer creation must finish.
    const watcher = await fx.connect(),
      setting = await fx.connect(),
      queuedKey = randomUUID();
    let pending: Promise<Response> | undefined;
    try {
      await watcher.query('BEGIN');
      const holder = (
        await watcher.query(
          "SELECT pg_backend_pid() pid FROM financial_document_sequences WHERE tenant_id=$1 FOR UPDATE",
          [tenant],
        )
      ).rows[0].pid;
      pending = send(queuedKey, head + line('RACE-1'));
      const until = Date.now() + 10000;
      while (
        !(
          await fx.query(
            'SELECT FROM pg_stat_activity a WHERE a.datname=current_database() AND $1=ANY(pg_blocking_pids(a.pid))',
            [holder],
          )
        ).rowCount
      ) {
        assert.ok(Date.now() < until, 'upload did not reach posting lock');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const create = await gql('mutation($i:CreateClientInput!){createClient(input:$i){id}}', {
        i: { requestId: randomUUID(), displayName: 'Unrelated customer', kind: 'person', lifecycle: 'client' },
      });
      assert.ok(create.data?.createClient.id, JSON.stringify(create));
      for (const statement of [
        "UPDATE tenants SET access_state='restricted' WHERE id=$1",
        "UPDATE members SET role_key='manager' WHERE tenant_id=$1",
        'UPDATE access_sessions SET revoked_at=now() WHERE tenant_id=$1',
        "INSERT INTO book_periods(tenant_id,starts_on,ends_on,state,closed_at,closed_by) SELECT $1,'2026-05-01','2026-05-31','closed',now(),id FROM members WHERE tenant_id=$1",
      ]) {
        await setting.query('BEGIN');
        await setting.query("SET LOCAL lock_timeout='250ms'");
        await assert.rejects(
          setting.query(statement, [tenant]),
          (error) => (error as { code?: string }).code === '55P03',
        );
        await setting.query('ROLLBACK');
      }
    } finally {
      await watcher.query('ROLLBACK');
      watcher.release();
      await setting.query('ROLLBACK');
      setting.release();
    }
    assert.equal((await pending!).status, 200);
    const closedKey = randomUUID();
    await fx.query(
      "INSERT INTO book_periods(tenant_id,starts_on,ends_on,state,closed_at,closed_by) SELECT $1,least(date '2026-05-01',(now() AT TIME ZONE 'Etc/UTC')::date),greatest(date '2026-05-31',(now() AT TIME ZONE 'Etc/UTC')::date),'closed',now(),id FROM members WHERE tenant_id=$1",
      [tenant],
    );
    assert.equal((await send(closedKey, head + line('CLOSED'))).status, 409);
    assert.equal(
      (await fx.query('SELECT FROM invoice_imports WHERE tenant_id=$1 AND id=$2', [tenant, closedKey])).rowCount,
      0,
    );
    const closedReversion=await gql(undo,{b:queuedKey});
    assert.equal(closedReversion.errors?.[0].extensions.code,'CONFLICT');
    assert.equal((await fx.query('SELECT state FROM invoice_imports WHERE tenant_id=$1 AND id=$2',[tenant,queuedKey])).rows[0].state,'committed');
    await fx.query("UPDATE tenants SET access_state='restricted' WHERE id=$1", [tenant]);
    assert.equal((await send(randomUUID(), head + line('RESTRICTED'))).status, 401);
  });
});
