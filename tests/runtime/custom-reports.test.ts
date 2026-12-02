import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { seedFieldDay } from '../../apps/mobile/tests/seed-field-day.ts';
import type { CustomReportRecord, ReportOutput } from '../../packages/contracts/src/custom-reports.ts';
import { validateReportPlan } from '../../packages/domains/src/custom-report-plan.ts';
import { remaining } from '../../packages/domains/src/custom-reports.ts';
test('Report grammar admits only authorized fields, supported expressions and safe cross-currency aggregation', () => {
  const catalog = [
    {
      key: 'invoices',
      label: 'Invoices',
      columns: ['id', 'status', 'currency', 'amountMinor'],
      monetary: ['amountMinor'],
    },
  ];
  const plan = {
    kind: 'summary',
    series: [{ dataset: 'invoices', metrics: [{ column: 'amountMinor', aggregate: 'sum' }], filters: [] }],
    groupBy: ['status'],
    columns: [],
    chart: 'bar',
  };
  assert.deepEqual(validateReportPlan(plan, catalog).groupBy, ['status', 'currency']);
  assert.throws(() => validateReportPlan({ ...plan, rawSql: 'select something' }, catalog));
  assert.throws(() => validateReportPlan({ ...plan, groupBy: ['password_hash'] }, catalog));
  assert.throws(() =>
    validateReportPlan({ ...plan, series: [{ ...plan.series[0], dataset: 'unavailable' }] }, catalog),
  );
  assert.throws(() => remaining(Date.now() - 1), /five-minute/);
});
test('Plus report drafts, private/shared publication, cross-source aggregation, fixed snapshots and orphan prevention over HTTP', async (t) => {
  const db = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const api = await buildServer({ appPool, identityPool }),
    host = await api.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await api.close();
    await Promise.all([db.end(), appPool.end(), identityPool.end()]);
  });
  const tenant = randomUUID();
  await db.query(
    "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Custom reporting','US','USD')",
    [tenant],
  );
  await db.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now(),NULL,'[)'),49900)",
    [tenant],
  );
  async function member(role: string) {
    const mid = randomUUID(),
      identity = randomUUID(),
      email = identity + '@example.test',
      password = 'Custom report test password';
    await db.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      identity,
      email,
      await hashPassword(password),
    ]);
    await db.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Reporter',$4,'active')",
      [tenant, mid, identity, role],
    );
    const res = await fetch(host + '/v1/session/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: tenant, email, password }),
    });
    assert.equal(res.status, 200);
    return { id: mid, token: (await res.json()).accessToken as string };
  }
  const creator = await member('admin'),
    successor = await member('owner'),
    crew = await member('field_crew'),
    seed = await seedFieldDay(db, tenant);
  async function invoice(amount: number) {
    await db.query(
      "INSERT INTO invoices(tenant_id,number,client_id,property_id,state,currency,issued_on,subtotal_minor) VALUES($1,$2,$3,$4,'issued','USD',current_date,$5)",
      [tenant, randomUUID(), seed.client, seed.property, amount],
    );
  }
  await invoice(12000);
  await invoice(18000);
  const request = (token: string, path = '', body?: unknown) =>
    fetch(host + '/v1/reports/custom' + (path ? '/' + path : ''), {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: 'Bearer ' + token,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  async function ok<T>(res: Response): Promise<T> {
    const d = await res.json();
    assert.ok(res.ok, res.status + ' ' + JSON.stringify(d));
    return d;
  }
  assert.equal((await request(crew.token)).status, 403);
  type D = {
    report: CustomReportRecord;
    snapshot: ReportOutput | null;
    needsRefresh: boolean;
    plan: { series: { dataset: string }[] };
  };
  await db.query("INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor) VALUES($1,$2,0,'Field work',2,1200,700)",[tenant,seed.job]);
  const jobReport=await ok<{id:string}>(await request(successor.token,'generate',{
    commandId:randomUUID(),title:'Field work profit',prompt:'Show total profit for one-off jobs by currency.'
  }));
  const jobResults=await ok<D>(await request(successor.token,jobReport.id+'?view=draft'));
  assert.deepEqual(jobResults.plan.series.map(s=>s.dataset),['one-off-jobs']);
  const jobMeasure=jobResults.snapshot?.columns.find(c=>c.label.startsWith('One Off Jobs sum'));
  assert.ok(jobMeasure,JSON.stringify(jobResults.snapshot));
  assert.equal(jobResults.snapshot?.rows[0][jobMeasure.key],'1000');
  const generate = {
    commandId: randomUUID(),
    title: 'Visits and invoicing',
    prompt: 'Compare invoice totals and number of visits by client as a bar chart.',
  };
  const created = await ok<{ id: string; revision: number }>(
    await request(creator.token, 'generate', generate),
  );
  assert.equal(created.revision, 1);
  async function graphql(token: string, query: string, variables: Record<string, unknown>) {
    const res = await fetch(host + '/api/graphql/2026-11-01', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    const payload = await res.json();
    assert.ok(!payload.errors, JSON.stringify(payload.errors));
    return payload.data;
  }
  const duplicate = await graphql(
    creator.token,
    'mutation($input:CustomReportDraftInput!){generateCustomReport(input:$input){id revision}}',
    { input: generate },
  );
  assert.deepEqual(duplicate.generateCustomReport, created);

  assert.deepEqual(await ok(await request(creator.token, 'generate', generate)), created);
  const get = (token = creator.token, view = 'draft') =>
    request(token, created.id + '?view=' + view).then(ok<D>);
  let detail = await get();
  assert.equal(detail.snapshot?.chart, 'bar');
  const measure = detail.snapshot?.columns.find((c) => c.label.startsWith('Invoices sum'))!.key;
  assert.equal(detail.snapshot?.rows[0][measure], '30000');
  assert.equal((await request(successor.token, created.id + '?view=draft')).status, 404);
  const publish = (visibility: string) =>
    request(creator.token, 'publish', { commandId: randomUUID(), id: created.id, revision: 1, visibility });
  await ok(await publish('private'));
  assert.equal((await request(successor.token, created.id)).status, 404);
  await ok(await publish('all_admins'));
  detail = await get(successor.token, 'published');
  assert.equal(detail.snapshot?.rows[0][measure], '30000');
  await invoice(5700);
  assert.equal((await get(successor.token, 'published')).snapshot?.rows[0][measure], '30000');
  await ok(
    await request(successor.token, 'refresh', { commandId: randomUUID(), id: created.id, revision: 1 }),
  );
  assert.equal((await get()).snapshot?.rows[0][measure], '35700');
  const edited = await ok<{ revision: number }>(
    await request(creator.token, 'generate', {
      commandId: randomUUID(),
      id: created.id,
      expectedRevision: 1,
      title: 'Revised report',
      prompt: 'Show the same comparison as a line chart.',
    }),
  );
  assert.equal(edited.revision, 2);
  assert.equal((await get()).snapshot?.chart, 'line');
  assert.equal((await get(successor.token, 'published')).snapshot?.chart, 'bar');
  assert.equal(
    (
      await request(creator.token, 'generate', {
        commandId: randomUUID(),
        id: created.id,
        expectedRevision: 1,
        title: 'Stale',
        prompt: 'List invoices.',
      })
    ).status,
    409,
  );
  const revoke = await fetch(host + '/api/graphql/2026-11-01', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + successor.token, 'content-type': 'application/json' },
    body: JSON.stringify({
      query: 'mutation($input:TeamStateInput!){deactivateTeamMember(input:$input){id state}}',
      variables: { input: { requestId: randomUUID(), memberId: creator.id } },
    }),
  });
  assert.equal((await revoke.json()).data?.deactivateTeamMember.state, 'deactivated');
  const transferred = await get(successor.token, 'draft');
  assert.equal(transferred.report.ownerId, successor.id);
  assert.equal(transferred.snapshot, null);
  await ok(
    await request(successor.token, 'refresh', { commandId: randomUUID(), id: created.id, revision: 2 }),
  );
  assert.ok((await get(successor.token, 'draft')).snapshot);
  const saved = await graphql(
    successor.token,
    'mutation($input:CustomReportPublishInput!){publishCustomReport(input:$input){id revision}}',
    { input: { commandId: randomUUID(), id: created.id, revision: 2, visibility: 'private' } },
  );
  assert.equal(saved.publishCustomReport.revision, 2);
  const refreshed = await graphql(
    successor.token,
    'mutation($input:CustomReportRefreshInput!){refreshReportSnapshot(input:$input){id revision}}',
    { input: { commandId: randomUUID(), id: created.id, revision: 2 } },
  );
  assert.equal(refreshed.refreshReportSnapshot.revision, 2);
  await db.query(
    "INSERT INTO invoices(tenant_id,number,client_id,property_id,state,currency,issued_on,subtotal_minor) SELECT $1,'pagination-'||i,$2,$3,'issued','USD',current_date,1 FROM generate_series(1,5010) i",
    [tenant, seed.client, seed.property],
  );
  const paged = await ok<{ id: string }>(
    await request(successor.token, 'generate', {
      commandId: randomUUID(),
      title: 'Invoice details',
      prompt: 'List invoices.',
    }),
  );
  const page100 = await ok<D>(await request(successor.token, paged.id + '?view=draft&page=100'));
  assert.equal(page100.snapshot?.pageCount, 100);
  assert.equal(page100.snapshot?.rows.length, 50);
  assert.equal(page100.snapshot?.totalRows, 5013);
  assert.equal((await request(successor.token, paged.id + '?view=draft&page=101')).status, 400);
  const narrow = await ok<{ id: string }>(
    await request(successor.token, 'generate', {
      commandId: randomUUID(),
      title: 'Over threshold',
      prompt: 'List invoices over $150.00.',
    }),
  );
  const filtered = await ok<D>(await request(successor.token, narrow.id + '?view=draft'));
  assert.equal(filtered.snapshot?.totalRows, 1);

  const scopedAdmin = await member('admin');
  await db.query(
    "INSERT INTO member_permissions(tenant_id,member_id,capability,action,scope,effect,changed_by) VALUES($1,$2,'schedule','read','assigned','allow',$3)",
    [tenant, scopedAdmin.id, successor.id],
  );
  await db.query('INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)', [
    tenant,
    seed.today.item,
    scopedAdmin.id,
  ]);
  const assigned = await ok<{ id: string }>(
    await request(scopedAdmin.token, 'generate', {
      commandId: randomUUID(),
      title: 'Assigned visits',
      prompt: 'List visits.',
    }),
  );
  const initial = await ok<D>(await request(scopedAdmin.token, assigned.id + '?view=draft'));
  assert.equal(initial.snapshot?.totalRows, 1);
  const beforeRemoval = (await db.query('SELECT policy_epoch FROM tenants WHERE id=$1', [tenant])).rows[0]
    .policy_epoch;
  await db.query(
    'DELETE FROM schedule_assignments WHERE tenant_id=$1 AND schedule_item_id=$2 AND member_id=$3',
    [tenant, seed.today.item, scopedAdmin.id],
  );
  assert.equal(
    (await db.query('SELECT policy_epoch FROM tenants WHERE id=$1', [tenant])).rows[0].policy_epoch,
    beforeRemoval,
  );
  const revokedSnapshot = await ok<D>(await request(scopedAdmin.token, assigned.id + '?view=draft'));
  assert.equal(revokedSnapshot.snapshot, null);
  assert.equal(revokedSnapshot.needsRefresh, true);
  await ok(
    await request(scopedAdmin.token, 'refresh', { commandId: randomUUID(), id: assigned.id, revision: 1 }),
  );
  assert.equal(
    (await ok<D>(await request(scopedAdmin.token, assigned.id + '?view=draft'))).snapshot?.totalRows,
    0,
  );
  await db.query("UPDATE subscriptions SET plan='Grow' WHERE tenant_id=$1", [tenant]);
  assert.equal((await request(successor.token)).status, 403);
  assert.equal((await request(successor.token, created.id)).status, 403);
});
