import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import fastify from '../../services/api/node_modules/fastify/fastify.js';
import { Pool, type PoolClient } from 'pg';
import { computeApplicationFeeMinor } from '../../packages/connectors/src/stripe-connect.ts';
import { StripeInvoicePayments, type InvoiceOrder } from '../../packages/connectors/src/invoice-payments.ts';
import { instantPayoutFeeBps, payoutFee } from '../../packages/connectors/src/instant-payouts.ts';
import { priceInvoiceSnapshot, issueInvoiceDocument, type IssueInput } from '../../packages/domains/src/financial-invoices.ts';
import { reserveInvoiceCharge } from '../../packages/domains/src/financial-payments.ts';
import { requestProcessorRefund } from '../../packages/domains/src/processor-settlement.ts';
import { registerAccounting } from '../../services/api/src/accounting.ts';
import { InvoiceRailError, registerInvoiceCheckout } from '../../services/api/src/invoice-checkout.ts';
import { recurringTransaction } from '../../packages/domains/src/recurring-transaction.ts';
import { withStaffContext, type ApiContext } from '../../services/api/src/staff-context.ts';
import { HubError } from '../../packages/domains/src/client-hub.ts';

function env(t: {after: (fn:()=>void)=>void}, values: Record<string,string>) {
  for (const [key,value] of Object.entries(values)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
}

test('application fees use integer half-up rounding, ACH caps and the charge ceiling', () => {
  assert.equal(computeApplicationFeeMinor(10000n,'card'),40n);
  assert.equal(computeApplicationFeeMinor(100000n,undefined),400n);
  assert.equal(computeApplicationFeeMinor(125n,'card'),1n);
  assert.equal(computeApplicationFeeMinor(1_000_000n,'ach'),1500n);
  assert.equal(computeApplicationFeeMinor(1n,'card',{platformFeeFixedMinor:50}),0n);
  assert.equal(computeApplicationFeeMinor(2n,'card',{platformFeeFixedMinor:50}),1n);
  assert.equal(computeApplicationFeeMinor(9007199254740993000n,'card',{platformFeeBps:0}),0n);
  assert.equal(computeApplicationFeeMinor(9007199254740993000n,'ach',{achFeeCapMinor:0}),0n);
});
test('all three charge paths send positive connected-account fees and omit fees for direct accounts', async t => {
  env(t,{FSM_STRIPE_SECRET_KEY:'sk_test'});
  const order:InvoiceOrder = {merchant:{id:'g',tenantId:'t',provider:'stripe_connect',country:'US',
    merchantRef:'acct_test',credentialRef:'env:FSM_STRIPE_SECRET_KEY',achFeeBps:50,platformFeeBps:60},
    attemptId:'a',invoiceId:'i',clientId:'c',principalMinor:'9900',tipMinor:'100',currency:'USD'};
  const metadata = {fsm_tenant:'t',fsm_invoice:'i',fsm_client:'c',fsm_attempt:'a',fsm_principal:'9900',fsm_tip:'100'};
  const method = {type:'us_bank_account' as const,customerRef:'cus_a',methodRef:'pm_b'};
  const bodies:URLSearchParams[] = [];
  const rail = new StripeInvoicePayments(async (url,init) => {
    const req = new Request(url,init);
    assert.equal(req.headers.get('Stripe-Account'),order.merchant.provider==='stripe' ? null : 'acct_test');
    bodies.push(new URLSearchParams(await req.text()));
    return Response.json(req.url.endsWith('/checkout/sessions') ? {id:'cs_a',client_reference_id:'a',amount_total:10000,
      currency:'usd',metadata,url:'https://checkout.stripe.com/c/pay/test',expires_at:1800000000}
      : {id:'pi_a',amount:10000,amount_received:0,currency:'usd',metadata,status:'processing',customer:'cus_a',payment_method:'pm_b'});
  });
  for (const provider of ['stripe_connect','stripe']) {
    order.merchant.provider = provider;
    const db = {} as PoolClient;
    await rail.startCheckout(db,order,'https://portal.example.test');
    await rail.chargeOffSession(db,order,method);
    await rail.chargeSaved(db,order,method,'https://portal.example.test');
    assert.deepEqual(bodies.splice(0).map((body,i) => body.get(i ? 'application_fee_amount' : 'payment_intent_data[application_fee_amount]')),
      provider === 'stripe' ? [null,null,null] : ['60','50','50']);
  }
});

test('jurisdictions round once and distribute cents in invoice order, preserving the exempt-first worked example', () => {
  const line = (unitPriceMinor:string,taxable = true) => ({description:'Labor',quantity:'1',unitPriceMinor,taxable});
  const input:IssueInput = {tenantId:'t',clientId:'c',sourceKey:'i',issuedOn:'2026-12-09',dueOn:'2026-12-09',
    currency:'USD',lines:Array.from({length:10},()=>line('33'))};
  const priced = priceInvoiceSnapshot(input,{id:null,discount_order:'exempt_first',rates:[
    {name:'State',id:'state',rate:'0.04'},{name:'County',id:'county',rate:'0.04875'},
  ]});
  assert.equal(priced.tax,29n);
  assert.deepEqual([0,1].map(i=>priced.lines.reduce((sum,l)=>sum+l.taxes[i].amount,0n)),[13n,16n]);
  assert.equal(priced.lines.reduce((sum,l)=>sum+l.tax,0n),29n);
  assert.equal(priceInvoiceSnapshot({...input,lines:[line('10000'),line('2000',false)],discountMinor:'3000'},
    {id:null,discount_order:'exempt_first',rates:[{name:'Sales',id:null,rate:'0.10'}]}).total,9900n);
});
test('instant payout pricing honors configured basis points and rejects invalid quotes', t => {
  env(t,{FSM_INSTANT_PAYOUT_FEE_BPS:'35'});
  assert.equal(payoutFee(10000n),35n);
  process.env.FSM_INSTANT_PAYOUT_FEE_BPS='0';
  assert.equal(payoutFee(10000n),0n);
  for (const invalid of ['501','-1','1.5','']) {
    process.env.FSM_INSTANT_PAYOUT_FEE_BPS=invalid;
    assert.throws(instantPayoutFeeBps,/Invalid/);
  }
});

test('PG16 owner onboarding, signed webhook, durable refund retry and payout-first adoption', {
  skip: !process.env.FSM_TEST_DATABASE_URL && 'Set FSM_TEST_DATABASE_URL to a migrated PG16 fixture',
}, async t => {
  const admin = new Pool({connectionString:process.env.FSM_TEST_DATABASE_URL});
  const pool = new Pool({connectionString:process.env.FSM_TEST_DATABASE_URL,options:'-c role=fsm_app_runtime',max:1});
  const server = fastify();
  t.after(async () => {await server.close(); await pool.end(); await admin.end();});
  const tenant = randomUUID(), memberId = randomUUID(), identityId = randomUUID(), sessionId = randomUUID();
  const client = randomUUID(), day = '2026-12-09', account = 'acct_fixture';
  const ctx:ApiContext = {appPool:pool,transport:'tls',actor:{tenantId:tenant,memberId,identityId,sessionId,roleKey:'owner'}};
  await admin.query("INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Fixture','US','USD')",[tenant]);
  await admin.query("INSERT INTO identities(id,email) VALUES($1,$2)",[identityId,identityId+'@example.test']);
  await admin.query("INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Operator','admin','active')",
    [tenant,memberId,identityId]);
  await admin.query("INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,device_ref,generation,authenticated_at,expires_at) VALUES($1,$2,$3,$4,'test',1,now(),now()+interval '1 hour')",
    [tenant,sessionId,memberId,randomBytes(32)]);
  await admin.query("INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',15,'paid','month_to_month',tstzrange(now()-interval '1 day',null),9900)",[tenant]);
  await admin.query("INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,'Customer','person')",[tenant,client]);
  env(t,{FSM_STRIPE_SECRET_KEY:'sk_test',FSM_STRIPE_CONNECT_WEBHOOK_SECRET:'whsec_connect',
    FSM_PROCESSOR_SETTLEMENT_WEBHOOK_SECRET:'whsec_settlement',FSM_CONNECT_ONBOARDING_MODE:'stripe',FSM_WEB_ORIGIN:'https://office.example.test'});
  registerInvoiceCheckout(server,pool,async () => ctx);
  registerAccounting(server,pool);
  server.setErrorHandler((e,req,reply) => {
    const code = e instanceof HubError ? {FORBIDDEN:403,NOT_FOUND:404,CONFLICT:409,UNAUTHORIZED:401,REVERIFY:401,INVALID_INPUT:400}[e.code]
      : e instanceof InvoiceRailError ? 503 : 500;
    return reply.code(code).send({error:(e as Error).message});
  });
  const calls:string[] = [], keys:string[] = [];
  let metadata:Record<string,string> = {}, refundCommand = '', failFirst = true, chargesEnabled = true;
  t.mock.method(globalThis,'fetch',async (url:RequestInfo | URL,init?:RequestInit) => {
    assert.equal(pool.totalCount-pool.idleCount,0,'Stripe request held a database client');
    const req = new Request(url,init), path = new URL(req.url).pathname, body = new URLSearchParams(await req.text());
    calls.push(path);
    if (path === '/v1/accounts') {
      assert.equal(req.headers.get('Stripe-Account'),null);
      assert.equal(body.get('metadata[fsm_tenant]'),tenant);
      for (const cap of ['card_payments','transfers','us_bank_account_ach_payments']) assert.equal(body.get('capabilities['+cap+'][requested]'),'true');
      return Response.json({id:account});
    }
    if (path === '/v1/account_links') {
      assert.equal(body.get('account'),account);
      assert.equal(body.get('type'),'account_onboarding');
      return Response.json({url:'https://connect.stripe.com/setup/test'});
    }
    if (path === '/v1/accounts/'+account) return Response.json({id:account,charges_enabled:chargesEnabled,payouts_enabled:false,details_submitted:true,requirements:{disabled_reason:chargesEnabled ? null : "requirements.past_due"}});
    assert.equal(req.headers.get('Stripe-Account'),account);
    if (path === '/v1/payment_intents/pi_test') return Response.json({id:'pi_test',amount:11000,amount_received:11000,status:'succeeded',currency:'usd',metadata});
    if (path === '/v1/balance') return Response.json({available:[{currency:'usd',amount:100000}]});
    if (path === '/v1/refunds') {
      assert.equal(body.get('metadata[fsm_refund]'),refundCommand);
      assert.equal((await admin.query('SELECT state FROM refunds WHERE tenant_id=$1 AND id=$2',[tenant,refundCommand])).rows[0].state,'queued');
      keys.push(req.headers.get('Idempotency-Key')!);
      if (failFirst) {failFirst=false; throw new Error('lost response');}
      return Response.json({id:'re_command'});
    }
    if (path === '/v1/payouts/po_fixture') return Response.json({id:'po_fixture',status:'paid',amount:500,method:'standard',arrival_date:1796774400,currency:'usd'});
    if (path === '/v1/balance_transactions') return Response.json({data:[
      {id:'txn_charge',currency:'usd',type:'charge',source:'ch_fixture',amount:11000,fee:0},
      {id:'txn_refund',currency:'usd',type:'refund',source:'re_dashboard',amount:-10500,fee:0},
    ]});
    if (path === '/v1/charges/ch_fixture') return Response.json({id:'ch_fixture',payment_intent:'pi_test'});
    if (path === '/v1/refunds/re_dashboard') return Response.json({id:'re_dashboard',status:'succeeded',payment_intent:'pi_test',amount:10500,currency:'usd',created:1796774400});
    if (path === '/v1/refunds/re_unavailable') return new Response(null,{status:503});
    throw new Error('Unexpected Stripe request '+path);
  });
  const signed = (url:string,secret:string,event:object) => {
    const stamp = Math.floor(Date.now()/1000), payload=JSON.stringify(event);
    return server.inject({url,method:'POST',payload,headers:{'content-type':'application/json',
      'stripe-signature':'t='+stamp+',v1='+createHmac('sha256',secret).update(stamp+'.'+payload).digest('hex')}});
  };
  const onboard = () => server.inject({method:'POST',url:'/v1/payments/connect/onboard'});
  assert.equal((await onboard()).statusCode,403);
  assert.equal(calls.length,0);
  await admin.query("UPDATE members SET role_key='owner' WHERE tenant_id=$1 AND id=$2",[tenant,memberId]);
  const readStatus = () => server.inject({method:'GET',url:'/v1/payments/connect/status'});
  const before = await readStatus();
  assert.equal(before.statusCode,200,before.body);
  assert.deepEqual(before.json(),{onboardingState:'not_started',enabled:false,currency:'USD',activationBlockedReason:null,
    platformFeeBps:40,platformFeeFixedMinor:0,achFeeBps:25,achFeeCapMinor:1500});
  const competing = (await admin.query(`INSERT INTO payment_gateways(tenant_id,provider,country,merchant_ref,credential_ref,platform_fee_bps)
    VALUES($1,'stripe_connect','US','acct_previous','fixture',70) RETURNING id`,[tenant])).rows[0].id;
  const dormant = await readStatus();
  assert.equal(dormant.statusCode,200,dormant.body);
  assert.equal(dormant.json().onboardingState,'disabled');
  assert.equal(dormant.json().platformFeeBps,70);
  assert.equal(calls.length,0);
  const started = await onboard();
  assert.equal(started.statusCode,200,started.body);
  const {gatewayId,onboardingState} = started.json();
  assert.equal(onboardingState,'pending');
  assert.equal((await admin.query('SELECT enabled FROM payment_gateways WHERE tenant_id=$1 AND id=$2',[tenant,gatewayId])).rows[0].enabled,false);
  assert.equal((await server.inject({method:'POST',url:'/v1/payments/connect/refresh'})).json().gatewayId,gatewayId);
  assert.equal(calls.filter(p => p==='/v1/accounts').length,1);
  for (const assignment of ['platform_fee_bps = 0','ach_fee_bps = 0',"credential_ref = 'x'"]) {
    await assert.rejects(recurringTransaction(pool,tenant,db =>
      db.query(`UPDATE payment_gateways SET ${assignment} WHERE tenant_id=$1 AND id=$2`,[tenant,gatewayId])),
      {code:'42501'});
  }
  await admin.query(`UPDATE payment_gateways SET platform_fee_bps=61,platform_fee_fixed_minor=12,ach_fee_bps=32,ach_fee_cap_minor=450
    WHERE tenant_id=$1 AND id=$2`,[tenant,gatewayId]);
  await admin.query('UPDATE payment_gateways SET enabled=true WHERE tenant_id=$1 AND id=$2',[tenant,competing]);
  const accountUpdated = () => signed('/v1/payments/callback','whsec_connect',
    {type:'account.updated',account,data:{object:{id:account,metadata:{fsm_tenant:tenant}}}});
  const blocked = await readStatus();
  assert.equal(blocked.statusCode,409,blocked.body);
  assert.equal(blocked.json().activationBlockedReason,'another_gateway_enabled');
  assert.equal(blocked.json().enabled,false);
  const warned = await accountUpdated();
  assert.equal(warned.statusCode,200,warned.body);
  assert.deepEqual(warned.json(),{activationBlockedReason:'another_gateway_enabled'});
  assert.deepEqual((await admin.query('SELECT id FROM payment_gateways WHERE tenant_id=$1 AND enabled',[tenant])).rows,[{id:competing}]);
  await admin.query('UPDATE payment_gateways SET enabled=false WHERE tenant_id=$1 AND id=$2',[tenant,competing]);
  const updated = await accountUpdated();
  assert.equal(updated.statusCode,204,updated.body);
  const refreshed = await readStatus();
  assert.equal(refreshed.statusCode,200,refreshed.body);
  const status = refreshed.json();
  assert.equal(status.enabled,true);
  assert.equal(status.onboardingState,'active');
  assert.equal(status.payoutsEnabled,false);
  assert.equal(status.activationBlockedReason,null);
  assert.deepEqual([status.platformFeeBps,status.platformFeeFixedMinor,status.achFeeBps,status.achFeeCapMinor],[61,12,32,450]);
  const otherTenant = randomUUID();
  await admin.query("INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Other shop','US','USD')",[otherTenant]);
  const foreign = (await admin.query(`INSERT INTO payment_gateways(tenant_id,provider,country,merchant_ref,credential_ref)
    VALUES($1,'stripe_connect','US','acct_other','fixture') RETURNING id`,[otherTenant])).rows[0].id;
  const requestCount = calls.length;
  const denied = await server.inject({method:'POST',url:'/v1/payments/refunds/adopt',payload:{gatewayId:foreign,refundRef:'re_dashboard'}});
  assert.equal(denied.statusCode,404,denied.body);
  assert.equal(calls.length,requestCount);
  const unavailable = await server.inject({method:'POST',url:'/v1/payments/refunds/adopt',payload:{gatewayId,refundRef:'re_unavailable'}});
  assert.equal(unavailable.statusCode,503,unavailable.body);
  const invoice = await recurringTransaction(pool,tenant,db => issueInvoiceDocument(db,{tenantId:tenant,clientId:client,
    issuedOn:day,dueOn:day,currency:'USD',sourceKey:randomUUID(),allowCard:true,lines:[{description:'Labor',quantity:'1',unitPriceMinor:'10000',taxable:false}]}));
  const reserved = await recurringTransaction(pool,tenant,db => reserveInvoiceCharge(db,{tenantId:tenant,invoiceId:invoice.id,clientId:client,
    gatewayId,commandId:randomUUID(),amountMinor:'10000',tipMinor:'1000',channel:'card',initiator:'customer'}));
  metadata = {fsm_tenant:tenant,fsm_attempt:reserved.attemptId,fsm_invoice:invoice.id,fsm_client:client,fsm_principal:'10000',fsm_tip:'1000'};
  const captured = await signed('/v1/payments/callback/'+tenant,'whsec_connect',{type:'payment_intent.succeeded',account,data:{object:{id:'pi_test',metadata}}});
  assert.equal(captured.statusCode,204,captured.body);
  const payment = (await admin.query('SELECT id FROM payments WHERE tenant_id=$1 AND attempt_id=$2',[tenant,reserved.attemptId])).rows[0].id;
  refundCommand=randomUUID();
  const input = {commandId:refundCommand,paymentId:payment,principalMinor:'0',tipMinor:'200'};
  const submit = () => requestProcessorRefund((mode,fn)=>withStaffContext(ctx,mode,fn),input);
  await assert.rejects(submit(),/lost response/);
  assert.equal((await submit()).state,'submitted');
  assert.equal(keys.length,2);
  assert.equal(keys[0],keys[1]);
  assert.equal((await submit()).reference,'re_command');
  const payout = {id:'evt_payout',type:'payout.paid',account,data:{object:{id:'po_fixture'}}};
  const settled = await signed('/v1/settlements/'+tenant+'/'+gatewayId+'/webhook','whsec_settlement',payout);
  assert.equal(settled.statusCode,200,settled.body);
  const posted = (await admin.query(`SELECT r.principal_minor,r.tip_minor,r.state,j.posted,
    (SELECT sum(debit_minor-credit_minor)::text FROM journal_lines WHERE tenant_id=r.tenant_id AND entry_id=r.entry_id) balance
    FROM refunds r JOIN journal_entries j ON (j.tenant_id,j.id)=(r.tenant_id,r.entry_id) WHERE r.tenant_id=$1 AND r.provider_ref='re_dashboard'`,[tenant])).rows[0];
  assert.deepEqual(posted,{principal_minor:'10000',tip_minor:'500',state:'settled',posted:true,balance:'0'});
  assert.equal((await admin.query('SELECT net_minor FROM payouts WHERE tenant_id=$1',[tenant])).rows[0].net_minor,'500');
  const again = await server.inject({method:'POST',url:'/v1/payments/refunds/adopt',payload:{gatewayId,refundRef:'re_dashboard'}});
  assert.equal(again.statusCode,200,again.body);
  assert.equal((await admin.query('SELECT count(*)::int n FROM refunds WHERE tenant_id=$1',[tenant])).rows[0].n,2);
  chargesEnabled = false;
  const restricted = await signed('/v1/payments/callback','whsec_connect',{type:'account.updated',account,data:{object:{id:account,metadata:{fsm_tenant:tenant}}}});
  assert.equal(restricted.statusCode,204,restricted.body);
  const final = (await admin.query('SELECT enabled,onboarding_state FROM payment_gateways WHERE tenant_id=$1 AND id=$2',[tenant,gatewayId])).rows[0];
  assert.deepEqual(final,{enabled:false,onboarding_state:'restricted'});
});
