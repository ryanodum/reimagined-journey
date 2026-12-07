import assert from 'node:assert/strict';
import { randomBytes,randomUUID as id } from 'node:crypto';
import { once, EventEmitter } from 'node:events';
import { PassThrough, type Readable } from 'node:stream';
import { setUploadTenant, streamedUploadLimit } from '../../services/api/src/upload-limit.ts';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { salesFixture } from './fixtures/sales-lifecycle.ts';
import { printableText } from './fixtures/pdf-text.ts';
import { drainRecurringBilling } from '../../packages/domains/src/recurring-billing-worker.ts';
import { issueInvoiceDocument } from '../../packages/domains/src/financial-invoices.ts';
import { reserveInvoiceCharge } from '../../packages/domains/src/financial-payments.ts';
import { drainQuoteDelivery } from '../../services/worker/src/quote-delivery.ts';
import { exchangeHubLink,requestHubLogin } from '../../packages/domains/src/client-hub.ts';
import { verifiedIngressSource } from '../../packages/contracts/src/ingress.ts';
import { siteMetadata,robotsResponse,sitemapResponse } from '../../apps/sites/app/site/[host]/indexing.ts';

test('Contact payment authority, document signatures and processor recovery',async suite=>{
  const {admin,db,worker,api,t,owner,client,contact,otherContact,property,gateway,hub,rest,command,wallet,today}=await salesFixture(suite);
  const sql=(query:string,args:unknown[]=[])=>admin.query(query,[t,...args]);
  async function signIn(who:string) {
    const email=who+'@example.test';
    await requestHubLogin(db,{tenantId:t,email});
    const mail=(await sql('SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2 ORDER BY delivered_at DESC LIMIT 1',[email])).rows[0];
    return (await exchangeHubLink(db,/#verify=([^\s]+)/.exec(mail.body_text)![1])).sessionToken;
  }
  const second=await signIn(otherContact);
  const card=await wallet('visa');
  async function method(who:string,type:string,mandate:string|null) {
    const methodId=id();
    await sql(`INSERT INTO payment_methods(tenant_id,id,client_id,gateway_id,type,provider_token,mandate_ref,consented_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,now())`,[methodId,client,gateway,type,'pm_'+methodId.replaceAll('-',''),mandate]);
    if (type==='card')
      await sql(`INSERT INTO wallet_setups(tenant_id,id,client_id,gateway_id,contact_id,customer_ref,session_ref,expires_at,method_id)
        VALUES($1,$2,$3,$4,$5,'cus_test',$2::uuid::text,now()+interval '1 day',$6)`,[id(),client,gateway,who,methodId]);
    else {
      const verification=id();
      await sql(`INSERT INTO bank_authorizations(tenant_id,id,client_id,method_id,entry_mode,mandate_ref,verification_state,authorized_at)
        VALUES($1,$2,$3,$4,'manual',$5,'verified',now())`,[verification,client,methodId,mandate]);
      await sql(`INSERT INTO customer_bank_setups(tenant_id,id,client_id,contact_id,gateway_id,entry_mode,customer_ref,consented_at,verification_ref,method_id,state)
        VALUES($1,$2,$3,$4,$5,'manual','cus_test',now(),$6,$7,'verified')`,[id(),client,who,gateway,verification,methodId]);
    }
    return methodId;
  }
  const taxProfile=id(),rate=id();
  await sql("INSERT INTO tax_profiles(tenant_id,id,name,region,discount_order,is_default) VALUES($1,$2,'Local tax','US','exempt_first',true)",[taxProfile]);
  await sql("INSERT INTO tax_rates(tenant_id,id,name,jurisdiction,rate,effective_on) VALUES($1,$2,'Local tax','US',0.075,current_date-1)",[rate]);
  await sql("INSERT INTO tax_components(tenant_id,tax_profile_id,tax_rate_id) VALUES($1,$2,$3)",[taxProfile,rate]);
  const job=id(),schedule=id();
  await sql(`INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,title,kind,status,currency,created_by)
    VALUES($1,$2,$3,$4,1,'Maintenance','recurring','active','USD',$5)`,[job,client,property,owner]);
  await sql(`INSERT INTO billing_schedules(tenant_id,id,job_id,mode,tzid,anchor_date,autocollect,authorized_by)
    VALUES($1,$2,$3,'per_visit','UTC',current_date-1,true,$4)`,[schedule,job,owner]);
  await sql(`INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor)
    VALUES($1,$2,1,'Service',1,1000,100)`,[job]);
  async function visit() {
    const item=id(),visitId=id();
    await sql(`INSERT INTO schedule_items(tenant_id,id,kind,title,property_id,local_day,starts_at,ends_at,duration_minutes,tzid,state)
      VALUES($1,$2,'visit','Maintenance',$3,current_date,now(),now()+interval '30 minutes',30,'UTC','open')`,[item,property]);
    await sql('INSERT INTO visits(tenant_id,id,job_id,schedule_item_id) VALUES($1,$2,$3,$4)',[visitId,job,item]);
    return visitId;
  }
  const firstVisit=await visit();

  await suite.test('membership and mandate selectors and writes require the contact’s own eligible method',async()=>{
    const foreignCard=await method(otherContact,'card','other-card');
    const foreignBank=await method(otherContact,'us_bank_account','other-bank');
    const ownBank=await method(contact,'us_bank_account','my-bank');
    const legacy=await method(contact,'card',null);
    const choices=(await rest('/hub/overview',undefined,hub)).membershipChoices.methods;
    assert.deepEqual(choices.map((p:{id:string})=>p.id),[card]);
    assert.deepEqual((await rest('/hub/recurring-payments',undefined,hub)).methods.map((p:{id:string})=>p.id).sort(),[ownBank,card].sort());
    const mandate=await command('requestPaymentMandate','RecurringMandateRequestInput',{commandId:id(),jobId:job,contactId:contact},'id');
    for (const methodId of [legacy,foreignCard,foreignBank]) {
      await rest('/hub/recurring-payments/consent',{requestId:mandate.id,methodId,action:'authorize',consent:true},hub,409);
      for (const action of ['enroll','retry'])
        await rest('/hub/memberships/manage',{action,offerId:id(),membershipId:id(),paymentMethodId:methodId,requestId:id()},hub,400);
    }
    await rest('/hub/recurring-payments/consent',{requestId:mandate.id,methodId:card,action:'authorize',consent:true},hub);
  });
  await suite.test('billed truck parts hold the issued invoice for manual payment without invalidating the signed terms',async()=>{
    const material=id();
    await sql("INSERT INTO catalog_items(tenant_id,id,name,kind,currency,unit_price_minor,unit_cost_minor) VALUES($1,$2,'Valve','material','USD',500,50)",[material]);
    const truck=await command('saveInventoryLocation','InventoryLocationInput',{commandId:id(),kind:'truck',name:'Service truck'},'id');
    await command('configureStockLevel','InventoryLevelInput',{commandId:id(),locationId:truck.id,catalogItemId:material,initialQuantity:'5',reorderPoint:'1',reorderQuantity:'1'},'id');
    await command('deductJobMaterial','JobMaterialInput',{commandId:id(),locationId:truck.id,catalogItemId:material,quantity:'1',jobId:job,visitId:firstVisit,billToJob:true},'id');
    await sql('UPDATE visits SET completed_at=now(),completed_by=$3 WHERE tenant_id=$1 AND id=$2',[firstVisit,owner]);
    await sql("INSERT INTO job_visit_earnings(tenant_id,visit_id,job_id,completed_at,currency,revenue_minor,line_cost_minor) VALUES($1,$2,$3,now(),'USD',1500,150)",[firstVisit,job]);
    assert.deepEqual(await drainRecurringBilling(worker,t),{issuance:'held',collection:'idle'});
    const cycle=(await sql('SELECT invoice_id,hold_reason FROM recurring_invoice_cycles WHERE tenant_id=$1 AND visit_id=$2',[firstVisit])).rows[0];
    assert.equal(cycle.hold_reason,'exceeds_authorized_amount');
    assert.equal((await sql('SELECT FROM payment_attempts WHERE tenant_id=$1 AND invoice_id=$2',[cycle.invoice_id])).rowCount,0);
    const url='/hub/invoices/'+cycle.invoice_id;
    const options=await rest(url+'/payment-options',undefined,hub);
    assert.equal(options.availableMinor,'1613');assert.equal(options.requiresManualPayment,true);
    await sql('UPDATE invoices SET revision=revision+1 WHERE tenant_id=$1 AND id=$2',[cycle.invoice_id]);
    const stale=await rest(url+'/payment-options',undefined,hub,409);
    assert.equal(stale.outstandingMinor,undefined);
    await rest(url+'/checkout',{commandId:id(),expectedRevision:options.revision,amountMinor:'1500'},hub,409);
  });
  await suite.test('a visit at the authorized service price plus tax can still collect',async()=>{
    const cleanVisit=await visit();
    await sql('UPDATE visits SET completed_at=now(),completed_by=$3 WHERE tenant_id=$1 AND id=$2',[cleanVisit,owner]);
    await sql("INSERT INTO job_visit_earnings(tenant_id,visit_id,job_id,completed_at,currency,revenue_minor,line_cost_minor) VALUES($1,$2,$3,now(),'USD',1000,100)",[cleanVisit,job]);
    const result=await drainRecurringBilling(worker,t);
    assert.equal(result.issuance,'issued');
    const charge=(await sql('SELECT a.principal_minor::text AS amount FROM payment_attempts a JOIN recurring_invoice_cycles c ON(c.tenant_id,c.invoice_id)=(a.tenant_id,a.invoice_id) WHERE c.tenant_id=$1 AND c.visit_id=$2',[cleanVisit])).rows[0];
    assert.equal(charge.amount,'1075');
  });
  await suite.test('issuing a trip to another visit expires the earlier share',async()=>{
    const old=id(),next=id();
    for (const [key,v] of [[old,firstVisit],[next,await visit()]])
      await sql(`INSERT INTO visit_arrival_shares(tenant_id,id,visit_id,member_id,schedule_revision,token_digest,eta_minutes,expires_at)
        VALUES($1,$2,$3,$4,1,$5,10,now()+interval '20 minutes')`,[key,v,owner,randomBytes(32)]);
    assert.deepEqual((await sql('SELECT id FROM visit_arrival_shares WHERE tenant_id=$1 AND expires_at>now()')).rows,[{id:next}]);
  });
  await suite.test('interrupted hosted checkout resumes its reservation and stale unsubmitted holds are released',async()=>{
    const conn=await admin.connect();
    let invoice:string,attempt:string;
    try {
      await conn.query('BEGIN'); await conn.query("SELECT set_config('fsm.tenant_id',$1,true)",[t]);
      invoice=(await issueInvoiceDocument(conn,{tenantId:t,clientId:client,propertyId:property,issuedOn:today,dueOn:today,currency:'USD',
        sourceKey:'checkout-recovery',lines:[{description:'Service',quantity:'1',unitPriceMinor:'4000',taxable:false}]})).id;
      attempt=(await reserveInvoiceCharge(conn,{tenantId:t,invoiceId:invoice,clientId:client,gatewayId:gateway,channel:'card',
        initiator:'customer',commandId:id(),amountMinor:'4000'})).attemptId;
      await conn.query('COMMIT');
    } finally {conn.release();}
    const url='/hub/invoices/'+invoice;
    const options=await rest(url+'/payment-options',undefined,hub);
    const pending=options.pending;
    await rest(url+'/payment-options?expectedRevision='+(options.revision+1),undefined,hub,409);
    await rest(url+'/checkout-saved',{expectedRevision:options.revision+1,commandId:id(),methodId:card,amountMinor:'4000',consent:true},hub,409);
    assert.equal(pending.attemptId,attempt);assert.equal(pending.needsSession,true);
    assert.equal((await rest(url+'/resume',{attemptId:attempt},hub)).attemptId,attempt);
    assert.equal((await rest(url+'/release',{attemptId:attempt},hub)).status,'expired');
    const cmd={commandId:id(),amountMinor:'4000'};
    const stale=(await rest(url+'/checkout',cmd,hub)).attemptId;
    await sql('DELETE FROM invoice_checkout_sessions WHERE tenant_id=$1 AND attempt_id=$2',[stale]);
    await sql("UPDATE payment_attempts SET created_at=now()-interval '23 hours' WHERE tenant_id=$1 AND id=$2",[stale]);
    assert.equal((await rest(url+'/payment-options',undefined,hub)).availableMinor,'4000');
    await sql(`INSERT INTO invoice_sim_outcomes(tenant_id,gateway_id,client_id,outcome) VALUES($1,$2,$3,'requires_action')`,[gateway,client]);
    async function challenge(){
      const response=await rest(url+'/pay-saved',{commandId:id(),methodId:card,consent:true,amountMinor:'4000'},hub);
      assert.equal(response.status,'requires_action');
      return {attemptId:response.attemptId};
    }
    const abandoned=await challenge();
    await rest(url+'/release',abandoned,second,404);
    assert.equal((await rest(url+'/release',abandoned,hub)).status,'declined');
    const completed=await challenge();
    await sql("UPDATE invoice_sim_intents SET outcome='approve',settles_at=now() WHERE tenant_id=$1 AND attempt_id=$2",[completed.attemptId]);
    assert.equal((await rest(url+'/release',completed,hub)).status,'succeeded');
    assert.equal((await rest(url+'/payment-options',undefined,hub)).outstandingMinor,'0');
  });
  await suite.test('a saved charge with uncertain dispatch retains its balance after card removal',async()=>{
    const unknownCard=await method(contact,'card','uncertain-dispatch');
    const conn=await admin.connect();
    let invoice:string,attempt:string;
    try {
      await conn.query('BEGIN');
      await conn.query("SELECT set_config('fsm.tenant_id',$1,true)",[t]);
      invoice=(await issueInvoiceDocument(conn,{tenantId:t,clientId:client,propertyId:property,issuedOn:today,dueOn:today,currency:'USD',
        sourceKey:'saved-dispatch',lines:[{description:'Work',quantity:'1',unitPriceMinor:'500',taxable:false}]})).id;
      attempt=(await reserveInvoiceCharge(conn,{tenantId:t,invoiceId:invoice,clientId:client,gatewayId:gateway,channel:'card',
        initiator:'customer',commandId:id(),methodId:unknownCard,amountMinor:'500'})).attemptId;
      await conn.query(`INSERT INTO saved_invoice_charges(tenant_id,attempt_id,client_id,contact_id,gateway_id,method_id,send_started_at)
        VALUES($1,$2,$3,$4,$5,$6,now())`,[t,attempt,client,contact,gateway,unknownCard]);
      await conn.query("UPDATE payment_methods SET disabled_at=now() WHERE tenant_id=$1 AND id=$2",[t,unknownCard]);
      await conn.query('COMMIT');
    } finally {conn.release();}
    const url='/hub/invoices/'+invoice;
    await rest(url+'/release',{attemptId:attempt},hub,409);
    await rest(url+'/saved-status',{attemptId:attempt},hub,409);
    await sql("UPDATE payment_attempts SET created_at=now()-interval '23 hours' WHERE tenant_id=$1 AND id=$2",[attempt]);
    assert.equal((await rest(url+'/payment-options',undefined,hub)).availableMinor,'0');
  });
  await suite.test('active membership usage prevents removal and named autopay moves leave other cards alone',async()=>{
    const replacement=await wallet('mastercard'),third=await method(contact,'card','third');
    const offer=id();
    await sql("INSERT INTO membership_offers(tenant_id,id,code,revision,name,renewal_period,currency,fee_minor) VALUES($1,$2,'A',1,'Service','1 month','USD',100)",[offer]);
    const memberships=[id(),id()];
    for (const [m,pm] of [[memberships[0],card],[memberships[1],third]])
      await sql(`INSERT INTO service_memberships(tenant_id,id,client_id,offer_id,starts_on,renews_on,state,auto_charge,payment_method_id)
        VALUES($1,$2,$3,$4,current_date,current_date+30,'active',true,$5)`,[m,client,offer,pm]);
    await rest('/hub/wallet/remove',{commandId:id(),methodId:third},hub,409);
    await rest('/hub/wallet/change-default',{commandId:id(),methodId:replacement,sourceMethodId:card,replaceAutopay:true},hub);
    assert.equal((await sql('SELECT payment_method_id FROM service_memberships WHERE tenant_id=$1 AND id=$2',[memberships[0]])).rows[0].payment_method_id,replacement);
    assert.equal((await sql('SELECT payment_method_id FROM service_memberships WHERE tenant_id=$1 AND id=$2',[memberships[1]])).rows[0].payment_method_id,third);
    const change={action:'change_card',requestId:id(),membershipId:memberships[0],paymentMethodId:card};
    await rest('/hub/memberships/manage',change,hub);
    await rest('/hub/memberships/manage',{...change,requestId:id(),paymentMethodId:third},hub);
    await rest('/hub/memberships/manage',change,hub);
    assert.equal((await sql('SELECT payment_method_id FROM service_memberships WHERE tenant_id=$1 AND id=$2',[memberships[0]])).rows[0].payment_method_id,third);
  });
  await suite.test('officer-executed lien waiver stays frozen after rename and service waiver binds the invited contact',async()=>{
    const template=await command('saveWaiverTemplate','WaiverTemplateInput',{commandId:id(),name:'Access',body:'Allow entry',requireSignature:true,active:true},'id');
    const waiver=await command('sendServiceWaiver','SendWaiverInput',{commandId:id(),jobId:job,templateId:template.id,contactId:contact},'id');
    const sign={id:waiver.id,kind:'service',name:'Customer',consent:true};
    await rest('/hub/waivers/sign',sign,second,404);
    await rest('/hub/waivers/sign',sign,hub);
    const signed=(await sql('SELECT terms_snapshot,signed_by_contact_id FROM signed_service_waivers WHERE tenant_id=$1 AND id=$2',[waiver.id])).rows[0];
    assert.deepEqual(signed,{terms_snapshot:'Allow entry',signed_by_contact_id:contact});
    const project=await command('createCommercialProject','CommercialProjectInput',{commandId:id(),projectNumber:'T2',name:'Original project',contractValueMinor:'15000',currency:'USD',clientId:client},'id');
    const lien=await command('createProjectLienWaiver','ProjectWaiverInput',{commandId:id(),projectId:project.id,waiverKind:'conditional_final',throughDate:today,amountMinor:'1000'},'id');
    await command('signProjectLienWaiver','ProjectWaiverSignature',{commandId:id(),waiverId:lien.id,signedByName:'Officer',signatureData:'Officer'},'id');
    await command('sendLienWaiver','SendLienInput',{commandId:id(),waiverId:lien.id,contactId:contact},'id');
    await sql("UPDATE commercial_projects SET name='Changed name' WHERE tenant_id=$1 AND id=$2",[project.id]);
    const record=(await rest('/hub/overview',undefined,hub)).waivers.find((w:{id:string})=>w.id===lien.id);
    assert.equal(record.require_signature,false);assert.match(record.body,/Original project/);
    await rest('/hub/waivers/sign',{...sign,id:lien.id,kind:'lien'},hub,400);
    const pdf=await api.inject({url:'/hub/waivers/'+lien.id+'/pdf',headers:{authorization:'Bearer '+hub}});
    assert.match(printableText(pdf.rawPayload),/Original project/);
  });
  await suite.test('SMS-only quote reverification uses the verified phone, and expired presentation survives serialization',async()=>{
    const phone='+15085550122';
    await sql("DELETE FROM contact_methods WHERE tenant_id=$1 AND contact_id=$2 AND kind='email'",[otherContact]);
    await sql("INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'phone',$3,true)",[otherContact,phone]);
    await sql(`UPDATE contacts SET communication_preferences='{"smsAllowed":true}' WHERE tenant_id=$1 AND id=$2`,[otherContact]);
    const quote=await command('createQuote','CreateQuoteInput',{requestId:id(),clientId:client,propertyId:property,expiresOn:'2001-01-01',
      lines:[{name:'Install',quantity:'1',unitPriceMinor:'200'}]},'id revision');
    await command('sendQuote','SendQuoteInput',{commandId:id(),quoteId:quote.id,expectedRevision:quote.revision,contactId:otherContact,channel:'sms',includePdf:false},'id');
    await drainQuoteDelivery(worker,t);
    const sms=(await sql("SELECT body FROM quote_delivery_sim_mailbox WHERE tenant_id=$1 AND recipient=$2",[phone])).rows[0];
    const session=(await exchangeHubLink(db,/#verify=([^\s]+)/.exec(sms.body)![1])).sessionToken;
    const doc=await rest('/hub/quotes/'+quote.id,undefined,session);
    assert.equal(doc.expiresOn,'2001-01-01');assert.match(doc.actionabilityReason,/expired/);
    assert.deepEqual(await rest('/hub/access/reverify',{},session,202),{accepted:true,channel:'sms'});
    assert.equal((await sql('SELECT recipient FROM quote_message_queue WHERE tenant_id=$1 AND reverification_session_id=$2',[session.split('.')[2]])).rows[0].recipient,phone);
  });
});

test('only canonical published URLs permit crawling and appear in the sitemap',async()=>{
  const host='contractor.example',page={canonicalHost:host,slug:'home',pageTitle:'Company',pageDescription:'About the company'};
  assert.deepEqual(siteMetadata(host,undefined,page,host).robots,{index:true,follow:true});
  for (const incoming of ['preview.example','shared.example'])
    assert.deepEqual(siteMetadata(host,undefined,page,incoming).robots,{index:false,follow:false});
  assert.equal(siteMetadata(host,'home',page,host).robots.index,false);
  const xml=await sitemapResponse(host,[{slug:'home'},{slug:'services'}],true).text();
  assert.match(xml,/<loc>https:\/\/contractor.example\/<\/loc>/);assert.match(xml,/\/services<\/loc>/);
  assert.match(await robotsResponse(host,true).text(),/Sitemap: https:\/\/contractor.example\/sitemap.xml/);
  assert.equal(sitemapResponse(host,[],false).status,404);
});

test('attribution proxy signs each visitor identity for the exact visit and receipt API paths',async ctx=>{
  // The Next bundler resolves this extensionless import in production.
  const resolver=registerHooks({resolve(specifier,context,next){
    return next(specifier.endsWith('/contracts/src/ingress')?specifier+'.ts':specifier,context);
  }});
  const {attribution}=await import(new URL('../../apps/sites/app/api/sites/attribution.ts',import.meta.url).href);
  resolver.deregister();
  const oldKey=process.env.FSM_INGRESS_HMAC_KEY,oldTrust=process.env.FSM_TRUST_INGRESS_CLIENT_HEADER;
  process.env.FSM_INGRESS_HMAC_KEY=randomBytes(32).toString('hex');process.env.FSM_TRUST_INGRESS_CLIENT_HEADER='true';
  ctx.after(()=>{for(const [k,v] of [['FSM_INGRESS_HMAC_KEY',oldKey],['FSM_TRUST_INGRESS_CLIENT_HEADER',oldTrust]] as const)
    if(v===undefined) delete process.env[k]; else process.env[k]=v;});
  const visitors:string[]=[];
  ctx.mock.method(globalThis,'fetch',async(u:URL,i:RequestInit)=>{
    visitors.push(verifiedIngressSource(Object.fromEntries(new Headers(i.headers)),'127.0.0.1','POST',u.pathname));
    return new Response(null,{status:204});
  });
  for(const [n,ip] of ['192.0.2.1','192.0.2.2'].entries()){
    const req=new Request('https://contractor.example/api/sites',{method:'POST',headers:{origin:'https://contractor.example',host:'contractor.example','x-fsm-client-ip':ip,'content-type':'application/json'},body:'{}'});
    await attribution(req,'contractor.example',n?id():undefined);
  }
  assert.deepEqual(visitors,['192.0.2.1','192.0.2.2']);
});

test('large submissions from separate verified tenants can overlap behind the same ingress',async()=>{
  const hook=streamedUploadLimit(4,1);
  function upload(tenant:string) {
    const raw=Object.assign(new PassThrough(),{socket:{remoteAddress:'192.0.2.10'}});
    const reply=new EventEmitter();
    const req={raw,ip:'192.0.2.10',headers:{},url:'/upload',method:'POST'} as unknown as Parameters<typeof hook>[0];
    setUploadTenant(req,tenant);
    let body!:Readable;
    hook(req,{raw:reply} as Parameters<typeof hook>[1],raw,(error,stream)=>{
      assert.ifError(error);
      body=stream!;
    });
    return {raw,reply,body};
  }
  const first=upload('tenant-a'),other=upload('tenant-b');
  try {
    for (const item of [first,other]) {
      const received=once(item.body,'data');
      item.raw.write('large upload');
      await received;
    }
    const repeat=upload('tenant-a');
    const denied=once(repeat.body,'error');
    repeat.raw.end('large upload');
    assert.match((await denied)[0].message,/already in progress/);
  } finally {
    for (const item of [first,other]) {
      item.raw.end();
      item.reply.emit('finish');
    }
  }
});
