import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import type { ExpenseWorkspace } from '../../packages/contracts/src/expense-intake.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { drainExpenseOcr } from '../../services/worker/src/expense-ocr.ts';
import { seedFieldDay } from '../../apps/mobile/tests/seed-field-day.ts';
import { LocalExpenseExtractor } from '../../packages/connectors/src/expense-ocr.ts';

test('A scanned supplier PDF without a text layer goes through image OCR', async () => {
  const f = await new LocalExpenseExtractor().extract({
    files: [{ path: 'tests/fixtures/expense-ocr/scanned-supplier.pdf', mime: 'application/pdf' }],
    type: 'supplier_invoice',
    currency: 'USD',
  });
  assert.equal(f.invoiceReference, 'R-144');
  assert.equal(f.amountMinor, '3264');
});
test('Receipt intake, one logical five-photo expense, mail routing, scoped review and posted corrections', async (t) => {
  const db = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const api = await buildServer({ appPool, identityPool }),
    base = await api.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await api.close();
    await Promise.all([db.end(), appPool.end(), identityPool.end()]);
  });
  const tenant = randomUUID(),
    identity = randomUUID(),
    email = identity + '@example.test',
    password = 'Receipt intake example test password';
  await db.query("INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Ocr test','US','USD')", [
    tenant,
  ]);
  await db.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Core',1,'paid','month_to_month',tstzrange(now(),NULL,'[)'),9900)",
    [tenant],
  );
  await db.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
    identity,
    email,
    await hashPassword(password),
  ]);
  await db.query(
    "INSERT INTO members(tenant_id,identity_id,display_name,role_key,state) VALUES($1,$2,'Owner','owner','active')",
    [tenant, identity],
  );
  const seed = await seedFieldDay(db, tenant);
  const login = await fetch(base + '/v1/session/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tenantId: tenant, email, password }),
  });
  assert.equal(login.status, 200);
  const token = ((await login.json()) as { accessToken: string }).accessToken;
  const j = async (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') =>
    fetch(base + '/v1/expenses/' + path, {
      method,
      headers: {
        Authorization: 'Bearer ' + token,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  async function good<T>(res: Response): Promise<T> {
    const data = await res.json();
    assert.ok(res.ok, 'HTTP ' + res.status + ' ' + JSON.stringify(data));
    return data as T;
  }
  assert.equal((await j('workspace')).status, 403);
  await db.query(
    "INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount,quote_ref) VALUES($1,'bookkeeping',tstzrange(now(),NULL,'[)'),9900,'licensed-bk')",
    [tenant],
  );
  const workspace = () => j('workspace').then((r) => good<ExpenseWorkspace>(r));
  assert.equal((await workspace()).canScan, true);
  for(const query of ['mutation{connectQuickBooks(mode:"simulator")}','mutation{confirmWorkPayrollPaid(input:{commandId:"'+randomUUID()+'",periodId:"'+randomUUID()+'",confirm:true})}']){
    const res=await fetch(base+'/api/graphql/2026-11-01',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({query})});
    const data=await res.json() as {errors?:{extensions?:{code:string}}[]};assert.equal(data.errors?.[0]?.extensions?.code,'FORBIDDEN');
  }
  // Expense categories are configuration; the fixture represents an existing account category independently of Connect features.
  const chart = (
    await db.query(
      "INSERT INTO chart_accounts(tenant_id,code,name,kind) VALUES($1,'TEST-E','Supplies','expense') RETURNING id",
      [tenant],
    )
  ).rows[0].id;
  const category = (
    await db.query(
      "INSERT INTO expense_categories(tenant_id,code,name,account_id) VALUES($1,'SUP','Supplies',$2) RETURNING id",
      [tenant, chart],
    )
  ).rows[0].id;
  const other = randomUUID();
  await db.query(
    "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency) VALUES($1,$2,$3,$4,22,'one_off','Order install','active','USD')",
    [tenant, other, seed.client, seed.property],
  );
  await db.query(
    "INSERT INTO purchase_orders(tenant_id,number,supplier_ref,job_id,currency,status,created_by) VALUES($1,'FIXTURE-PO','Alder',$2,'USD','sent',$3)",
    [tenant, other, seed.member],
  );
  const pdf = await readFile('tests/fixtures/expense-ocr/supplier.pdf'),
    png = await readFile('tests/fixtures/expense-ocr/receipt.png');
  const pdfFile = { name: 'Supplier invoice.pdf', mime: 'application/pdf', size: pdf.length },
    image = { name: 'Receipt.png', mime: 'image/png', size: png.length };
  const begin = (channel: string, files: unknown[], jobId?: string) =>
    j('uploads', { commandId: randomUUID(), channel, mode: 'auto', files, jobId });
  assert.equal((await begin('supplier_upload', Array(26).fill(pdfFile))).ok, false);
  assert.equal((await begin('mobile', Array(6).fill(image))).status, 422);
  assert.ok((await begin('supplier_upload', Array(25).fill(pdfFile))).ok);
  const postFile = (batch: string, seq: number, bytes: Buffer) =>
    fetch(base + '/v1/expenses/uploads/' + batch + '/files/' + seq, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(bytes),
    });
  const { batchId } = await good<{ batchId: string }>(await begin('supplier_upload', [pdfFile], seed.job));
  assert.equal((await j('uploads/' + batchId + '/submit', {})).status, 409);
  await good(await postFile(batchId, 1, pdf));
  await good(await postFile(batchId, 1, pdf));
  const { documents } = await good<{ documents: string[] }>(await j('uploads/' + batchId + '/submit', {}));
  assert.equal(documents.length, 1);
  assert.deepEqual(
    (await good<{ documents: string[] }>(await j('uploads/' + batchId + '/submit', {}))).documents,
    documents,
  );
  assert.equal(await drainExpenseOcr(db, tenant), true);
  let d = (await workspace()).drafts.find((r) => r.id === documents[0])!;
  assert.deepEqual(
    [d.state, d.supplier, d.invoiceReference, d.amountMinor, d.proposedJobId, d.sourceJobId, d.matchReason],
    ['extracted', 'Alder Hardware', 'INV-77', '10800', other, seed.job, 'Purchase order'],
  );
  const review = {
    commandId: randomUUID(),
    action: 'approve',
    revision: d.revision,
    title: 'Hardware fittings',
    amountMinor: '10900',
    categoryId: category,
  };
  const posted = await good<{ expenseId: string }>(await j('drafts/' + d.id, review));
  assert.deepEqual(await good(await j('drafts/' + d.id, review)), posted);
  assert.equal((await j('drafts/' + d.id, { ...review, commandId: randomUUID() })).status, 409);
  const e = (await good<ExpenseWorkspace>(await j('workspace?q=Hardware'))).expenses[0];
  assert.equal(e.id, posted.expenseId);
  assert.equal(e.jobId, other);
  await good(
    await j(
      'records/' + e.id,
      {
        revision: e.revision,
        commandId: randomUUID(),
        categoryId: category,
        workerId: e.workerId,
        title: 'Revised fittings',
        supplier: 'Alder',
        expenseOn: e.date,
        amountMinor: '10599',
        jobId: other,
        reimbursable: false,
      },
      'PATCH',
    ),
  );
  assert.equal(
    (await good<ExpenseWorkspace>(await j('workspace?q=Revised'))).expenses[0].amountMinor,
    '10599',
  );
  const ledger = (
    await db.query(
      'SELECT count(*)::int n FROM journal_entries WHERE tenant_id=$1 AND document_key=$2 AND posted',
      [tenant, 'expense:' + e.id],
    )
  ).rows[0];
  assert.equal(ledger.n, 3);
  const mobile = await good<{ batchId: string }>(await begin('job', Array(5).fill(image), seed.job));
  for (let i = 1; i <= 5; i++) await good(await postFile(mobile.batchId, i, png));
  const grouped = await good<{ documents: string[] }>(await j('uploads/' + mobile.batchId + '/submit', {}));
  assert.equal(grouped.documents.length, 1);
  await drainExpenseOcr(db, tenant);
  d = (await workspace()).drafts.find((x) => x.id === grouped.documents[0])!;
  assert.equal(d.amountMinor, '3264');
  assert.equal(d.files.length, 5);
  assert.equal(d.proposedJobId, seed.job);
  const file = await j('files/' + d.files[4].id);
  assert.equal(file.status, 200);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), png);
  const neighbor=randomUUID();
  await db.query("INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Neighbor','US','USD')",[neighbor]);
  await db.query("INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now(),NULL,'[)'),49900)",[neighbor]);
  await db.query("INSERT INTO members(tenant_id,identity_id,display_name,role_key,state) VALUES($1,$2,'Owner','owner','active')",[neighbor,identity]);
  const neighborLogin=await good<{accessToken:string}>(await fetch(base+'/v1/session/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({tenantId:neighbor,email,password})}));
  assert.equal((await fetch(base+'/v1/expenses/files/'+d.files[0].id,{headers:{Authorization:'Bearer '+neighborLogin.accessToken}})).status,404);
  const denied=(await db.query("INSERT INTO member_permissions(tenant_id,member_id,capability,action,effect,scope,changed_by) VALUES($1,$2,'expenses','edit','deny','all',$2) RETURNING member_id",[tenant,seed.member])).rows[0];assert.ok(denied);
  assert.equal((await j('drafts/'+d.id,{commandId:randomUUID(),revision:d.revision,action:'reject'})).status,403);
  await db.query("DELETE FROM member_permissions WHERE tenant_id=$1 AND member_id=$2 AND capability='expenses' AND action='edit'",[tenant,seed.member]);
  const { address } = await good<{ address: string }>(await j('forwarding', { action: 'enable' }));
  const mail = {
    MessageID: 'message-77',
    OriginalRecipient: address,
    Attachments: [
      {
        Name: pdfFile.name,
        ContentType: pdfFile.mime,
        ContentLength: pdf.length,
        Content: pdf.toString('base64'),
      },
    ],
  };
  const inbound = await j('inbound', mail);
  assert.equal(inbound.status, 401);
  const emitted = await good(await j('simulate-email', mail));
  assert.deepEqual(await good(await j('simulate-email', mail)), emitted);
  await good(await j('forwarding', { action: 'rotate' }));
  assert.equal((await j('simulate-email', mail)).status, 403);
  await drainExpenseOcr(db, tenant);
  assert.ok((await workspace()).drafts.some((d) => d.channel === 'email' && d.amountMinor === '10800'));
  await good(
    await j('records', {
      commandId: randomUUID(),
      categoryId: category,
      amountMinor: '7800',
      title: 'Office supplies',
      expenseOn: '2026-10-22',
      reimbursable: false,
    }),
  );
  assert.equal((await good<ExpenseWorkspace>(await j('workspace?q=Office'))).expenses[0].jobId, null);
  await db.query(
    "UPDATE addon_subscriptions SET effective_during=tstzrange(lower(effective_during),now(),'[)') WHERE tenant_id=$1",
    [tenant],
  );
  assert.equal((await j('workspace')).status, 403);
  await db.query("UPDATE subscriptions SET plan='Connect' WHERE tenant_id=$1", [tenant]);
  assert.equal((await workspace()).canScan, false);
  assert.equal((await begin('mobile', [image])).status, 403);
});
