import { randomUUID as uuid } from 'node:crypto';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { hashPassword } from '../packages/domains/src/identity.ts';
import { requestHubLogin } from '../packages/domains/src/client-hub.ts';
import { assignBookkeeper } from '../packages/domains/src/bookkeeping-access.ts';
import { buildServer } from '../services/api/src/server.ts';
import { drainSitePublications } from '../services/worker/src/websites.ts';
import { drainQuoteDelivery } from '../services/worker/src/quote-delivery.ts';

export const demoPassword = 'Northstar-Demo-2026';
export const customerEmails = ['sarah.chen@example.test','ops@harborplaza.example.test'] as const;

/** Bootstrap only the launcher's disposable, empty database. Financial documents use staff commands. */
export async function seedDemo() {
  const urls = ['FSM_BOOTSTRAP_DATABASE_URL','FSM_DATABASE_URL','FSM_IDENTITY_DATABASE_URL','FSM_WORKER_DATABASE_URL']
    .map(key => new URL(process.env[key] ?? ''));
  if (process.env.NODE_ENV === 'production' || urls.some(url => url.hostname !== '127.0.0.1' ||
      url.host !== urls[0].host || url.pathname !== urls[0].pathname)) throw Error('Demo requires one disposable loopback database.');
  const [admin,appPool,identityPool,worker] = urls.map(url => new Pool({connectionString:url.href}));
  const db = await admin.connect();
  const server = await buildServer({appPool,identityPool});
  const t = process.env.FSM_BOOTSTRAP_TENANT_ID ?? uuid(), hq = uuid(), west = uuid();
  const password = process.env.FSM_DEMO_PASSWORD ?? demoPassword;
  const hash = await hashPassword(password);
  const one = async (sql:string,...args:unknown[]) => (await db.query(sql,args)).rows[0];
  try {
    await db.query('BEGIN');
    await db.query('LOCK TABLE tenants IN EXCLUSIVE MODE');
    if (await one('SELECT 1 FROM tenants LIMIT 1')) throw Error('Demo requires a freshly migrated, empty database.');
    for (const [tenant,name] of [[t,'Northstar Mechanical & Plumbing'],[west,'Northstar Westside'],[hq,'Northstar Franchise HQ']]) {
      await one("INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,$2,'US','USD','America/New_York')",tenant,name);
      await one(`INSERT INTO subscriptions(tenant_id,plan,state,commitment,included_seats,valid_during,regular_monthly_equivalent)
        VALUES($1,'Plus','paid','month_to_month',10,tstzrange(now()-interval '1 day',NULL),49900)`,tenant);
    }
    async function persona(email:string, name:string, role?:string, tenant=t) {
      const id = uuid();
      await one('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)',id,email,hash);
      if (role) await one(`INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at)
        VALUES($1,$2,$2,$3,$4,'active',now())`,tenant,id,name,role);
      return id;
    }
    const owner = await persona('owner@northstar.example.test','Jo Rivera','owner');
    const dispatch = await persona('dispatcher@northstar.example.test','Ari Lane','manager');
    await persona('estimator@northstar.example.test','Morgan Reed','manager');
    const tech = await persona('tech@northstar.example.test','Riley Park','field_crew');
    const director = await persona('hq@northstar.example.test','Dana Wells','owner',hq);
    const westOwner = await persona('westside@northstar.example.test','Jess Torres','owner',west);
    const books = await persona('books@fieldwork-ops.example.test','Sam Ledger');
    const support = await persona('support@fieldwork-ops.example.test','Kim Price');
    await one(`INSERT INTO member_permissions(tenant_id,member_id,capability,action,effect,changed_by)
      VALUES($1,$2,'margin','read','deny',$3),($1,$2,'payments','create','deny',$3)`,t,dispatch,owner);
    await one("INSERT INTO policy_grant_scopes(tenant_id,contract_ref,capability,effective_during) VALUES($1,'Northstar HQ agreement','central',tstzrange(now(),NULL))",hq);
    const membership = await one(`INSERT INTO central_memberships(tenant_id,member_id,invited_by,state,can_manage_units,can_view_finances)
      VALUES($1,$2,$2,'active',true,true) RETURNING id`,hq,director);
    for (const [location,name,consent] of [[t,'Northstar Mechanical & Plumbing',owner],[west,'Northstar Westside',westOwner]]) {
      const unit = await one(`INSERT INTO central_units(tenant_id,location_id,name,inviter_id,consented_by,invite_expires_at,accepted_at)
        VALUES($1,$2,$3,$4,$5,now()+interval '1 day',now()) RETURNING id`,hq,location,name,director,consent);
      await one('INSERT INTO central_member_units(tenant_id,membership_id,unit_id) VALUES($1,$2,$3)',hq,membership.id,unit.id);
    }
    await one(`INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount,quote_ref) VALUES
      ($1,'bookkeeping',tstzrange(now(),NULL),17500,'NS-books'),($1,'marketing_suite',tstzrange(now(),NULL),9900,'NS-site')`,t);
    await one("INSERT INTO fsm.book_operators(identity_id,display_name) VALUES($1,'Sam Ledger')",books);
    await assignBookkeeper(db,t,books,'NS-books');
    await one("INSERT INTO fsm.support_operators(identity_id,display_name,queues) VALUES($1,'Kim Price',ARRAY['standard'])",support);
    const ticket = await one(`INSERT INTO support_cases(tenant_id,requester_id,channel,queue,summary,status)
      VALUES($1,$2,'email','standard','Verify the service schedule for Harbor Plaza','open') RETURNING id`,t,owner);
    await one(`INSERT INTO support_grants(tenant_id,case_id,authorized_by,specialist_id,allowed_actions,issued_at,expires_at)
      VALUES($1,$2,$3,$4,ARRAY['preview.schedule'],now(),now()+interval '1 hour')`,t,ticket.id,owner,support);
    await one("INSERT INTO portal_settings(tenant_id,public_business_name) VALUES($1,'Northstar Mechanical & Plumbing')",t);
    await one(`INSERT INTO payment_gateways(tenant_id,provider,country,credential_ref,merchant_ref,enabled,ach_transaction_limit_minor,ach_day_limit_minor,ach_30_day_limit_minor)
      VALUES($1,'stripe_connect','US','simulator:wallet','acct_northstar',true,250000,1000000,5000000)`,t);
    const residential = await one("INSERT INTO business_units(tenant_id,code,name) VALUES($1,'RES','Residential Service') RETURNING id",t);
    const commercial = await one("INSERT INTO business_units(tenant_id,code,name,division_kind) VALUES($1,'COM','Commercial Install','install') RETURNING id",t);
    const {day} = await one("SELECT (now() AT TIME ZONE 'America/New_York')::date::text AS day");
    const filter = await one(`INSERT INTO catalog_items(tenant_id,name,kind,currency,unit_cost_minor,unit_price_minor)
      VALUES($1,'MERV 13 filter','material','USD',2500,4500) RETURNING id`,t);
    await one(`INSERT INTO catalog_items(tenant_id,name,kind,currency,unit_cost_minor,unit_price_minor) VALUES
      ($1,'Circulator pump','material','USD',14500,26000),($1,'Furnace diagnostic','service','USD',0,12500),
      ($1,'Backflow inspection','service','USD',0,16500)`,t);
    await db.query('COMMIT');
    const login = await server.inject({method:'POST',url:'/v1/session/login',payload:{tenantId:t,email:'owner@northstar.example.test',password}});
    if (!login.json().accessToken) throw Error('Demo owner sign-in failed.');
    const headers = {authorization:'Bearer ' + login.json().accessToken};
    async function command(name:string,type:string,input:Record<string,unknown>,fields='id') {
      const query = 'mutation($i:'+type+'!){'+name+'(input:$i)'+(fields?'{' + fields + '}':'')+'}';
      const response = await server.inject({method:'POST',url:'/api/graphql/2026-11-01',headers,payload:{query,variables:{i:input}}});
      const body=response.json();
      if (!body.data?.[name]) throw Error(name+' failed: '+JSON.stringify(body.errors ?? body));
      return body.data[name];
    }
    const cmd = (name:string,type:string,input:Record<string,unknown>,fields='id') =>
      command(name,type,{commandId:uuid(),...input},fields);
    async function customer(name:string, contactName:string, email:string, kind:string, address:string) {
      const client = await command('createClient','CreateClientInput',{requestId:uuid(),displayName:name,kind,lifecycle:'client',
        contact:{displayName:contactName,billingContact:true,hubAccess:true,emailAllowed:true,methods:[{kind:'email',primary:true,value:email}]}});
      const property = await command('createProperty','CreatePropertyInput',{requestId:uuid(),clientId:client.id,label:name,
        addressLine:address,city:'Burlington',region:'VT',postalCode:'05401',countryCode:'US'});
      return {clientId:client.id,propertyId:property.id};
    }
    const home = await customer('Sarah Chen','Sarah Chen',customerEmails[0],'person','14 Maple Street');
    const plaza = await customer('Harbor Plaza','Harbor Operations',customerEmails[1],'company','82 Harbor Road');
    for (const [site,model,serial] of [[home.propertyId,'Variable-speed furnace','NS-FURN-041'],[plaza.propertyId,'15-ton rooftop unit','HP-RTU-002']]) {
      await command('createPropertyEquipment','CreatePropertyEquipmentInput',{requestId:uuid(),propertyId:site,
        manufacturer:'Northwind',model,serialNumber:serial,installedOn:'2025-01-15',warrantyExpiresOn:'2035-01-15'});
    }
    const job = await command('createJob','CreateJobInput',{requestId:uuid(),...home,kind:'one_off',title:'Furnace warranty service',
      memberIds:[tech],startsOn:day,lines:[{description:'Fixed-price service visit',quantity:'1',unitPriceMinor:'12500',unitCostMinor:'0'}],
      visits:[{day,localTime:'10:00',durationMinutes:60,tzid:'America/New_York',memberIds:[tech]}]});
    const install = await command('createJob','CreateJobInput',{requestId:uuid(),...plaza,kind:'one_off',title:'Harbor Plaza rooftop replacement',
      memberIds:[tech],startsOn:day,lines:[{description:'RTU installation',quantity:'1',unitPriceMinor:'1000000',unitCostMinor:'400000'}]});
    await one('UPDATE jobs SET business_unit_id=$3 WHERE tenant_id=$1 AND id=$2',t,job.id,residential.id);
    await one('UPDATE jobs SET business_unit_id=$3 WHERE tenant_id=$1 AND id=$2',t,install.id,commercial.id);
    const template = await one("INSERT INTO checklist_templates(tenant_id,name,template_slot) VALUES($1,'Furnace warranty inspection',1) RETURNING id",t);
    const version = await one('INSERT INTO checklist_versions(tenant_id,template_id,revision,published_at) VALUES($1,$2,1,now()) RETURNING id',t,template.id);
    await one(`INSERT INTO checklist_questions(tenant_id,version_id,section_title,position,question_type,prompt,required)
      VALUES($1,$2,'Inspection',1,'checkbox','Record equipment serial and filter condition',true)`,t,version.id);
    await one(`INSERT INTO checklist_instances(tenant_id,version_id,job_id,schedule_item_id)
      SELECT tenant_id,$3,job_id,schedule_item_id FROM visits WHERE tenant_id=$1 AND job_id=$2`,t,job.id,version.id);
    const vendor = await cmd('saveVendor','InventoryVendorInput',{name:'Champlain Supply'});
    const warehouse = await cmd('saveInventoryLocation','InventoryLocationInput',{name:'Main Warehouse',kind:'warehouse'});
    const truck = await cmd('saveInventoryLocation','InventoryLocationInput',{name:'Truck 12 — Riley Park',kind:'truck',memberId:tech});
    const po = await cmd('createInternalPurchaseOrder','InternalOrderInput',{vendorId:vendor.id,destinationLocationId:warehouse.id,
      lines:[{catalogItemId:filter.id,quantity:'24',unitCostMinor:'2500'}]});
    await cmd('sendInternalPurchaseOrder','InternalOrderAction',{orderId:po.id});
    const line = await one('SELECT id FROM purchase_order_lines WHERE tenant_id=$1 AND order_id=$2',t,po.id);
    await cmd('receiveInternalPurchaseOrder','InternalReceiptInput',{orderId:po.id,lines:[{lineId:line.id,quantity:'24'}]});
    await cmd('transferStock','StockTransferInput',{locationId:warehouse.id,destinationLocationId:truck.id,catalogItemId:filter.id,quantity:'6'});
    const options = ['Good','Better','Best'].map((name,index) => ({id:uuid(),name,position:index+1,isRecommended:index===1}));
    const quote = await command('createQuote','CreateQuoteInput',{requestId:uuid(),...home,signatureRequired:true,options,
      lines:[...options.map((o,n) => ({name:['Furnace repair','Two-stage furnace','Variable-speed heat pump'][n],optionId:o.id,
        quantity:'1',unitPriceMinor:String([165000,680000,1200000][n]),unitCostMinor:String([50000,280000,500000][n])})),
        {name:'Smart thermostat',quantity:'1',unitPriceMinor:'25000',unitCostMinor:'10000',optional:true}]},'id revision');
    const homeContact = await one('SELECT id FROM contacts WHERE tenant_id=$1 AND client_id=$2',t,home.clientId);
    await cmd('sendQuote','SendQuoteInput',{quoteId:quote.id,expectedRevision:quote.revision,contactId:homeContact.id,channel:'email',includePdf:true});
    await drainQuoteDelivery(worker,t);
    const project = await cmd('createCommercialProject','CommercialProjectInput',{...plaza,projectNumber:'HP-101',name:'Harbor Plaza mechanical retrofit',
      currency:'USD',status:'active',contractValueMinor:'1000000',retainageBps:1000,businessUnitId:commercial.id});
    await cmd('linkProjectJob','CommercialPhaseInput',{projectId:project.id,jobId:install.id,phaseName:'RTU installation',phasePosition:1,budgetMinor:'400000'});
    for (const [position,description,scheduled,percentBps] of [[1,'Equipment delivery','400000',5000],[2,'Mechanical installation','600000',0]]) {
      await cmd('saveSovLine','SovLineInput',{projectId:project.id,position,code:'HP-'+position,description,scheduled,percentBps,stored:'0'});
    }
    const draw = await cmd('issueProjectProgressInvoice','ProjectProgressInput',{projectId:project.id,useSov:true,issuedOn:day,dueOn:day});
    const waiver = await cmd('createProjectLienWaiver','ProjectWaiverInput',{projectId:project.id,invoiceId:draw.id,
      waiverKind:'conditional_progress',throughDate:day,amountMinor:'180000'});
    await cmd('signProjectLienWaiver','ProjectWaiverSignature',{waiverId:waiver.id,signedByName:'Jo Rivera',signatureData:'Jo Rivera'});
    const plazaContact = await one('SELECT id FROM contacts WHERE tenant_id=$1 AND client_id=$2',t,plaza.clientId);
    await cmd('sendLienWaiver','SendLienInput',{waiverId:waiver.id,contactId:plazaContact.id});
    const offer = await one(`INSERT INTO membership_offers(tenant_id,code,revision,name,renewal_period,currency,fee_minor)
      VALUES($1,'COMFORT',1,'Comfort Care annual','1 year','USD',19900) RETURNING id`,t);
    await command('enrollClientMembership','EnrollMembershipInput',{requestId:uuid(),clientId:home.clientId,offerId:offer.id,startsOn:day,billInitialTerm:true});
    await one(`INSERT INTO commission_rules(tenant_id,name,mode,trigger_event,rate_bps,applies_to_member_id)
      VALUES($1,'Technician paid margin','percent_gross_profit','invoice_paid',1000,$2)`,t,tech);
    const tuneup = await command('createJob','CreateJobInput',{requestId:uuid(),...home,kind:'one_off',title:'Completed hydronic tune-up',
      memberIds:[tech],lines:[{description:'Hydronic tune-up',quantity:'1',unitPriceMinor:'20000',unitCostMinor:'5000'}]});
    await one('UPDATE jobs SET business_unit_id=$3 WHERE tenant_id=$1 AND id=$2',t,tuneup.id,residential.id);
    const paid = await cmd('issueFinancialInvoice','FinancialIssue',{...home,jobId:tuneup.id,issuedOn:day,dueOn:day,currency:'USD',
      lines:[{description:'Hydronic tune-up',quantity:'1',unitPriceMinor:'20000',unitCostMinor:'5000',taxable:false}]},'');
    await cmd('recordFinancialPayment','FinancialRecordPayment',{invoiceId:paid.id,amountMinor:'20000',method:'cash',receivedOn:day},'');
    const service = await cmd('setBookableService','SetBookableServiceInput',{name:'HVAC diagnostic visit',durationMinutes:60,
      unitPriceMinor:'12500',published:true,quantityAllowed:false});
    const form = await cmd('publishBookingForm','PublishBookingFormInput',{name:'Schedule a service call',slug:'service-call',bookingType:'service',
      isDefault:true,visibleInHub:true,timezone:'America/New_York',serviceIds:[service.id],pages:[{heading:'Service call',questions:[]}],
      workWindows:Array.from({length:7},(_,n)=>({memberId:tech,isoWeekday:n+1,localStart:'08:00',localEnd:'17:00'}))},'token');
    const site = await cmd('generateBusinessSite','SiteGeneration',{subdomain:'northstar',story:'Northstar Mechanical & Plumbing serves homes and commercial properties in Burlington.',
      serviceNames:['Heating repair','Commercial plumbing']},'id version');
    await cmd('submitSiteForPublication','SiteRevision',{releaseId:site.id,expectedVersion:site.version});
    await drainSitePublications(worker,t);
    if ((await one('SELECT state FROM site_releases WHERE tenant_id=$1 AND id=$2',t,site.id)).state !== 'live')
      throw Error('Northstar site failed publication review.');
    for (const email of customerEmails) await requestHubLogin(appPool,{tenantId:t,email});
    return {tenantId:t,hqId:hq,westId:west,formToken:form.token,jobId:job.id,installId:install.id,techId:tech,truckId:truck.id,
      filterId:filter.id,home,plaza,projectId:project.id,commercialId:commercial.id,day,drawId:draw.id,offerId:offer.id,paidId:paid.id};
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
    await server.close();
    await Promise.all([admin.end(),appPool.end(),worker.end(),identityPool.end()]);
  }
}
if (import.meta.filename === resolve(process.argv[1] ?? '')) {
  const demo = await seedDemo();
  console.log('Northstar workspace ' + demo.tenantId + '\nFranchise HQ ' + demo.hqId);
}
