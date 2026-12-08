import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import Fastify from '../../services/api/node_modules/fastify/fastify.js';
import { registerHealth } from '../../services/api/src/health.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { bookRail } from '../../packages/connectors/src/accounting.ts';
import { reserveInvoiceCharge } from '../../packages/domains/src/financial-payments.ts';
import { readInvoiceMoney } from '../../packages/domains/src/financial-invoices.ts';
import { seedDemo, demoPassword, customerEmails } from '../../tools/demo-seed.ts';
import { migrate } from '../../tools/migrate.ts';

test('freshly migrated Northstar showcase exercises commercial and operational workflows', async suite => {
  const settings = {FSM_BOOTSTRAP_DATABASE_URL:process.env.FSM_TEST_DATABASE_URL!,FSM_DATABASE_URL:process.env.FSM_DATABASE_URL!,
    FSM_IDENTITY_DATABASE_URL:process.env.FSM_IDENTITY_DATABASE_URL!,FSM_WORKER_DATABASE_URL:process.env.FSM_WORKER_DATABASE_URL ?? process.env.FSM_TEST_DATABASE_URL!,
    FSM_QUOTE_MESSAGES_MODE:'simulator',FSM_HUB_MAIL_MODE:'simulator',FSM_HUB_ORIGIN:'http://127.0.0.1:3102',FSM_DEMO_PASSWORD:demoPassword};
  const previous = Object.fromEntries(Object.keys(settings).map(k=>[k,process.env[k]]));
  Object.assign(process.env,settings);
  suite.after(() => { for (const [k,v] of Object.entries(previous)) if (v===undefined) delete process.env[k]; else process.env[k]=v; });
  assert.deepEqual(await migrate(settings.FSM_BOOTSTRAP_DATABASE_URL),[]);
  const demo = await seedDemo();
  const {tenantId:t,day} = demo;
  const fixture = new Pool({connectionString:settings.FSM_BOOTSTRAP_DATABASE_URL});
  const appPool = new Pool({connectionString:settings.FSM_DATABASE_URL}), identityPool = new Pool({connectionString:settings.FSM_IDENTITY_DATABASE_URL});
  const app = await buildServer({appPool,identityPool});
  const db = await fixture.connect();
  suite.after(async () => {db.release(); await app.close(); await Promise.all([fixture.end(),appPool.end(),identityPool.end()]);});
  const rows = async (sql:string,...params:unknown[]) => (await db.query(sql,[t,...params])).rows;
  const login = async (email:string, tenantId=t) => {
    const r = await app.inject({method:'POST',url:'/v1/session/login',payload:{tenantId,email,password:demoPassword}});
    assert.equal(r.statusCode,200,r.body); return r.json().accessToken;
  };
  const owner = await login('owner@northstar.example.test');
  async function graph(query:string, variables:Record<string,unknown>,token=owner) {
    const r = await app.inject({method:'POST',url:'/api/graphql/2026-11-01',headers:{authorization:'Bearer '+token},payload:{query,variables}});
    assert.equal(r.statusCode,200); assert.ok(!r.json().errors,r.body); return r.json().data;
  }
  async function call(name:string,type:string,input:Record<string,unknown>,fields='') {
    const q='mutation($i:'+type+'!){'+name+'(input:$i)'+(fields?' {'+fields+'}':'')+'}';
    return (await graph(q,{i:input}))[name];
  }
  const pnl = async () => (await graph('query($i:DivisionalPnlFilter!){divisionalPnlReport(input:$i){name invoicedRevenueMinor materialCostMinor}}',
    {i:{startDate:day,endDate:day}})).divisionalPnlReport;
  const issue = () => call('issueFinancialInvoice','FinancialIssue',{commandId:id(),...demo.home,issuedOn:day,dueOn:day,currency:'USD',
    lines:[{description:'Audit test',unitPriceMinor:'50000',quantity:'1',taxable:false}]});

  await suite.test('seeded personas, linked locations, local customer mail, visits and stock',async () => {
    const hq = await login('hq@northstar.example.test',demo.hqId);
    const head = (await graph('{headOfficeWorkspace{locations{name}}}',{},hq)).headOfficeWorkspace;
    assert.equal(head.locations.length,2);
    for (const [path,email] of [['bookkeepers','books'],['support','support']]) {
      const response = await app.inject({method:'POST',url:'/v1/'+path+'/login',payload:{email:email+'@fieldwork-ops.example.test',password:demoPassword}});
      assert.equal(response.statusCode,200,response.body);
      const headers={authorization:'Bearer '+response.json().accessToken};
      if (path==='bookkeepers') assert.equal((await app.inject({method:'GET',url:'/v1/bookkeepers/cases',headers})).json()[0].business,'Northstar Mechanical & Plumbing');
      else {
        const claimed=(await app.inject({method:'POST',url:'/v1/support/claim',headers})).json();
        assert.ok(claimed.id);
        assert.deepEqual((await rows('SELECT allowed_actions FROM support_grants WHERE tenant_id=$1 AND case_id=$2',claimed.id))[0].allowed_actions,['preview.schedule']);
      }
    }
    for (const email of ['dispatcher','estimator','tech']) assert.ok(await login(email+'@northstar.example.test'));
    for (const email of customerEmails) assert.match((await rows('SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2 ORDER BY delivered_at DESC',email))[0].body_text,/hi1\./);
    assert.equal((await rows('SELECT commission_amount_minor FROM commission_entries WHERE tenant_id=$1'))[0].commission_amount_minor,'1500');
    assert.equal((await rows('SELECT signed_by_member_id FROM project_lien_waivers WHERE tenant_id=$1 AND status=\'signed\'')).length,1);
    assert.equal((await rows('SELECT id FROM checklist_instances WHERE tenant_id=$1 AND job_id=$2',demo.jobId)).length,1);
    assert.equal((await rows('SELECT id FROM site_releases WHERE tenant_id=$1 AND state=\'live\'')).length,1);
  });
  await suite.test('cost-only warranty parts reduce profit and billed parts count once',async () => {
    const deduct = (billToJob:boolean) => call('deductJobMaterial','JobMaterialInput',{commandId:id(),jobId:demo.jobId,
      locationId:demo.truckId,catalogItemId:demo.filterId,quantity:'2',billToJob},'id');
    const profit = async () => (await rows('SELECT revenue,material FROM fsm.one_off_profit($1,$2,$3)',demo.jobId,day))[0];
    assert.deepEqual(await profit(),{revenue:'12500',material:'0'});
    const material = async () => (await pnl()).reduce((sum: bigint, r: {materialCostMinor: string}) => sum + BigInt(r.materialCostMinor), 0n);
    const initialMaterial = await material();
    await deduct(false);
    assert.equal(await material(), initialMaterial + 5000n);
    assert.deepEqual(await profit(),{revenue:'12500',material:'5000'});
    assert.equal((await rows('SELECT id FROM job_lines WHERE tenant_id=$1 AND job_id=$2',demo.jobId)).length,1);
    await deduct(true);
    assert.equal(await material(), initialMaterial + 5000n);
    assert.deepEqual(await profit(),{revenue:'21500',material:'10000'});
  });
  await suite.test('SOV revenue includes retainage and unassigned billing reconciles with posted sales',async () => {
    assert.equal((await rows('SELECT business_unit_id FROM invoices WHERE tenant_id=$1 AND id=$2',demo.drawId))[0].business_unit_id,demo.commercialId);
    const divisions = await pnl();
    assert.equal(divisions.find((r:{name:string})=>r.name==='Commercial Install').invoicedRevenueMinor,'200000');
    assert.equal(divisions.find((r:{name:string})=>r.name==='Unassigned').invoicedRevenueMinor,'19900');
    const [ledger] = await rows(`SELECT sum(l.credit_minor-l.debit_minor)::text sales FROM journal_lines l
      JOIN chart_accounts a ON (a.tenant_id,a.id)=(l.tenant_id,l.account_id)
      JOIN journal_entries e ON (e.tenant_id,e.id)=(l.tenant_id,l.entry_id)
      WHERE l.tenant_id=$1 AND e.posted AND e.effective_on=$2 AND a.control_role IN ('sales_revenue','sales_discounts')`,day);
    assert.equal(divisions.reduce((sum:bigint,r:{invoicedRevenueMinor:string})=>sum+BigInt(r.invoicedRevenueMinor),0n),BigInt(ledger.sales));
  });
  await suite.test('three progress stages reconcile rounding and commission on paid gross profit',async () => {
    const plan = await call('createFinancialProgress','FinancialCreatePlan',{commandId:id(),jobId:demo.installId,issuedOn:day,
      stages:[{kind:'fixed',amountMinor:'333333',label:'Equipment'},{kind:'fixed',amountMinor:'333333',label:'Install'},{kind:'remainder',label:'Acceptance'}]});
    const costs = [];
    for (const stage of plan.stages) {
      const invoice = await call('issueFinancialStage','FinancialIssueStage',{commandId:id(),jobId:demo.installId,stageId:stage.id,issuedOn:day});
      costs.push(Number((await rows('SELECT unit_cost_minor FROM invoice_lines WHERE tenant_id=$1 AND invoice_id=$2',invoice.id))[0].unit_cost_minor));
      await call('recordFinancialPayment','FinancialRecordPayment',{commandId:id(),invoiceId:invoice.id,amountMinor:invoice.totalMinor,method:'cash',receivedOn:day});
      const [entry] = await rows('SELECT basis_amount_minor,commission_amount_minor FROM commission_entries WHERE tenant_id=$1 AND invoice_id=$2',invoice.id);
      assert.equal(Number(entry.basis_amount_minor),Number(invoice.totalMinor)-costs.at(-1)!);
      assert.equal(Number(entry.commission_amount_minor),Math.round(Number(entry.basis_amount_minor)/10));
    }
    assert.equal(costs[0],133333);
    assert.equal(costs.reduce((a,b)=>a+b),400000);
    assert.equal((await pnl()).find((r:{name:string})=>r.name==='Commercial Install').materialCostMinor,'400000');
  });
  await suite.test('auditable voided invoice and commission rows have separate effective totals',async () => {
    const invoice = await issue();
    await call('changeInvoiceStatus','InvoiceStatusInput',{commandId:id(),invoiceId:invoice.id,expectedRevision:invoice.revision,action:'void',effectiveOn:day,reason:'Reissue'});
    await issue();
    await rows("UPDATE commission_entries SET status='void' WHERE tenant_id=$1 AND invoice_id=$2",demo.paidId);
    for (const [dataset,amount] of [['invoices','50000'],['commissions','1500']]) {
      const report = (await graph('query($i:ReportSelection!){runBuiltInReport(input:$i)}',{i:{dataset,from:day,to:day}})).runBuiltInReport;
      assert.ok(report.rows.some((r:{status:string})=>r.status==='void'));
      assert.equal(report.financialTotals[0].voidedMinor,amount);
      assert.equal(report.financialTotals[0].effectiveMinor,report.summary[0].amountMinor);
      const effective = report.rows.filter((r:{status:string})=>r.status!=='void').reduce((n:bigint,r:{amountMinor:string})=>n+BigInt(r.amountMinor),0n);
      assert.equal(effective.toString(),report.summary[0].amountMinor);
    }
  });
  await suite.test('explicit initial term bills five-day backdate once on today’s open posting date',async () => {
    const {start}=(await rows('SELECT ($2::date-5)::text AS start FROM tenants WHERE id=$1',day))[0];
    const m=await call('enrollClientMembership','EnrollMembershipInput',{requestId:id(),clientId:demo.plaza.clientId,offerId:demo.offerId,startsOn:start,billInitialTerm:true},'id');
    const cycles=await rows(`SELECT b.cycle_date::text AS cycle,i.issued_on::text AS issued,i.total_minor FROM membership_billing_cycles b
      JOIN invoices i ON (i.tenant_id,i.id)=(b.tenant_id,b.invoice_id) WHERE b.tenant_id=$1 AND b.membership_id=$2`,m.id);
    assert.deepEqual(cycles,[{cycle:start,issued:day,total_minor:'19900'}]);
  });
  await suite.test('uncertain saved charges release only on absence or settle exactly once',async test => {
    const [gateway]=await rows('SELECT id FROM payment_gateways WHERE tenant_id=$1');
    const [contact]=await rows('SELECT id FROM contacts WHERE tenant_id=$1 AND client_id=$2',demo.home.clientId);
    const [method]=await rows("INSERT INTO payment_methods(tenant_id,client_id,gateway_id,type,provider_token,consented_at) VALUES($1,$2,$3,'card','pm_track4',now()) RETURNING id",demo.home.clientId,gateway.id);
    await rows("INSERT INTO wallet_customers(tenant_id,gateway_id,client_id,customer_ref) VALUES($1,$2,$3,'cus_reconcile') ON CONFLICT DO NOTHING",gateway.id,demo.home.clientId);
    for (const paid of [false,true]) {
      const invoice=await issue();
      await db.query('BEGIN');
      await db.query("SELECT set_config('fsm.tenant_id',$1,true)",[t]);
      const {attemptId} = await reserveInvoiceCharge(db,{tenantId:t,invoiceId:invoice.id,clientId:demo.home.clientId,gatewayId:gateway.id,
        methodId:method.id,amountMinor:'50000',channel:'card',initiator:'customer',commandId:id()});
      await rows(`INSERT INTO saved_invoice_charges(tenant_id,attempt_id,client_id,contact_id,gateway_id,method_id,send_started_at)
        VALUES($1,$2,$3,$4,$5,$6,now()-interval '2 hours')`,attemptId,demo.home.clientId,contact.id,gateway.id,method.id);
      if (paid) await rows(`INSERT INTO invoice_sim_intents(tenant_id,attempt_id,invoice_id,gateway_id,client_id,intent_ref,principal_minor,tip_minor,currency,outcome,settles_at)
        VALUES($1,$2,$3,$4,$5,'pi_local_'||replace($2::uuid::text,'-',''),50000,0,'USD','approve',now())`,attemptId,invoice.id,gateway.id,demo.home.clientId);
      await db.query('COMMIT');
      const headers={authorization:'Bearer '+owner};
      const list=await app.inject({method:'GET',url:'/v1/payments/uncertain',headers});
      assert.equal(list.statusCode,200,list.body);
      assert.deepEqual(list.json().map((r:{attemptId:string})=>r.attemptId),[attemptId]);
      const action={method:'POST' as const,url:'/v1/payments/uncertain/'+attemptId+'/reconcile',headers,payload:{commandId:id()}};
      if (!paid) {
        const tech = await login('tech@northstar.example.test');
        assert.equal((await app.inject({...action,headers:{authorization:'Bearer '+tech}})).statusCode,403);
        const priorKey = process.env.FSM_STRIPE_SECRET_KEY_NORTHSTAR;
        process.env.FSM_STRIPE_SECRET_KEY_NORTHSTAR = 'fixture';
        let lookupUrl:URL|undefined;
        let freeToLock=false;
        let changeDuringLookup=false;
        const fetcher = test.mock.method(globalThis,'fetch',async (input:URL) => {
          lookupUrl=new URL(input);
          await rows('SELECT FROM tenants WHERE id=$1 FOR UPDATE NOWAIT');
          await rows('SELECT FROM saved_invoice_charges WHERE tenant_id=$1 AND attempt_id=$2 FOR UPDATE NOWAIT',attemptId);
          freeToLock=true;
          if (changeDuringLookup) {
            await rows("UPDATE saved_invoice_charges SET send_started_at=now() WHERE tenant_id=$1 AND attempt_id=$2",attemptId);
            return Response.json({object:'list',data:[],has_more:false});
          }
          return Response.json({object:'list',data:[],has_more:true});
        });
        try {
          await rows("UPDATE payment_gateways SET credential_ref='env:FSM_STRIPE_SECRET_KEY_NORTHSTAR' WHERE tenant_id=$1 AND id=$2",gateway.id);
          const incomplete=await app.inject(action);
          assert.equal(incomplete.statusCode,409,incomplete.body);
          assert.equal(lookupUrl?.searchParams.get('customer'),'cus_reconcile');
          assert.ok(lookupUrl?.searchParams.has('created[gte]'));
          assert.equal(freeToLock,true);
          changeDuringLookup=true;
          const raced = await app.inject(action);
          assert.equal(raced.statusCode,409,raced.body);
          assert.match(raced.body,/no longer awaiting reconciliation/);
          await rows("UPDATE saved_invoice_charges SET send_started_at=now()-interval '2 hours' WHERE tenant_id=$1 AND attempt_id=$2",attemptId);
          assert.equal((await readInvoiceMoney(db,t,invoice.id)).reservedMinor,'50000');
        } finally {
          fetcher.mock.restore();
          if (priorKey === undefined) delete process.env.FSM_STRIPE_SECRET_KEY_NORTHSTAR; else process.env.FSM_STRIPE_SECRET_KEY_NORTHSTAR = priorKey;
          await rows("UPDATE payment_gateways SET credential_ref='simulator:wallet' WHERE tenant_id=$1 AND id=$2",gateway.id);
        }
      }
      const result=await app.inject(action);
      assert.equal(result.statusCode,200,result.body); assert.equal(result.json().status,paid?'succeeded':'released');
      assert.deepEqual((await app.inject(action)).json(),result.json());
      assert.equal((await readInvoiceMoney(db,t,invoice.id)).availableMinor,paid?'0':'50000');
      assert.equal((await rows("SELECT id FROM audit_events WHERE tenant_id=$1 AND object_id=$2 AND event_type='saved_charge.reconciled'",attemptId)).length,1);
    }
  });
  await suite.test('QBO overlap survives a 501-record edit with identical update timestamps',async test => {
    let customers=Array.from({length:501},(_,n)=>({Id:String(n+1),SyncToken:'0',MetaData:{LastUpdatedTime:'2026-01-01T00:00:00Z'}}));
    test.mock.method(globalThis,'fetch',async (url:URL) => {
      const query=new URL(url).searchParams.get('query')!;
      const entity=/FROM (\w+)/.exec(query)![1];
      if (query.includes('COUNT(*)')) return Response.json({QueryResponse:{totalCount:entity==='Customer'?customers.length:0}});
      assert.match(query,/ORDERBY MetaData.LastUpdatedTime, Id/);
      const pos=Number(/STARTPOSITION (\d+)/.exec(query)![1]);
      const page=entity==='Customer'?customers.slice(pos-1,pos+499):[];
      if(entity==='Customer' && pos===2) customers=customers.filter(row=>row.Id!=='175');
      return Response.json({QueryResponse:{[entity]:page}});
    });
    const conn={id:id(),tenant:t,provider:'qbo' as const,account:'12345',access:'fixture'};
    const result=await bookRail(false).pullChanges(db,conn,null,new Date('2025-12-01'));
    assert.equal(result.changes.length,501);
    assert.equal(new Set(result.changes.map(x=>x.id+'/'+x.version)).size,501);
  });
  await suite.test('health stays live during Redis and database outages',async (ctx) => {
    assert.deepEqual((await app.inject('/health')).json(),{status:'ok'});
    assert.equal((await app.inject('/ready')).statusCode,200);
    const offline = new Pool({connectionString:'postgresql://127.0.0.1:1/unavailable',connectionTimeoutMillis:150});
    const original = process.env.FSM_READY_CHECK_REDIS;
    ctx.after(() => {
      if (original === undefined) delete process.env.FSM_READY_CHECK_REDIS;
      else process.env.FSM_READY_CHECK_REDIS = original;
    });
    delete process.env.FSM_READY_CHECK_REDIS;
    const optional = Fastify();
    registerHealth(optional, appPool, 'redis://127.0.0.1:1');
    assert.equal((await optional.inject('/ready')).statusCode, 200);
    await optional.close();
    process.env.FSM_READY_CHECK_REDIS = '1';
    for (const [pool,redis] of [[offline,process.env.FSM_REDIS_URL],[appPool,'redis://127.0.0.1:1'],[appPool,'']] as const) {
      const probes=Fastify(); registerHealth(probes,pool,redis);
      assert.equal((await probes.inject('/ready')).statusCode,503);
      assert.equal((await probes.inject('/health')).statusCode,200);
      await probes.close();
    }
    await offline.end();
  });
});
