import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';
import { salesFixture } from './fixtures/sales-lifecycle.ts';
import { parseCsv } from '../../apps/web/lib/import-csv.ts';
import { readServiceAddress } from '../../apps/web/lib/service-address.ts';
import { clientRows, mapColumns } from '../../apps/web/lib/client-import.ts';
import { drainQuoteDelivery } from '../../services/worker/src/quote-delivery.ts';

const source=(path:string)=>readFileSync(new URL('../../'+path,import.meta.url),'utf8');
const component=(name:string)=>source('apps/web/components/'+name+'.tsx');

test('Invoice line display preserves fractional minor-unit prices from PostgreSQL',()=>{
  const compiled=ts.transpileModule(source('apps/web/components/workforce/model.ts'),{
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
  }).outputText;
  const exports={} as {amount:(value:string,currency:string)=>string};
  new Function('exports','require',compiled)(exports,()=>({}));
  assert.equal(exports.amount('12500.0000','USD'),exports.amount('12500','USD'));
  assert.match(exports.amount('12500.2500','USD'),/125\.0025/);
  assert.match(exports.amount('-0.5000','JPY'),/-.*0\.5/);
});

test('Client import maps export headers, preserves quoted fields and validates every row',()=>{
  for(const [preset,street] of [['jobber','Property Street 1'],['housecall','Address 1']]){
    const csv=parseCsv('First Name,Last Name,'+street+',City,Country,Opening Balance,Email\r\nAda,Smith,"12 Oak, Unit 2",Boston,US,$12.34,ada@example.test\r\n,,,,,2.999,invalid');
    const result=clientRows(csv,mapColumns(csv[0],['city','email'],preset),'USD');
    assert.equal(result[0].row.displayName,'Ada Smith');
    assert.equal(result[0].row.addressLine,'12 Oak, Unit 2');
    assert.equal(result[0].row.openingBalanceMinor,'1234');
    assert.deepEqual(result[0].errors,[]);
    assert.equal(result[1].number,3);assert.equal(result[1].errors.length,3);
  }
  assert.throws(()=>parseCsv('name,sku\n"unfinished'),/quote/i);
});

test('Office surfaces share catalog selection, invoice review, dispatch intent and role gates',()=>{
  for(const panel of ['quotes/QuoteContent','jobs/JobRecord','billing/Billing','jobs/ChangeOrdersPanel'])
    assert.match(component(panel),/<CatalogItemPicker /);
  assert.match(component('CatalogItemPicker'),/i\.sku/);
  const billing=component('billing/Billing');
  assert.match(billing,/taxable:item\.taxable/);
  assert.match(billing,/l\.taxable \?\? defaultTaxable/);
  assert.ok(billing.indexOf("'previewOfficeInvoice'")<billing.indexOf("'issueFinancialInvoice'"));
  assert.match(billing,/const canAcceptCard = gateway\?\.data\?\.card;/);
  assert.match(billing,/disabled=\{!canAcceptCard\}/);
  assert.match(billing,/setSendId\(issued\.id\)/);
  assert.match(component('billing/InvoiceFocus'),/deliverInvoice/);
  assert.match(component('DispatchProPanel'),/assignmentMode === 'replace' \? \[r.memberId\] : Array.from/);
  assert.match(component('DispatchProPanel'),/useState\('helper'\)/);
  for(const gate of ['catalogAdmin','dispatchPro','developer'])assert.ok(component('Shell').includes("tools.includes('"+gate+"')"));
  assert.match(component('NewClient'),/<ServiceAddress optional\/>/);assert.match(component('NewClient'),/<BillingAddress sameAsService/);
});

