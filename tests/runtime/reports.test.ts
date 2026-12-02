import test from 'node:test';
import { reportDatasets } from '../../packages/domains/src/report-datasets.ts';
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
  const dir = await gql('{reportWorkspace{key columns dateBases canExport}}');
  assert.ok(dir.data?.reportWorkspace, JSON.stringify(dir.errors));
  const items = dir.data.reportWorkspace as { key: string; columns: string[] }[];
  assert.equal(items.length, 25, JSON.stringify(items.map((x) => x.key)));
  assert.ok(dir.data.reportWorkspace.every((report: {canExport:boolean}) => report.canExport));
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
  await t.test('overview counts conversion in the tenant month while the built-in default counts creation', async () => {
    const person = randomUUID(), source = randomUUID();
    const previousZone = (await fixture.query('SELECT timezone FROM tenants WHERE id=$1', [tenant])).rows[0].timezone;
    const overview = async () => {
      const r = await gql('{staffReportOverview(period:"month")}');
      assert.ok(r.data?.staffReportOverview, JSON.stringify(r.errors));
      return r.data.staffReportOverview;
    };
    try {
      await fixture.query("UPDATE tenants SET timezone='America/Los_Angeles' WHERE id=$1", [tenant]);
      const before = await overview();
      await fixture.query("INSERT INTO lead_sources(tenant_id,id,name,slot,origin) VALUES($1,$2,'Cross-month referral',93,'custom')", [tenant, source]);
      // The conversion is in the next UTC month. In this account it is still last month's final evening.
      await fixture.query(`INSERT INTO clients(tenant_id,id,kind,display_name,lifecycle,lead_source_id,created_at,converted_at)
        VALUES($1,$2,'person','Late conversion','client',$3,
          ($4::date - interval '5 days') AT TIME ZONE 'America/Los_Angeles',
          ($5::date + time '23:30') AT TIME ZONE 'America/Los_Angeles')`, [tenant, person, source, before.first, before.last]);
      const after = await overview();
      // Creation and conversion both use the workspace's calendar, across the UTC midnight boundary.
      const boundary = randomUUID();
      await fixture.query(`INSERT INTO clients(tenant_id,id,display_name,kind,lifecycle,created_at)
        VALUES($1,$2,'Evening lead','person','lead',($3::date + time '23:30') AT TIME ZONE 'America/Los_Angeles')`,
        [tenant, boundary, before.last]);
      for (const dataset of ['clients', 'lead-sources']) {
        const selected = await view({dataset, clientId:boundary, status:'Lead', from:before.last, to:before.last, columns:['label','date']});
        assert.equal(selected.totalRows, 1);
        assert.equal(selected.rows[0].date, before.last);
      }
      await fixture.query('DELETE FROM clients WHERE tenant_id=$1 AND id=$2', [tenant, boundary]);
      assert.equal(after.clients, before.clients + 1);
      assert.deepEqual(after.sources.find((r: {label:string}) => r.label === 'Cross-month referral'), {label:'Cross-month referral',n:1});
      for (const dataset of ['clients', 'lead-sources']) {
        const filter = {dataset,clientId:person,from:before.first,to:before.last,columns:['label']};
        assert.equal((await view(filter)).totalRows, 0);
        assert.equal((await view({...filter,dateBasis:'converted'})).totalRows, 1);
      }
    } finally {
      await fixture.query('DELETE FROM clients WHERE tenant_id=$1 AND id=$2', [tenant, person]);
      await fixture.query('DELETE FROM lead_sources WHERE tenant_id=$1 AND id=$2', [tenant, source]);
      await fixture.query('UPDATE tenants SET timezone=$2 WHERE id=$1', [tenant, previousZone]);
    }
  });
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
  const leadSource=randomUUID(), request=randomUUID(), recurring=randomUUID();
  await fixture.query("INSERT INTO lead_sources(tenant_id,id,name,slot,origin) VALUES($1,$2,'Trade fair',88,'custom')",[tenant,leadSource]);
  await fixture.query('UPDATE clients SET lead_source_id=$2 WHERE tenant_id=$1 AND id=ANY($3::uuid[])',[tenant,leadSource,[a,b]]);
  await fixture.query("INSERT INTO client_attributions(tenant_id,client_id,lead_source_id,utm_source,utm_medium,utm_campaign) VALUES($1,$2,$3,'expo','scan','spring')",[tenant,b,leadSource]);
  await fixture.query("INSERT INTO requests(tenant_id,id,client_id,property_id,origin,status,summary,submission_key) VALUES($1,$2,$3,$4,'staff','converted','Furnace maintenance',$2::uuid::text)",[tenant,request,b,map2]);
  await fixture.query("INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency,starts_on,created_by,request_id) VALUES($1,$2,$3,$4,8001,'recurring','Quarterly furnace','active','USD','2026-10-01',$5,$6)",[tenant,recurring,b,map2,member,request]);
  await fixture.query("INSERT INTO visit_patterns(tenant_id,job_id,tzid,starts_on,rrule,local_time,duration_minutes) VALUES($1,$2,'Etc/UTC','2026-10-01','FREQ=MONTHLY;INTERVAL=3','11:00',45)",[tenant,recurring]);
  await fixture.query("INSERT INTO billing_schedules(tenant_id,job_id,mode,rrule,tzid,anchor_date,fixed_amount_minor) VALUES($1,$2,'periodic','FREQ=MONTHLY','Etc/UTC','2026-10-01',3000)",[tenant,recurring]);
  const contracts=await view({dataset:'recurring-jobs',clientId:b});
  assert.deepEqual(contracts.rows[0].visitSchedules,['FREQ=MONTHLY;INTERVAL=3']);
  assert.equal(contracts.rows[0].billingSchedule,'FREQ=MONTHLY');
  const inquiries=await view({dataset:'requests',clientId:b,status:'converted'});
  assert.equal(inquiries.rows[0].id,request);
  assert.ok(inquiries.rows[0].convertedAt);assert.equal(inquiries.rows[0].quotedAt,null);
  const acquisition=await view({dataset:'clients',clientId:b});
  assert.equal(acquisition.rows[0].utmCampaign,'spring');assert.equal(acquisition.rows[0].jobs,2);assert.equal(acquisition.rows[0].amountMinor,'16000');
  const origins=await view({dataset:'lead-sources'}), fair=origins.rows.find((r:{label:string})=>r.label==='Trade fair');
  assert.equal(fair.leadCount,2);assert.equal(fair.amountMinor,'11000');
  const dormant=await view({dataset:'reengagement',clientId:b});
  assert.equal(dormant.rows[0].status,'active_recurring');
  const utilization=await view({dataset:'products-services',clientId:b,status:'invoiced'});
  assert.equal(utilization.rows[0].label,'Cleaning');assert.equal(Number(utilization.rows[0].quantity),3);assert.equal(utilization.rows[0].amountMinor,'16000');
  const balances=await view({dataset:'client-balances',clientId:b,to:'2026-09-30'});
  assert.equal(balances.rows[0].receivableMinor,'16000');assert.equal(balances.rows[0].availableCreditMinor,'0');
  assert.equal(balances.rows[0].totalInvoicedMinor,'16000');
  assert.equal(balances.rows[0].paidToDateMinor,'0');
  const thread=randomUUID(), msg=randomUUID(), first=randomUUID(), other=randomUUID();
  await fixture.query("INSERT INTO communication_threads(tenant_id,id,client_id,remote_address) VALUES($1,$2,$3,'first@example.test')",[tenant,thread,b]);
  await fixture.query("INSERT INTO communication_messages(tenant_id,id,thread_id,source,channel,direction,body_ciphertext,subject,command_key,sent_at) VALUES($1,$2,$3,'transactional','email','outbound',$4,'Your appointment',$2::uuid::text,now())",[tenant,msg,thread,Buffer.from([1])]);
  await fixture.query("INSERT INTO message_recipients(tenant_id,id,message_id,address,kind) VALUES($1,$2,$4,'first@example.test','to'),($1,$3,$4,'second@example.test','cc')",[tenant,first,other,msg]);
  await fixture.query("INSERT INTO message_delivery_events(tenant_id,message_id,recipient_id,event_type,provider_event_key,occurred_at,reason_code) VALUES($1,$2,$3,'opened','recipient-open',now(),NULL),($1,$2,$4,'failed','recipient-failed',now(),'mailbox_rejected')",[tenant,msg,first,other]);
  const delivery=await view({dataset:'communications',clientId:b});
  assert.equal(delivery.rows.find((r:{status:string})=>r.status==='opened').openCount,1);
  const failed=delivery.rows.find((r:{status:string})=>r.status==='failed');
  assert.equal(failed.openCount,0);assert.equal(failed.lastOpenedAt,null);assert.equal(failed.failureReason,'mailbox_rejected');
  const billingContact=randomUUID();
  await fixture.query("INSERT INTO contacts(tenant_id,id,client_id,display_name,billing_contact,hub_access) VALUES($1,$2,$3,'Site manager',true,true)",[tenant,billingContact,b]);
  for (const [number,sent,converted,cents] of [['Q-001',true,true,9000],['Q-002',true,false,6000],['Q-003',false,true,1000]] as const) {
    const q=randomUUID();
    await fixture.query(`INSERT INTO quotes(tenant_id,id,client_id,property_id,quote_number,currency,status,issued_at,converted_at,deposit_mode,deposit_bps)
      VALUES($1,$2,$3,$4,$5,'USD',$6,$7,$8,'percent',1250)`,[tenant,q,b,map2,number,converted?'converted':'awaiting_response',sent?'2026-09-01T12:00:00Z':null,converted?'2026-10-01T12:00:00Z':null]);
    await fixture.query("INSERT INTO quote_revisions(tenant_id,quote_id,revision,render_input,grand_total_minor,currency) VALUES($1,$2,1,'{}',$3,'USD')",[tenant,q,cents]);
    if (sent) await fixture.query("INSERT INTO quote_deliveries(tenant_id,quote_id,revision,client_id,contact_id,channel,sent_at,requested_by,delivery_state) VALUES($1,$2,1,$3,$4,'email','2026-09-01 12:00Z',$5,'sent')",
      [tenant,q,b,billingContact,member]);
  }
  const sent=await view({dataset:'quote-conversion',clientId:b,from:'2026-09-01',to:'2026-09-30',dateBasis:'sent'});
  assert.deepEqual(sent.rows.map((r:{depositMinor:string})=>r.depositMinor).sort(),['1125','750']);
  assert.ok(sent.rows.every((r:{senders:string[];recipients:string[]})=>r.senders.join()==='Owner' && r.recipients.join()==='Site manager'));
  assert.equal(sent.summary[0].sentCount,2);assert.equal(sent.summary[0].sentAndConvertedCount,1);assert.equal(sent.summary[0].sentMinor,'15000');assert.equal(sent.summary[0].convertedMinor,'9000');
  const converted=await view({dataset:'quote-conversion',clientId:b,from:'2026-10-01',to:'2026-10-31',dateBasis:'converted'});
  assert.equal(converted.summary[0].unsentConvertedCount,1);assert.equal(converted.summary[0].convertedMinor,'10000');
  const checklist=randomUUID(), ver=randomUUID(), q1=randomUUID(), q2=randomUUID(), sheet=randomUUID();
  const item=(await fixture.query('SELECT s.id,v.job_id FROM schedule_items s JOIN visits v ON(v.tenant_id,v.schedule_item_id)=(s.tenant_id,s.id) WHERE s.tenant_id=$1 AND s.property_id=$2 LIMIT 1',[tenant,map2])).rows[0];
  await fixture.query("INSERT INTO checklist_templates(tenant_id,id,name,template_slot) VALUES($1,$2,'Pressure test',18)",[tenant,checklist]);
  await fixture.query('INSERT INTO checklist_versions(tenant_id,id,template_id,revision,published_at) VALUES($1,$2,$3,1,now())',[tenant,ver,checklist]);
  await fixture.query("INSERT INTO checklist_questions(tenant_id,id,version_id,section_title,position,question_type,prompt,required) VALUES($1,$2,$4,'Intake',0,'number','Pressure',true),($1,$3,$4,'Outlet',1,'number','Pressure',true)",[tenant,q1,q2,ver]);
  await fixture.query("INSERT INTO checklist_instances(tenant_id,id,version_id,schedule_item_id,job_id,saved_at) VALUES($1,$2,$3,$4,$5,now())",[tenant,sheet,ver,item.id,item.job_id]);
  await fixture.query("INSERT INTO checklist_answers(tenant_id,instance_id,question_id,value,answered_by,updated_at) VALUES($1,$2,$3,'12'::jsonb,$5,now()),($1,$2,$4,'18'::jsonb,$5,now())",[tenant,sheet,q1,q2,member]);
  const saved={dataset:'checklist-responses',checklistId:checklist,questionIds:[q1,q2],columns:['label','answers']};
  const sheets=await view({...saved,questionIds:[q2]});assert.deepEqual(sheets.rows[0].answers,{[q2]:18});
  const fieldChoices=await gql('query($t:ID){checklistReportChoices(template:$t)}',{t:checklist});
  assert.deepEqual(fieldChoices.data.checklistReportChoices.questions.map((q:{heading:string})=>q.heading),['Pressure (v1, Q1)','Pressure (v1, Q2)']);
  const sheetExport=await gql('mutation($i:ReportSelection!){exportReportOrDocument(input:$i)}',{i:saved});
  assert.ok(sheetExport.data?.exportReportOrDocument,JSON.stringify(sheetExport.errors));
  const device=randomUUID();
  await fixture.query("INSERT INTO field_devices(tenant_id,id,member_id,install_key,platform) VALUES($1,$2,$3,$4,'android')",[tenant,device,member,randomUUID()]);
  await fixture.query("INSERT INTO field_waypoints(tenant_id,member_id,device_id,schedule_item_id,operation_id,kind,observed_at,point,accuracy_m) VALUES($1,$2,$3,$4,$5,'visit_start','2026-09-10 09:00Z',ST_SetSRID(ST_Point(-73.56,45.52),4326),8)",[tenant,member,device,item.id,randomUUID()]);
  const category=randomUUID();
  await fixture.query("INSERT INTO time_categories(tenant_id,id,code,label,is_payable,custom_slot) VALUES($1,$2,'inspection','Inspect pump',true,5)",[tenant,category]);
  await fixture.query("INSERT INTO time_entries(tenant_id,member_id,job_id,schedule_item_id,category_id,label_snapshot,is_payable,source,started_at,ended_at,frozen_hourly_minor,currency) VALUES($1,$2,$3,$4,$5,'Inspect pump',true,'manual','2026-09-11 09:00Z','2026-09-11 09:30Z',2000,'USD')",[tenant,member,item.job_id,item.id,category]);
  const times=await view({dataset:'timesheets',clientId:b});assert.equal(times.rows[0].seconds,1800);assert.equal(times.rows[0].activity,'Inspect pump');
  await t.test('same-name workers retain separate job and general hours and visit revenue shares', async () => {
    await fixture.query("UPDATE members SET display_name='Owner' WHERE tenant_id=$1 AND id=$2",[tenant,secondMember]);
    await fixture.query(`INSERT INTO time_entries(tenant_id,member_id,category_id,label_snapshot,is_payable,source,started_at,ended_at,frozen_hourly_minor,currency)
      VALUES($1,$2,$3,'Office',true,'manual','2026-09-10 15:00Z','2026-09-10 15:30Z',2000,'USD')`,[tenant,member,category]);
    const product=await view({dataset:'team-productivity',from:'2026-09-10',to:'2026-09-10'});
    assert.equal(product.rows.length,2);
    const first=product.rows.find((r:{id:string})=>r.id===member);
    const second=product.rows.find((r:{id:string})=>r.id===secondMember);
    assert.equal(first.label,second.label);
    assert.equal(Number(first.jobSeconds),1800);
    assert.equal(Number(first.generalSeconds),1800);
    assert.equal(first.amountMinor,'4000');
    assert.equal(first.revenuePerJobHourMinor,'8000');
    assert.equal(first.revenuePerTotalHourMinor,'4000');
    assert.equal(second.amountMinor,'1000');
    assert.equal(second.revenuePerTotalHourMinor,null);
    await fixture.query("UPDATE members SET display_name='Cory' WHERE tenant_id=$1 AND id=$2",[tenant,secondMember]);
  });
  await t.test('productivity retains recorded hours after reassignment and counts assessments as non-job time', async () => {
    const selection={dataset:'team-productivity',from:'2026-09-10',to:'2026-09-10',clientId:b};
    const entry=await fixture.query('DELETE FROM schedule_assignments WHERE tenant_id=$1 AND schedule_item_id=$2 AND member_id=$3',[tenant,item.id,member]);
    assert.equal(entry.rowCount,1);
    try {
      const after=await view(selection);
      const worker=after.rows.find((r:{id:string})=>r.id===member);
      assert.ok(worker,'Stopped visit time must remain attributed to its worker after reassignment.');
      assert.equal(Number(worker.jobSeconds),1800);
      assert.equal(worker.amountMinor,'3000');
      assert.equal(after.summary[0].amountMinor,'3000');
    } finally {
      await fixture.query('INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)',[tenant,item.id,member]);
    }
    const assessmentItem=randomUUID();
    await fixture.query(`INSERT INTO schedule_items(tenant_id,id,kind,title,local_day,duration_minutes,tzid,state,starts_at,ends_at)
      VALUES($1,$2,'assessment','Inspect new site','2026-09-12',45,'UTC','completed','2026-09-12 09:00Z','2026-09-12 09:45Z')`,[tenant,assessmentItem]);
    await fixture.query("INSERT INTO assessments(tenant_id,request_id,assigned_to,status,schedule_item_id) VALUES($1,$2,$3,'complete',$4)",[tenant,request,member,assessmentItem]);
    await fixture.query(`INSERT INTO time_entries(tenant_id,member_id,schedule_item_id,category_id,label_snapshot,is_payable,source,started_at,ended_at,frozen_hourly_minor,currency)
      VALUES($1,$2,$3,$4,'Assessment',true,'timer','2026-09-12 09:00Z','2026-09-12 09:45Z',2000,'USD')`,[tenant,member,assessmentItem,category]);
    const assessed=await view({dataset:'team-productivity',from:'2026-09-12',to:'2026-09-12'});
    assert.equal(assessed.rows.length,1);
    const worker=assessed.rows[0];
    assert.equal(worker.id,member);assert.equal(Number(worker.generalSeconds),2700);
    assert.equal(Number(worker.jobSeconds),0);assert.equal(worker.visits,0);assert.equal(worker.amountMinor,'0');
  });
  const fixes=await view({dataset:'waypoints',clientId:b,status:'visit_start'});assert.equal(fixes.rows[0].longitude,-73.56);assert.equal(Number(fixes.rows[0].accuracyMeters),8);
  const sheetCsv=await fetch(origin+'/v1/reports/exports/'+sheetExport.data.exportReportOrDocument.id,{headers:{authorization:'Bearer '+token}});
  assert.match(await sheetCsv.text(),/Pressure \(v1, Q1\)","Pressure \(v1, Q2\)"\r?\n"Install pump","12","18"/);
  assert.equal(await drainReportExport(worker,tenant),true);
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
  const taxable=await gql('mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}',{i:{commandId:randomUUID(),currency:'USD',clientId:b,propertyId:map2,jobId:item.job_id,issuedOn:'2026-12-31',dueOn:'2027-01-15',discountMinor:'1000',lines:[{description:'Repair',quantity:'1',unitPriceMinor:'10000',taxable:true,taxRateBps:1000}]}});
  const taxInvoice=taxable.data?.issueFinancialInvoice;assert.ok(taxInvoice?.id,JSON.stringify(taxable.errors));
  const period=await gql('query($f:ReportFilters!){businessInsights(input:$f)}',{f:{from:'2026-12-01',to:'2026-12-31'}});
  assert.equal(period.data.businessInsights.financial[0].revenueMinor,'9000');assert.equal(period.data.businessInsights.financial[0].taxMinor,'900');
  const cash=await gql('mutation($i:FinancialRecordPayment!){recordFinancialPayment(input:$i)}',{i:{commandId:randomUUID(),invoiceId:taxInvoice.id,amountMinor:'9900',tipMinor:'500',method:'cash',receivedOn:'2027-01-05'}});
  assert.ok(cash.data?.recordFinancialPayment,JSON.stringify(cash.errors));
  await fixture.query(`INSERT INTO invoice_deliveries(tenant_id,invoice_id,contact_id,channel,recipient_ref,document_revision,kind,due_at,state,attempt_key)
    VALUES($1,$2,$3,'email','site@example.test',1,'delivery',now(),'sent','site-copy')`,[tenant,taxInvoice.id,billingContact]);
  const invoiceReport=await view({dataset:'invoices',dateBasis:'paid',clientId:b,from:'2027-01-05',to:'2027-01-05',
    columns:['contacts','recipientAddresses','visitAssignees','daysToPaid','depositMinor','tipMinor','hubViewed']});
  assert.deepEqual(invoiceReport.rows,[{contacts:['Site manager'],recipientAddresses:['site@example.test'],visitAssignees:['Cory','Owner'],daysToPaid:5,depositMinor:'0',tipMinor:'500',hubViewed:false}]);
  const booked=await view({dataset:'accrual-taxation',from:'2026-12-01',to:'2026-12-31'});assert.equal(booked.summary[0].amountMinor,'900');assert.equal(booked.rows[0].taxableMinor,'9000');
  assert.equal((await view({dataset:'cash-taxation',from:'2026-12-01',to:'2026-12-31'})).totalRows,0);
  assert.equal((await view({dataset:'cash-taxation',from:'2027-01-01',to:'2027-01-31'})).summary[0].amountMinor,'900');
  const jan=await gql('query($f:ReportFilters!){businessInsights(input:$f)}',{f:{from:'2027-01-01',to:'2027-01-31'}});
  assert.equal(jan.data.businessInsights.cash[0].principalMinor,'9900');assert.equal(jan.data.businessInsights.cash[0].tipMinor,'500');assert.equal(jan.data.businessInsights.financial.length,0);
  await t.test('historical receivables preserve journal dates, independent allocations and write-off reversals', async () => {
    const mutation = async (name: string, type: string, input: Record<string, unknown>) => {
      const response = await gql(`mutation($i:${type}!){${name}(input:$i)}`, { i: { commandId: randomUUID(), ...input } });
      assert.ok(response.data?.[name], JSON.stringify(response.errors));
      return response.data[name];
    };
    const invoice = await mutation('issueFinancialInvoice', 'FinancialIssue', {
      clientId: a, currency: 'USD', issuedOn: '2027-02-01', dueOn: '2027-02-02', allowPartial: true,
      lines: [{description:'Service', quantity:'1', unitPriceMinor:'10000', taxable:false}]
    });
    const deposit = await mutation('recordFinancialDeposit', 'FinancialDeposit', {
      clientId:a, amountMinor:'1000', currency:'USD', receivedOn:'2027-02-02', method:'cash'
    });
    const unapplied = await view({dataset:'cash-taxation',clientId:a,from:'2027-02-02',to:'2027-02-02',status:'unallocated'});
    assert.equal(unapplied.rows[0].unallocatedMinor,'1000');
    assert.equal(unapplied.rows[0].amountMinor,'0');
    await mutation('applyFinancialCredit', 'FinancialCredit', {
      invoiceId:invoice.id, creditId:deposit.creditId, amountMinor:'1000', appliedOn:'2027-02-03'
    });
    for (const amount of ['1500','500']) {
      await mutation('recordFinancialPayment', 'FinancialRecordPayment', {
        invoiceId:invoice.id, amountMinor:amount, tipMinor:'100', receivedOn:'2027-02-04', method:'cash'
      });
    }
    const applied=await view({dataset:'cash-taxation',clientId:a,from:'2027-02-03',to:'2027-02-03',status:'unallocated'});
    assert.equal(applied.rows[0].unallocatedMinor,'-1000');
    const financials=await view({dataset:'client-balances',clientId:a,to:'2027-02-04'});
    assert.equal(financials.rows[0].totalInvoicedMinor,'12000');
    assert.equal(financials.rows[0].paidToDateMinor,'3000');
    const detail=await view({dataset:'invoices',clientId:a,from:'2027-02-01',to:'2027-02-01'});
    assert.equal(detail.rows[0].depositMinor,'1000');
    assert.equal(detail.rows[0].tipMinor,'200');
    assert.equal(detail.rows[0].daysToPaid,null);
    for (const [action,date] of [['write_off','2027-02-05'],['reopen','2027-02-07']]) {
      const revision = (await fixture.query('SELECT revision FROM invoices WHERE tenant_id=$1 AND id=$2',[tenant,invoice.id])).rows[0].revision;
      await mutation('changeInvoiceStatus','InvoiceStatusInput',{
        invoiceId:invoice.id, expectedRevision:revision, action, effectiveOn:date, reason:'Balance review'
      });
    }
    const aging = reportDatasets.find(d => d.key === 'aged-receivables')!;
    const db = await appPool.connect();
    try {
      await db.query('BEGIN READ ONLY');
      await db.query("SELECT set_config('fsm.tenant_id',$1,true)",[tenant]);
      for (const [day,amount] of [[1,'10000'],[2,'10000'],[3,'9000'],[4,'7000'],[5,null],[6,null],[7,'7000']] as const) {
        for (const sql of [aging.sql,aging.clientSql!]) {
          const rows = await db.query(`SELECT amount_minor::text FROM (${sql}) q WHERE id=$2::uuid`,[tenant,invoice.id,'2027-02-0'+day]);
          assert.deepEqual(rows.rows,amount === null ? [] : [{amount_minor:amount}], 'effective day '+day);
        }
      }
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
  });
  const emailCsv=async (selection:object) => {
    const request=await gql('mutation($i:ReportSelection!){exportReportOrDocument(input:$i)}',{i:selection});
    const file=request.data?.exportReportOrDocument;
    assert.ok(file?.id,JSON.stringify(request.errors));
    assert.equal(file.destination,email);
    assert.equal(await drainReportExport(worker,tenant),true);
    const delivery=await fixture.query('SELECT status FROM report_exports WHERE tenant_id=$1 AND id=$2',[tenant,file.id]);
    assert.equal(delivery.rows[0].status,'delivered');
    const response=await fetch(origin+'/v1/reports/exports/'+file.id,{headers:{authorization:'Bearer '+token}});
    assert.equal(response.status,200);
    return response.text();
  };
  await t.test('each newly exportable dataset produces a delivered attachment with the selected columns',async () => {
    for(const dataset of ['waypoints','cash-taxation','accrual-taxation','team-productivity','job-followups']) {
      const csv=await emailCsv({dataset,columns:['label','status']});
      assert.equal(csv.trimStart().split('\r\n')[0],'"label","status"',dataset);
    }
  });
  await t.test('report-visible custom fields appear on the matching record and export with their heading',async () => {
    const def=randomUUID(),field='cf'+def.replaceAll('-','');
    await fixture.query("INSERT INTO custom_field_definitions(tenant_id,id,entity_kind,name,field_type,report_visible) VALUES($1,$2,'client','Gate code','text',true)",[tenant,def]);
    await fixture.query("INSERT INTO custom_field_values(tenant_id,definition_id,entity_kind,entity_id,field_type,text_value) VALUES($1,$2,'client',$3,'text','North 14')",[tenant,def,b]);
    const catalog=await gql('{reportWorkspace{key columns customFields{key heading}}}');
    for(const dataset of ['clients','requests']) {
      const entry=catalog.data.reportWorkspace.find((x:{key:string})=>x.key===dataset);
      assert.deepEqual(entry.customFields.find((x:{key:string})=>x.key===field),{key:field,heading:'Gate code (client)'});
      const result=await view({dataset,clientId:b,columns:[field]});
      assert.deepEqual(result.rows,[{[field]:'North 14'}]);
    }
    const propertyDefinition=randomUUID(),propertyColumn='cf'+propertyDefinition.replaceAll('-',''),otherProperty=randomUUID();
    await fixture.query("INSERT INTO custom_field_definitions(tenant_id,id,entity_kind,name,field_type,report_visible) VALUES($1,$2,'property','Pump type','text',true)",[tenant,propertyDefinition]);
    await fixture.query("INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'Annex','Montreal','CA')",[tenant,otherProperty,b]);
    await fixture.query(`INSERT INTO custom_field_values(tenant_id,definition_id,entity_kind,entity_id,field_type,text_value)
      VALUES($1,$2,'property',$3,'text','Type A'),($1,$2,'property',$4,'text','Type B')`,[tenant,propertyDefinition,map2,otherProperty]);
    assert.deepEqual((await view({dataset:'requests',clientId:b,columns:[propertyColumn]})).rows,[{[propertyColumn]:'12 Maple Rd: Type A'}]);
    const properties=(await view({dataset:'clients',clientId:b,columns:[propertyColumn]})).rows[0][propertyColumn].split('; ').sort();
    assert.deepEqual(properties,['12 Maple Rd: Type A','Annex: Type B']);
    assert.match(await emailCsv({dataset:'clients',clientId:b,columns:[field]}),/"Gate code \(client\)"\r\n"North 14"/);
    await fixture.query('UPDATE custom_field_definitions SET report_visible=false WHERE tenant_id=$1 AND id=$2',[tenant,def]);
    const removed=await gql('query($i:ReportSelection!){runBuiltInReport(input:$i)}',{i:{dataset:'clients',columns:[field]}});
    assert.ok(removed.errors?.length);
  });
  const req = await gql('mutation($i:ReportSelection!){exportReportOrDocument(input:$i)}', { i: filter });
  assert.ok(req.data?.exportReportOrDocument, JSON.stringify(req.errors));
  const exported = req.data.exportReportOrDocument;
  assert.equal(exported.rows, 2);
  assert.equal(exported.destination, email);
  {
    const previousMode = process.env.FSM_QUOTE_MESSAGES_MODE;
    const previousAccounts = process.env.FSM_QUOTE_MESSAGING_ACCOUNTS;
    try {
      process.env.FSM_QUOTE_MESSAGES_MODE = 'production';
      process.env.FSM_QUOTE_MESSAGING_ACCOUNTS = '{}';
      assert.ok(await drainReportExport(worker, tenant));
      const pending = await fixture.query(
        'SELECT e.status,e.error_message,f.attempts,f.retry_at>now() deferred FROM report_exports e JOIN report_export_files f USING(tenant_id,id) WHERE e.tenant_id=$1 AND e.id=$2',
        [tenant, exported.id]
      );
      assert.deepEqual(pending.rows[0], {
        status: 'queued', error_message: 'sender_unavailable', attempts: 1, deferred: true,
      });
      assert.equal(await drainReportExport(worker, tenant), false);
    } finally {
      if (previousMode === undefined) delete process.env.FSM_QUOTE_MESSAGES_MODE;
      else process.env.FSM_QUOTE_MESSAGES_MODE = previousMode;
      if (previousAccounts === undefined) delete process.env.FSM_QUOTE_MESSAGING_ACCOUNTS;
      else process.env.FSM_QUOTE_MESSAGING_ACCOUNTS = previousAccounts;
    }
    await fixture.query('UPDATE report_export_files SET retry_at=now() WHERE tenant_id=$1 AND id=$2', [
      tenant, exported.id,
    ]);
  }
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
  const partCategory = await gql('mutation($i:WorkExpenseCategory!){saveExpenseCategory(input:$i)}', {
    i: {commandId:randomUUID(), code:'parts', name:'Replacement parts'}
  });
  assert.ok(partCategory.data?.saveExpenseCategory.id, JSON.stringify(partCategory.errors));
  for (const [date, title] of [['2026-10-24','Valve'],['2026-09-24','Prior month valve']]) {
    const cost = await gql('mutation($i:WorkExpenseInput!){recordJobExpense(input:$i)}', {i:{
      commandId:randomUUID(), jobId:item.job_id, workerId:member, categoryId:partCategory.data.saveExpenseCategory.id,
      expenseOn:date, amountMinor:'850', title, reimbursable:false
    }});
    assert.ok(cost.data?.recordJobExpense, JSON.stringify(cost.errors));
  }
  const expenseFilters = { from:'2026-10-01',to:'2026-10-31',clientId:b,jobId:item.job_id,workerId:member,
    accountingCode:'WF-E-parts', columns:['label','clientName','jobName','workerName','accountingCode','amountMinor'] };
  const costs = await gql('query($f:ReportFilters!){expenseDetailReport(input:$f) expenseFilterChoices}',{f:expenseFilters});
  assert.deepEqual(costs.data?.expenseDetailReport.rows,[{label:'Valve',clientName:'Bill',jobName:'Install pump',
    workerName:'Owner',accountingCode:'WF-E-parts',amountMinor:'850'}], JSON.stringify(costs.errors));
  assert.ok(costs.data.expenseFilterChoices.some((x:{value:string})=>x.value==='WF-E-parts'));
  assert.equal((await view({dataset:'expenses',...expenseFilters,workerId:randomUUID()})).totalRows,0);
  const fileRequest=await gql('mutation($i:ReportSelection!){exportReportOrDocument(input:$i)}',{
    i:{dataset:'expenses',...expenseFilters}
  });
  assert.equal(fileRequest.data?.exportReportOrDocument.rows,1, JSON.stringify(fileRequest.errors));
  assert.ok(await drainReportExport(worker,tenant));
  const expenseCsv=await fetch(origin+'/v1/reports/exports/'+fileRequest.data.exportReportOrDocument.id,
    {headers:{authorization:'Bearer '+token}});
  assert.equal(expenseCsv.status,200);
  assert.match(await expenseCsv.text(),/"Valve","Bill","Install pump","Owner","WF-E-parts","850"\r?\n?$/);
  await fixture.query("UPDATE subscriptions SET plan='Core',included_seats=1,extra_seats=1,extra_seat_unit_amount=2900 WHERE tenant_id=$1",[tenant]);
  const expenseQuery='query($f:ReportFilters!){expenseDetailReport(input:$f)}';
  const baseCore=await gql(expenseQuery,{f:expenseFilters});
  assert.ok(baseCore.errors?.length,'Core without a bookkeeping subscription cannot expose expense reports');
  await fixture.query("INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount,quote_ref) VALUES($1,'bookkeeping',tstzrange(now(),NULL,'[)'),9900,'books-expense-report')",[tenant]);
  const withBooks=await gql(expenseQuery,{f:expenseFilters});
  assert.equal(withBooks.data?.expenseDetailReport.totalRows,1,JSON.stringify(withBooks.errors));
  await fixture.query("UPDATE subscriptions SET plan='Plus',included_seats=5,extra_seats=0 WHERE tenant_id=$1",[tenant]);
  // Assignment changes do not change a staff account's grants. Revalidate each original
  // row before delivering or reopening a stored field report, including a CSV without IDs.
  await fixture.query("INSERT INTO member_permissions(tenant_id,member_id,capability,action,effect,scope,changed_by) VALUES($1,$2,'schedule','read','allow','assigned',$2)", [tenant,member]);
  const scoped = await gql('mutation($i:ReportSelection!){exportReportOrDocument(input:$i)}', {i:{dataset:'visits', clientId:b, columns:['label']}});
  const scopedFile = scoped.data?.exportReportOrDocument;
  assert.ok(scopedFile, JSON.stringify(scoped.errors)); assert.equal(scopedFile.rows,1);
  const restrictedUrl = origin+'/v1/reports/exports/'+scopedFile.id;
  const signedHeaders = {headers:{authorization:'Bearer '+token}};
  assert.equal((await fetch(restrictedUrl,signedHeaders)).status,200);
  const removed=await fixture.query(`DELETE FROM schedule_assignments a USING schedule_items s,properties pr
    WHERE (a.tenant_id,a.schedule_item_id)=(s.tenant_id,s.id) AND (s.tenant_id,s.property_id)=(pr.tenant_id,pr.id)
    AND a.tenant_id=$1 AND a.member_id=$2 AND pr.client_id=$3`,[tenant,member,b]);
  assert.equal(removed.rowCount,1);
  assert.equal((await fetch(restrictedUrl,signedHeaders)).status,404);
  assert.equal(await drainReportExport(worker,tenant),true);
  assert.equal((await fixture.query('SELECT status FROM report_exports WHERE tenant_id=$1 AND id=$2',[tenant,scopedFile.id])).rows[0].status,'expired');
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
