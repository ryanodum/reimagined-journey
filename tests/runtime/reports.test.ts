import test from 'node:test';
import { drainReportExport } from '../../packages/domains/src/report-exports.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
test('Reporting catalog executes all 25 relations; the invoice KPI uses the filtered cohort before pagination and preserves explicit benchmark boundaries', async (t) => {
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const worker = new Pool({
    connectionString: process.env.FSM_TEST_DATABASE_URL,
    options: '-c role=fsm_worker_runtime'
  });
  t.after(() => worker.end());
  const app = await buildServer({ appPool, identityPool }),
    origin = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await app.close();
    await Promise.all([fixture.end(), appPool.end(), identityPool.end()]);
  });
  const tenant = randomUUID(),
    identity = randomUUID(),
    member = randomUUID(),
    email = identity + '@example.test',
    password = 'Report venue password',
    a = randomUUID(),
    b = randomUUID();
  await fixture.query(
    "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Reporting','US','USD')",
    [tenant]
  );
  await fixture.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),10000)",
    [tenant]
  );
  await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
    identity,
    email,
    await hashPassword(password)
  ]);
  await fixture.query(
    "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Owner','owner','active')",
    [tenant, member, identity]
  );
  await fixture.query(
    "INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,'Anna','person'),($1,$3,'Bill','person')",
    [tenant, a, b]
  );
  const resp = await fetch(origin + '/v1/session/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: tenant, email, password })
    }),
    token = (await resp.json()).accessToken;
  const gql = async (query: string, variables: Record<string, unknown> = {}) => {
    const r = await fetch(origin + '/api/graphql/2026-11-01', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ query, variables })
    });
    return r.json();
  };
  const dir = await gql('{reportWorkspace{key columns dateBases}}');
  assert.ok(dir.data?.reportWorkspace, JSON.stringify(dir.errors));
  const items = dir.data.reportWorkspace as { key: string; columns: string[] }[];
  assert.equal(items.length, 25, JSON.stringify(items.map((x) => x.key)));
  const view = async (input: object) => {
    const r = await gql('query($i:ReportSelection!){runBuiltInReport(input:$i)}', { i: input });
    assert.ok(r.data?.runBuiltInReport, JSON.stringify({ input, errors: r.errors }));
    return r.data.runBuiltInReport;
  };
  for (const row of items) await view({ dataset: row.key });
  const map1 = randomUUID(),
    map2 = randomUUID();
  await fixture.query(
    "INSERT INTO properties(tenant_id,id,client_id,address_line,city,postal_code,country_code,location) VALUES($1,$2,$3,'2 Maple Rd','Montreal','H2X 1A3','CA',ST_SetSRID(ST_Point(-73.57,45.51),4326)),($1,$4,$5,'12 Maple Rd','Montreal','H2X 2B4','CA',ST_SetSRID(ST_Point(-73.56,45.52),4326))",
    [tenant, map1, a, map2, b]
  );
  const create = async (clientId: string, price: string, issuedOn: string) => {
    const r = await gql('mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}', {
      i: {
        commandId: randomUUID(),
        clientId,
        propertyId: clientId === a ? map1 : map2,
        currency: 'USD',
        issuedOn,
        dueOn: issuedOn,
        allowPartial: true,
        lines: [{ description: 'Cleaning', quantity: '1', unitPriceMinor: price, taxable: false }]
      }
    });
    assert.ok(r.data?.issueFinancialInvoice, JSON.stringify(r.errors));
  };
  await create(a, '2000', '2026-09-12');
  await create(b, '3000', '2026-09-12');
  await create(b, '4000', '2026-09-13');
  await create(b, '9000', '2026-08-20');
  const secondIdentity=randomUUID(),secondMember=randomUUID();
  await fixture.query('INSERT INTO identities(id,email) VALUES($1,$2)',[secondIdentity,secondIdentity+'@example.test']);
  await fixture.query("INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Cory','field_crew','active')",[tenant,secondMember,secondIdentity]);
  for(const [i,c,prop,price] of [[1,a,map1,2000],[2,b,map2,3000]] as const){
   const job=randomUUID(), item=randomUUID(), visit=randomUUID();
   await fixture.query("INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency,starts_on,created_by) VALUES($1,$2,$3,$4,$5,'one_off','Install pump','active','USD','2026-09-10',$6)",[tenant,job,c,prop,i,member]);
   await fixture.query("INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor) VALUES($1,$2,0,'Pump',1,$3,100)",[tenant,job,price]);
   await fixture.query("INSERT INTO schedule_items(tenant_id,id,kind,title,property_id,local_day,starts_at,ends_at,duration_minutes,tzid,state) VALUES($1,$2,'visit','Install pump',$3,'2026-09-10','2026-09-10 09:00Z','2026-09-10 10:00Z',60,'Etc/UTC','completed')",[tenant,item,prop]);
   await fixture.query("INSERT INTO visits(tenant_id,id,job_id,schedule_item_id,one_off_slot,completed_at,completed_by) VALUES($1,$2,$3,$4,1,'2026-09-10 10:00Z',$5)",[tenant,visit,job,item,member]);
   await fixture.query('INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3),($1,$2,$4)',[tenant,item,member,secondMember]);
   await fixture.query("INSERT INTO job_visit_earnings(tenant_id,visit_id,job_id,completed_at,currency,revenue_minor,line_cost_minor) VALUES($1,$2,$3,'2026-09-10 10:00Z','USD',$4,100)",[tenant,visit,job,price]);
  }
  for(const dataset of ['one-off-jobs','visits']){
   const selected=await view({dataset,clientId:b,includeAccountBenchmark:true});
   assert.equal(selected.totalRows,1);assert.equal(selected.summary[0].amountMinor,'3000');assert.equal(selected.benchmark[0].amountMinor,'5000');
   if(dataset==='visits')assert.equal(selected.rows[0].assignees.length,2);else assert.equal(selected.rows[0].profitMinor,'2900');
  }
  const productivity=await view({dataset:'team-productivity',clientId:b});assert.deepEqual(productivity.rows.map((r:{amountMinor:string})=>r.amountMinor).sort(),['1500','1500']);
  const filter = {
    dataset: 'invoices',
    clientId: b,
    from: '2026-09-01',
    to: '2026-09-30',
    columns: ['id', 'clientName', 'amountMinor'],
    limit: 1
  };
  const detail = await view(filter);
  assert.equal(detail.rows.length, 1);
  assert.equal(detail.rows[0].clientName, 'Bill');
  assert.equal(detail.totalRows, 2);
  assert.deepEqual(detail.summary, [{ currency: 'USD', count: 2, amountMinor: '7000' }]);
  assert.equal(detail.benchmark, null);
  const withBenchmark = await view({ ...filter, includeAccountBenchmark: true, offset: 1 });
  assert.deepEqual(withBenchmark.summary, detail.summary);
  assert.deepEqual(withBenchmark.benchmark, [{ currency: 'USD', count: 3, amountMinor: '9000' }]);
  assert.notEqual(detail.rows[0].id, withBenchmark.rows[0].id);
  const aging = await view({ dataset: 'aged-receivables', to: '2026-09-30', clientId: b });
  assert.equal(aging.summary[0].amountMinor, '16000');
  const geo = await gql('query($f:ReportFilters!){revenueHeatmap(input:$f) businessInsights(input:$f)}', {
    f: { from: '2026-09-01', to: '2026-09-30' }
  });
  assert.ok(geo.data?.revenueHeatmap, JSON.stringify(geo.errors));
  assert.equal(geo.data.revenueHeatmap.length, 1);
  assert.equal(geo.data.revenueHeatmap[0].postal, 'H2X');
  assert.equal(geo.data.revenueHeatmap[0].revenueMinor, '9000');
  assert.equal(geo.data.businessInsights.financial[0].issuedInvoices, 3);
  for (const target of ['55000', '60000']) {
    const g = await gql('mutation($m:String!){setAnnualRevenueGoal(year:2026,targetMinor:$m)}', {
      m: target
    });
    assert.equal(g.data?.setAnnualRevenueGoal.targetMinor, target, JSON.stringify(g.errors));
  }
  const year = await gql('{annualRevenueGoal(year:2026)}');
  assert.equal(year.data?.annualRevenueGoal.achievedMinor, '18000');
  const taxable=await gql('mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}',{i:{commandId:randomUUID(),currency:'USD',clientId:b,propertyId:map2,issuedOn:'2026-12-31',dueOn:'2027-01-15',discountMinor:'1000',lines:[{description:'Repair',quantity:'1',unitPriceMinor:'10000',taxable:true,taxRateBps:1000}]}});
  const taxInvoice=taxable.data?.issueFinancialInvoice;assert.ok(taxInvoice?.id,JSON.stringify(taxable.errors));
  const period=await gql('query($f:ReportFilters!){businessInsights(input:$f)}',{f:{from:'2026-12-01',to:'2026-12-31'}});
  assert.equal(period.data.businessInsights.financial[0].revenueMinor,'9000');assert.equal(period.data.businessInsights.financial[0].taxMinor,'900');
  const cash=await gql('mutation($i:FinancialRecordPayment!){recordFinancialPayment(input:$i)}',{i:{commandId:randomUUID(),invoiceId:taxInvoice.id,amountMinor:'9900',tipMinor:'500',method:'cash',receivedOn:'2027-01-05'}});
  assert.ok(cash.data?.recordFinancialPayment,JSON.stringify(cash.errors));
  const booked=await view({dataset:'accrual-taxation',from:'2026-12-01',to:'2026-12-31'});assert.equal(booked.summary[0].amountMinor,'900');assert.equal(booked.rows[0].taxableMinor,'9000');
  assert.equal((await view({dataset:'cash-taxation',from:'2026-12-01',to:'2026-12-31'})).totalRows,0);
  assert.equal((await view({dataset:'cash-taxation',from:'2027-01-01',to:'2027-01-31'})).summary[0].amountMinor,'900');
  const jan=await gql('query($f:ReportFilters!){businessInsights(input:$f)}',{f:{from:'2027-01-01',to:'2027-01-31'}});
  assert.equal(jan.data.businessInsights.cash[0].principalMinor,'9900');assert.equal(jan.data.businessInsights.cash[0].tipMinor,'500');assert.equal(jan.data.businessInsights.financial.length,0);
  const req = await gql('mutation($i:ReportSelection!){exportReportOrDocument(input:$i)}', { i: filter });
  assert.ok(req.data?.exportReportOrDocument, JSON.stringify(req.errors));
  const exported = req.data.exportReportOrDocument;
  assert.equal(exported.rows, 2);
  assert.equal(exported.destination, email);
  assert.ok(await drainReportExport(worker, tenant));
  assert.equal(
    (
      await fixture.query('SELECT status FROM report_exports WHERE tenant_id=$1 AND id=$2', [
        tenant,
        exported.id
      ])
    ).rows[0].status,
    'delivered'
  );
  const url = origin + '/v1/reports/exports/' + exported.id;
  const file = await fetch(url, { headers: { authorization: 'Bearer ' + token } });
  assert.equal(file.status, 200);
  const csv = await file.text();
  assert.equal(csv.trim().split('\r\n').length, 3);
  assert.ok(csv.includes('"clientName"'));
  assert.ok(!csv.includes('Anna'));
  await fixture.query(
    "INSERT INTO member_permissions(tenant_id,member_id,capability,action,effect,scope,changed_by) VALUES($1,$2,'pricing','read','deny',NULL,$2)",
    [tenant, member]
  );
  const afterRevoke = await fetch(url, { headers: { authorization: 'Bearer ' + token } });
  assert.equal(afterRevoke.status, 404);
  const masked = await gql('{reportWorkspace{key columns}}');
  assert.ok(!masked.data.reportWorkspace.some((x: { key: string }) => x.key === 'invoices'));
  assert.ok(
    !masked.data.reportWorkspace
      .find((x: { key: string }) => x.key === 'one-off-jobs')
      .columns.includes('amountMinor')
  );
  const denied = await gql('query($i:ReportSelection!){runBuiltInReport(input:$i)}', { i: filter });
  assert.equal(denied.errors[0].extensions.code, 'FORBIDDEN');
});