test('Office commercial commands across staff GraphQL and the real delivery worker',async suite=>{
  const {admin,t,owner,client,contact,property,today,graph,command,worker}=await salesFixture(suite);
  const json=(name:string,type:string,i:object)=>graph('mutation($i:'+type+'!){result:'+name+'(input:$i)}',{i}).then(r=>r.result);
  await suite.test('Catalog rows commit together and retry exactly once',async()=>{
    const row={kind:'material',name:'Valve',sku:'A1',currency:'USD',unitPriceMinor:'1250',taxable:false};
    const body={commandId:id(),rows:[row,{...row,sku:'A2',name:'Seal'}]};
    const bulk=(input:object)=>command('importCatalogCsv','CatalogImportInput',input,'count');
    assert.deepEqual(await bulk(body),{count:2});assert.deepEqual(await bulk(body),{count:2});
    await assert.rejects(bulk({...body,rows:[row]}),/already used/);
    await assert.rejects(bulk({commandId:id(),rows:[{...row,sku:'rollback'},row]}),/SKU/);
    const {rows}=await admin.query('SELECT sku,taxable FROM catalog_items WHERE tenant_id=$1 ORDER BY sku',[t]);
    const choices=await graph('query($id:ID!){invoiceCatalogChoices(clientId:$id){sku unitCostMinor markupBps}}',{id:client});
    assert.equal(choices.invoiceCatalogChoices.length,2);
    assert.ok(choices.invoiceCatalogChoices.every((i:{unitCostMinor:unknown;markupBps:unknown})=>i.unitCostMinor===null && i.markupBps===null));
    assert.deepEqual(rows,[{sku:'A1',taxable:false},{sku:'A2',taxable:false}]);
  });
  await suite.test('First service property and client commit atomically and replay together',async()=>{
    const form=new FormData();
    for(const [key,value] of Object.entries({addressLine:'17 Birch St',city:'Albany',region:'',postalCode:'',countryCode:'us'})) form.set('service-'+key,value);
    const address=readServiceAddress(form);
    assert.equal(address.countryCode,'US');
    assert.equal(address.postalCode,null);
    const body={requestId:id(),displayName:'Bookable',kind:'person',billingAddress:address,serviceAddress:address};
    const create=(i:object)=>command('createClient','CreateClientInput',i,'id');
    const result=await create(body);assert.deepEqual(await create(body),result);
    const {clientDetail}=await graph('query($id:ID!){clientDetail(clientId:$id){billingAddress{addressLine} properties{id addressLine city countryCode}}}',{id:result.id});
    assert.equal(clientDetail.properties.length,1);assert.equal(clientDetail.properties[0].addressLine,clientDetail.billingAddress.addressLine);
    await assert.rejects(create({...body,requestId:id(),displayName:'Bad address',serviceAddress:{...address,countryCode:'USA'}}));
    assert.equal((await admin.query("SELECT FROM clients WHERE tenant_id=$1 AND display_name='Bad address'",[t])).rowCount,0);
  });
  await suite.test('Invoice preview has exact totals and lines and leaves no invoice before send',async()=>{
    const i={commandId:id(),clientId:client,currency:'USD',issuedOn:today,discountMinor:'50',
      lines:[{description:'Service',quantity:'2',unitPriceMinor:'1000',taxable:false}]};
    const before=(await admin.query('SELECT count(*) FROM invoices WHERE tenant_id=$1',[t])).rows[0];
    const preview=await json('previewOfficeInvoice','FinancialIssue',i);
    assert.deepEqual([preview.subtotalMinor,preview.discountMinor,preview.taxMinor,preview.depositMinor,preview.totalMinor],['2000','50','0','0','1950']);
    assert.equal(preview.lines[0].description,'Service');
    assert.deepEqual((await admin.query('SELECT count(*) FROM invoices WHERE tenant_id=$1',[t])).rows[0],before);
    const invoice=await json('issueFinancialInvoice','FinancialIssue',i);
    assert.equal(invoice.totalMinor,preview.totalMinor);
    assert.deepEqual((await graph('query($id:ID!){officeInvoiceLines(invoiceId:$id)}',{id:invoice.id})).officeInvoiceLines,preview.lines);
    await json('deliverInvoice','SendInvoiceInput',{commandId:id(),invoiceId:invoice.id,expectedRevision:invoice.revision,contactId:contact,channel:'email',message:'Attached invoice',includePdf:true});
    const {invoiceDeliveryWorkspace}=await graph('query($id:ID!){invoiceDeliveryWorkspace(invoiceId:$id)}',{id:invoice.id});
    assert.ok(invoiceDeliveryWorkspace.deliveries.some((d:{channel:string})=>d.channel==='email'));
  });
  await suite.test('Expense in JPY retains its integer value on a USD account',async()=>{
    const job=id();await admin.query("INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency) VALUES($1,$2,$3,$4,300,'one_off','Foreign job','active','JPY')",[t,job,client,property]);
    assert.equal((await graph('query($id:ID!){workJobCurrency(jobId:$id)}',{id:job})).workJobCurrency,'JPY');
    const category=await json('saveExpenseCategory','WorkExpenseCategory',{commandId:id(),code:'part',name:'Parts'});
    const expense={commandId:id(),jobId:job,workerId:owner,categoryId:category.id,title:'Part',currency:'JPY',amountMinor:'500',expenseOn:today,reimbursable:false};
    await assert.rejects(json('recordJobExpense','WorkExpenseInput',{...expense,currency:'USD'}),/currency/);
    const result=await json('recordJobExpense','WorkExpenseInput',expense);
    await admin.query("INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor) VALUES($1,$2,0,'Estimate',1,1200,350)",[t,job]);
    const margin=await graph('query($job:ID!,$day:String!){workforceJobMargin(jobId:$job,asOf:$day,invoiced:true){estimatedRevenueMinor postedCostMinor}}',{job,day:today});
    assert.deepEqual(margin.workforceJobMargin,{estimatedRevenueMinor:'1200',postedCostMinor:'500'});
    assert.deepEqual((await admin.query('SELECT e.amount_minor,e.currency,j.currency AS journal FROM expenses e JOIN journal_entries j ON(j.tenant_id,j.id)=(e.tenant_id,e.entry_id) WHERE e.tenant_id=$1 AND e.id=$2',[t,result.id])).rows[0],{amount_minor:'500',currency:'JPY',journal:'JPY'});
  });
  await suite.test('Office staff can book an assessment or job without any published form',async()=>{
    for(const target of ['assessment','job']){
      const inquiry=await command('recordInquiry','RecordInquiryInput',{commandId:id(),clientId:client,propertyId:property,summary:'Free appointment'},'id');
      const input={requestId:inquiry.id,commandId:id(),memberId:owner,target,startsAt:new Date(Date.now()+(target==='job'?96:48)*3600000).toISOString().slice(0,16)+':00Z'};
      const book=()=>command('bookOfficeRequest','OfficeBookingInput',input,'requestId scheduleItemId jobId assessmentId');
      const result=await book();assert.ok(result[target==='assessment'?'assessmentId':'jobId']);assert.deepEqual(await book(),result);
      assert.equal((await admin.query('SELECT member_id FROM schedule_assignments WHERE tenant_id=$1 AND schedule_item_id=$2',[t,result.scheduleItemId])).rows[0].member_id,owner);
    }
  });
  await suite.test('Dispatch adds a helper, replaces both direct assignments and links the resulting visit',async()=>{
    const tech=id(),identity=id();
    await admin.query('INSERT INTO identities(id,email) VALUES($1,$2)',[identity,identity+'@example.test']);
    await admin.query("INSERT INTO members(tenant_id,id,identity_id,role_key,state,display_name) VALUES($1,$2,$3,'field_crew','active','Helper')",[t,tech,identity]);
    const visit=(await admin.query('SELECT v.id,v.job_id,v.schedule_item_id,s.version FROM visits v JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id) WHERE v.tenant_id=$1',[t])).rows[0];
    const change=(op:string,version:number,members:string[])=>command(op,'DispatchAssignInput',{commandId:id(),itemId:visit.schedule_item_id,expectedVersion:version,memberIds:members},'version memberIds');
    const helper=await change('assignWorkers',Number(visit.version),[owner,tech]);
    assert.deepEqual(helper.memberIds.sort(),[owner,tech].sort());
    assert.deepEqual((await change('replaceOfficeWorker',helper.version,[tech])).memberIds,[tech]);
    const {clientTimeline}=await graph('query($id:ID!){clientTimeline(clientId:$id){kind id href}}',{id:client});
    assert.equal(clientTimeline.find((r:{id:string})=>r.id===visit.id).href,'/jobs/'+visit.job_id+'/visits#'+visit.id);
  });
  await suite.test('Quote email preserves the custom message and secure link',async()=>{
    const quote=await command('createQuote','CreateQuoteInput',{requestId:id(),clientId:client,propertyId:property,lines:[{id:id(),name:'Service',quantity:'1',unitPriceMinor:'1000'}]},'id revision');
    const i={quoteId:quote.id,expectedRevision:quote.revision,contactId:contact,commandId:id(),channel:'email',includePdf:false,message:'See the scope we discussed.'};
    const send=(body:object)=>command('sendQuote','SendQuoteInput',body,'id');
    const result=await send(i);assert.deepEqual(await send(i),result);await assert.rejects(send({...i,message:'Changed'}));
    await drainQuoteDelivery(worker,t);
    const mailbox=await admin.query('SELECT body FROM quote_delivery_sim_mailbox WHERE tenant_id=$1',[t]);
    assert.match(mailbox.rows[0].body,/See the scope we discussed\./);assert.match(mailbox.rows[0].body,/#verify=/);
    assert.ok((await graph('query($id:ID!){quoteDeliveries(quoteId:$id){sentAt}}',{id:quote.id})).quoteDeliveries[0].sentAt);
  });
  await suite.test('Quote SMS delivers the sender message to a consented phone',async()=>{
    await admin.query("UPDATE contacts SET communication_preferences=$3 WHERE tenant_id=$1 AND id=$2",[t,contact,{emailAllowed:true,smsAllowed:true}]);
    await admin.query("INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'phone','+15085550190',true)",[t,contact]);
    const q=await command('createQuote','CreateQuoteInput',{requestId:id(),clientId:client,propertyId:property,lines:[{id:id(),name:'Inspect',quantity:'1',unitPriceMinor:'500'}]},'id revision');
    const d=await command('sendQuote','SendQuoteInput',{quoteId:q.id,expectedRevision:q.revision,contactId:contact,commandId:id(),channel:'sms',includePdf:false,message:'Please review these repairs.'},'id');
    await drainQuoteDelivery(worker,t);
    const {rows}=await admin.query("SELECT box.body FROM quote_delivery_sim_mailbox box JOIN quote_message_queue m ON(m.tenant_id,m.id)=(box.tenant_id,box.id) WHERE m.tenant_id=$1 AND m.delivery_id=$2 AND box.channel='sms'",[t,d.id]);
    assert.match(rows[0].body,/Please review these repairs\./);
    assert.match(rows[0].body,/#verify=/);
  });
  await suite.test('Payment activation reports real, simulator and unconfigured rails',async()=>{
    const status=async()=>(await graph('{officePaymentStatus}')).officePaymentStatus;
    assert.equal((await status()).status,'simulator');
    await admin.query("UPDATE payment_gateways SET credential_ref='vault:test',ach_transaction_limit_minor=1000,ach_day_limit_minor=2000,ach_30_day_limit_minor=3000 WHERE tenant_id=$1",[t]);
    assert.deepEqual(await status(),{tenantId:t,status:'active',card:true,ach:true,tap:true});
    await admin.query('UPDATE payment_gateways SET enabled=false WHERE tenant_id=$1',[t]);
    assert.deepEqual(await status(),{tenantId:t,status:'not configured',card:false,ach:false,tap:false});
  });
  await suite.test('Navigation gates reflect current account role',async()=>{
    const tools=async()=> (await graph('{staffWorkspaceIdentity{tools}}')).staffWorkspaceIdentity.tools as string[];
    assert.ok((await tools()).includes('catalogAdmin'));assert.ok((await tools()).includes('dispatchPro'));
    await admin.query("UPDATE members SET role_key='field_crew' WHERE tenant_id=$1 AND id=$2",[t,owner]);
    for(const cap of ['catalogAdmin','dispatchPro','developer'])assert.ok(!(await tools()).includes(cap),cap);
  });
});
