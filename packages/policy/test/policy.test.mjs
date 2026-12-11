import assert from 'node:assert/strict';
import {test} from 'node:test';
import {authorize, authorizeNamed, commercialFacts, grantedScope} from '../src/index.ts';
import authorization from '../../../architecture/authorization.json' with {type:'json'};
import entitlements from '../../../architecture/entitlements.json' with {type:'json'};

const at='2026-11-29T18:00:00Z', startsAt='2026-11-23T00:00:00Z', endsAt='2026-12-03T00:00:00Z';
const grant=(resource,action,scope='all',effect='allow',source='preset')=>({resource,action,scope,effect,source});
const makeCtx=(overrides={})=>({asOf:at,transport:'tls',
  account:{id:'tenant',access:'open',country:'US',channel:'direct',subscription:{plan:'Core',status:'paid',startsAt,endsAt},addons:[]},
  principal:{id:'operator',memberId:'operator',kind:'member',tenantId:'tenant',active:true,expiresAt:endsAt,role:'owner'},
  grants:[grant('clients','read')], ...overrides});
const target={id:'target',tenantId:'tenant',memberIds:['operator'],customerId:'customer',
  fields:{displayName:'client','price.total':'price','cost.unit':'cost','gateway.token':'credential'}};
const read=(id='OPS001',overrides={})=>({featureId:id,surface:'api',operation:'read',target,...overrides});
const write=(id,overrides={})=>({featureId:id,surface:'api',operation:'write',target,...overrides});
const transition={expected:'r3',current:'r3',permitted:true};

test('all manifest feature ids have commercial and execution contracts; arbitrary feature is denied',()=>{
  assert.equal(Object.keys(authorization.bindings).length,448);
  assert.deepEqual(Object.keys(authorization.bindings).sort(),Object.keys(entitlements.features).sort());
  assert.deepEqual(authorize(makeCtx(),read('__proto__')),{allowed:false,reason:'unknown_feature'});
});

test('CRM directory checks role scope, active tenant and session, then permits only authorized leaf fields',()=>{
  const ctx=makeCtx();
  const req=read('OPS001',{requestedFields:['displayName','price.total','cost.unit','gateway.token','unknown']});
  let d=authorize(ctx,req);
  assert.equal(d.allowed,true); assert.deepEqual(d.fields,['displayName']);
  assert.deepEqual(d.filter.tenantId,'tenant');
  ctx.grants.push(grant('pricing','read')); d=authorize(ctx,req);
  assert.deepEqual(d.fields,['displayName','price.total']);
  ctx.grants.push(grant('clients','read','assigned','allow','override'));
  assert.equal(authorize(ctx,read('OPS001',{target:{...target,memberIds:['other']}})).allowed,false);
  assert.equal(authorize(ctx,read('OPS001',{target:{...target,tenantId:'other'}})).allowed,false);
  ctx.grants.push(grant('clients','read','own','deny','override'));assert.equal(authorize(ctx,req).allowed,false);
  assert.equal(authorize(makeCtx({asOf:endsAt}),req).allowed,false);
});

test('list decisions return restricted SQL scope and suppress scoped price fields across aggregate queries',()=>{
  const ctx=makeCtx({grants:[grant('clients','read','assigned'),grant('pricing','read','own')]});
  const d=authorize(ctx,read('OPS001',{target:{...target,collection:true},requestedFields:['displayName','price.total']}));
  assert.equal(d.allowed,true);assert.equal(d.filter.scope,'assigned');assert.deepEqual(d.fields,['displayName']);
});

test('same staff membership cannot impersonate workers, AI, admin or a portal preview',()=>{
  const ctx=makeCtx();ctx.principal.role='field_crew';ctx.grants.push(grant('team','configure'));
  assert.equal(authorize(ctx,write('OPS122')).allowed,false);
  assert.equal(authorize(ctx,read('OPS001',{surface:'worker'})).allowed,false);
  assert.equal(authorize(ctx,read('OPS001',{surface:'ai_tool'})).allowed,false);
  const preview=makeCtx({principal:{...ctx.principal,kind:'portal_preview',customerId:'customer',featureScopes:['CC-003','FIN-009']}});
  preview.grants=[grant('portal','read'),grant('quotes','approve')];
  const owned={...target,clientVisible:true,showCustomerPrice:true};
  assert.deepEqual(authorize(preview,read('CC-003',{target:owned,requestedFields:['displayName','price.total','cost.unit']})).fields,['displayName','price.total']);
  assert.equal(authorize(preview,write('FIN-009',{target:owned})).allowed,false);
  assert.equal(authorize(preview,read('FIN-009',{target:owned})).allowed,false);
  assert.equal(authorize(preview,read('CC-003',{target:{...owned,customerId:'other'}})).allowed,false);
});

test('team administration requires live admin, effective team grant, allowed inputs and current revision',()=>{
  const ctx=makeCtx({grants:[grant('team','configure')],evidence:{transition}});
  const req=write('OPS122',{target:{...target,allowedInputs:['role']},inputFields:['role']});
  assert.equal(authorize(ctx,req).allowed,true);
  assert.equal(authorize(ctx,{...req,inputFields:['subscription']}).allowed,false);
  ctx.evidence.transition={...transition,current:'r4'}; assert.equal(authorize(ctx,req).allowed,false);
  ctx.principal.role='manager';assert.equal(authorize(ctx,req).allowed,false);
});

test('seat contract, trial dates, region, add-on windows and channel determine commercial facts',()=>{
  const ctx=makeCtx();const req=read();
  ctx.account.addons=[{name:'marketing_suite',startsAt,endsAt},{name:'bookkeeping',startsAt,endsAt},{name:'receptionist',startsAt,endsAt}];
  let f=commercialFacts(ctx,req);
  assert.ok(f.has('offer.marketing_suite')&&f.has('offer.bookkeeping')&&f.has('offer.receptionist'));
  assert.equal(f.has('plan.grow_or_above'),false);
  ctx.account.channel='distribution';assert.equal(commercialFacts(ctx,req).has('offer.bookkeeping'),false);
  ctx.account.country='AU';assert.equal(commercialFacts(ctx,req).has('offer.marketing_suite'),false);
  ctx.account.country='US';ctx.account.subscription={plan:'Grow',status:'trial',startsAt,endsAt};
  f=commercialFacts(ctx,req);assert.ok(f.has('plan.grow_or_above'));assert.equal(f.has('offer.receptionist'),false);
  ctx.account.subscription.endsAt='2027-01-01T00:00:00Z';assert.equal(commercialFacts(ctx,req).size,0);
  ctx.account.subscription={plan:'Custom',status:'paid',startsAt,endsAt,customAgreement:{signed:true,basePlan:'Plus',seats:16}};
  ctx.account.addons=[];f=commercialFacts(ctx,req);assert.ok(f.has('plan.plus'));assert.equal(f.has('offer.bookkeeping'),false);
  ctx.account.subscription.customAgreement.signed=false;assert.equal(commercialFacts(ctx,req).size,0);
});

test('human inbox requires verified human sender and Grow, independent of agent-only Core subscription',()=>{
  const ctx=makeCtx({grants:[grant('comms','read')],evidence:{humanBoundNumber:true}});
  ctx.account.addons=[{name:'receptionist',startsAt,endsAt}];
  assert.equal(authorize(ctx,read('AP-100')).allowed,false);
  ctx.account.subscription.plan='Grow';assert.equal(authorize(ctx,read('AP-100')).allowed,true);
  ctx.evidence.humanBoundNumber=false;assert.equal(authorize(ctx,read('AP-100')).allowed,false);
});

test('non-admin Pipeline prerequisites are intersected with the current assignment and all required scopes',()=>{
  const ctx=makeCtx({grants:[grant('pipeline','read')]});
  ctx.principal.role='manager';ctx.account.addons=[{name:'sales_pipeline',startsAt,endsAt}];
  const req=read('AP-059');assert.equal(authorize(ctx,req).allowed,false);
  for (const g of authorization.bindings['AP-059'].additionalGrants)ctx.grants.push(grant(g.resource,g.action));
  assert.equal(authorize(ctx,req).allowed,true);
  ctx.grants.push(grant('schedule','edit','assigned','allow','override'));assert.equal(authorize(ctx,req).allowed,false);
});

test('MCP quote creation requires allowed tool, authorizer grants and a genuine same-transaction underlying decision',()=>{
  const transaction={};
  const account=makeCtx().account;
  const authorizer=makeCtx({transaction,grants:[grant('quotes','create')],evidence:{transition}});
  const inner=authorize(authorizer,write('FIN-001'));assert.equal(inner.allowed,true);
  const mcp=makeCtx({transaction,account,
    principal:{id:'oauth:1',kind:'mcp_application',tenantId:'tenant',active:true,expiresAt:endsAt,featureScopes:['AP-090'],
      authorizer:{memberId:'operator',role:'owner',active:true,grants:authorizer.grants}},
    grants:[grant('mcp','quote_create')],evidence:{transition,tool:{name:'create_quote',mode:'create',permittedOperations:['create_quote']},
      nestedChecks:[{kind:'ai_command',decision:inner}],requiredChecks:[{kind:'ai_command',featureId:'FIN-001',targetId:'target'}]}});
  const req=write('AP-090',{surface:'ai_tool'});
  assert.equal(authorize(mcp,req).allowed,true);
  mcp.evidence.tool.mode='update';assert.equal(authorize(mcp,req).allowed,false);mcp.evidence.tool.mode='create';
  assert.equal(authorize(mcp,{...req,target:{...target,allowedInputs:['unit_cost']},inputFields:['unit_cost']}).allowed,false);
  assert.equal(authorize({...mcp,transaction:{}},req).allowed,false);
  mcp.evidence.nestedChecks[0].decision={...inner};assert.equal(authorize(mcp,req).allowed,false);
  mcp.principal.authorizer.active=false;assert.equal(authorize(mcp,req).allowed,false);
  assert.equal(authorize(mcp,write('FIN-028',{surface:'ai_tool'})).allowed,false);
});

test('grant scope resolves deny and override consistently',()=>{
  assert.equal(grantedScope([grant('jobs','read'),grant('jobs','read','own','allow','override')],'jobs','read'),'own');
  assert.equal(grantedScope([grant('jobs','read','all','deny')],'jobs','read'),undefined);
});

test('new authorizations can bind once to an approved callback before any live connection exists',()=>{
  const ctx=makeCtx({grants:[grant('mcp','authorize'),grant('accounting','configure')]});
  const pendingConnection={provider:'mcp',tenantId:'tenant',targetId:'target',memberId:'operator',expiresAt:endsAt,scopes:['search_clients']};
  ctx.evidence={transition,pendingConnection};
  assert.equal(authorize(ctx,write('AP-087')).allowed,true);
  ctx.principal.role='manager';assert.equal(authorize(ctx,write('AP-087')).allowed,false);
  ctx.principal.role='owner';ctx.account.subscription.plan='Connect';
  ctx.evidence.pendingConnection={...pendingConnection,provider:'qbo',scopes:['accounting']};
  assert.equal(authorize(ctx,write('FIN-081')).allowed,true);
  assert.equal(authorize(ctx,write('FIN-083')).allowed,false);
  ctx.evidence.pendingConnection.targetId='other';assert.equal(authorize(ctx,write('FIN-081')).allowed,false);
});

test('worker delivery requires purpose and originating event, with current recipient consent',()=>{
  const ctx=makeCtx({principal:{id:'worker',kind:'worker',tenantId:'tenant',active:true,expiresAt:endsAt,featureScopes:['CC-009']},
    grants:[grant('comms','send')],evidence:{transition,communication:{verifiedSender:true,purposeAllowed:true,optedOut:false},
      worker:{tenantId:'tenant',featureId:'CC-009',targetId:'target',eventId:'event1',initiatorActive:true,duplicate:false}}});
  const req=write('CC-009',{surface:'worker'});assert.equal(authorize(ctx,req).allowed,true);
  ctx.evidence.worker.duplicate=true;assert.equal(authorize(ctx,req).allowed,false);ctx.evidence.worker.duplicate=false;
  ctx.evidence.communication.optedOut=true;assert.equal(authorize(ctx,req).allowed,false);
});

test('report reads apply genuine scoped source decisions without requiring a write transition',()=>{
  const transaction={};
  const ctx=makeCtx({transaction,grants:[grant('reports','read'),grant('clients','read')]});
  ctx.account.subscription.plan='Plus';
  const source=authorize(ctx,read('OPS001'));
  ctx.evidence={nestedChecks:[{kind:'source',decision:source}],requiredChecks:[{kind:'source',featureId:'OPS001',targetId:'target'}]};
  assert.equal(authorize(ctx,read('OPS115')).allowed,true);
  assert.equal(authorize(ctx,write('OPS115')).allowed,false);
  assert.equal(authorize({...ctx,transaction:{}},read('OPS115')).allowed,false);
});

test('mobile voice verifies the named tool and record command, then rechecks the admin wrapper',()=>{
  const tx={};const voice=makeCtx({transaction:tx});
  voice.principal.kind='member_voice';voice.grants=[grant('quotes','create'),grant('business_ai','use')];
  const tool={name:'createQuote',mode:'create',permittedOperations:['createQuote']};
  voice.evidence={tool,transition,device:{online:true,mobile:true}};
  const inner=authorize(voice,write('FIN-001',{surface:'ai_tool'}));assert.equal(inner.allowed,true);
  const req=write('AP-083',{surface:'ai_tool'});
  assert.equal(authorize(voice,req).allowed,false);
  voice.evidence.nestedChecks=[{kind:'ai_command',decision:inner}];
  voice.evidence.requiredChecks=[{kind:'ai_command',featureId:'FIN-001',targetId:'target'}];
  assert.equal(authorize(voice,req).allowed,true);
  assert.equal(authorize({...voice,evidence:{...voice.evidence,tool:{...tool,name:'deleteInvoice'}}},write('FIN-001',{surface:'ai_tool'})).allowed,false);
});

test('named customer procedures bind feature, operation, resource grant, principal and target scope',async()=>{
  const {authorizeNamed}=await import('../src/index.ts');
  const ctx=makeCtx({grants:[grant('clients','read','assigned')],evidence:{transition}});
  assert.equal(authorizeNamed(ctx,'createClient',write('OPS001')).allowed,false);
  ctx.grants.push(grant('clients','create','all'));
  assert.equal(authorizeNamed(ctx,'createClient',write('OPS001')).allowed,true);
  assert.equal(authorizeNamed(ctx,'createClient',read('OPS001')).allowed,false);
  assert.equal(authorizeNamed(ctx,'createClient',write('OPS022')).allowed,false);
  assert.equal(authorizeNamed(ctx,'createClient',write('OPS001',{surface:'ai_tool'})).allowed,false);
  assert.equal(authorizeNamed(ctx,'editClient',write('OPS001')).allowed,false);
  ctx.grants.push(grant('clients','edit','assigned'));
  assert.equal(authorizeNamed(ctx,'editClient',write('OPS001',{target:{...target,memberIds:['other']}})).allowed,false);
  assert.equal(authorizeNamed(ctx,'leadSources',read('OPS001')).allowed,true);
  assert.equal(authorizeNamed(ctx,'intakeRequest',read('OPS022')).allowed,false);
  ctx.grants.push(grant('requests','read','assigned'));
  assert.equal(authorizeNamed(ctx,'intakeRequest',read('OPS022')).allowed,true);
  ctx.evidence={};assert.equal(authorizeNamed(ctx,'createClient',write('OPS001')).allowed,false);
  assert.equal(authorizeNamed(ctx,'__proto__',read('OPS001')).allowed,false);
});

test('customer wallet listing is scoped to the actual customer with an active processor and never available to preview',async()=>{
  const {authorizeNamed}=await import('../src/index.ts');
  const ctx=makeCtx({principal:{id:'portal-session',kind:'portal_customer',customerId:'customer',tenantId:'tenant',active:true,expiresAt:endsAt,featureScopes:['CC-006']},
    grants:[grant('wallet','manage')],evidence:{processor:{active:true,capabilities:[]}}});
  const request=read('CC-006',{target:{...target,clientVisible:true}});
  assert.equal(authorizeNamed(ctx,'listHubWallet',request).allowed,true);
  ctx.principal.kind='portal_preview';assert.equal(authorizeNamed(ctx,'listHubWallet',request).allowed,false);
  ctx.principal.kind='portal_customer';ctx.evidence.processor.active=false;assert.equal(authorizeNamed(ctx,'listHubWallet',request).allowed,false);
  assert.equal(authorizeNamed(ctx,'listHubWallet',write('CC-006')).allowed,false);
});

test('catalog and historical quote auxiliary reads enforce admin, pricing, client and import scope',async()=>{
  const {authorizeNamed}=await import('../src/index.ts');
  const ctx=makeCtx({grants:[grant('margin','read'),grant('quotes','import'),grant('quotes','create','own')]});
  assert(authorizeNamed(ctx,'pricebookCatalog',read('GAP-001')).allowed);
  assert(authorizeNamed(ctx,'quoteImportHistory',read('FIN-027')).allowed);
  assert(!authorizeNamed(ctx,'pricebookCatalog',write('GAP-001')).allowed);
  ctx.principal.role='field_crew';
  assert(!authorizeNamed(ctx,'pricebookCatalog',read('GAP-001')).allowed);
  assert(!authorizeNamed(ctx,'quoteImportHistory',read('FIN-027')).allowed);
  assert(!authorizeNamed(ctx,'quoteCatalogChoices',read('FIN-001')).allowed);
  assert(authorizeNamed(ctx,'quoteCatalogChoices',read('FIN-001',{target:{...target,ownerId:'operator'}})).allowed);
});

for (const [plan, status, allowed] of [
  ['Solo', 'trial', true], ['Crew', 'trial', true], ['Grow', 'trial', false],
  ['Solo', 'paid', true], ['Crew', 'paid', true],
]) {
  test(`${plan} ${status} owner ${allowed ? 'can' : 'cannot'} read and edit the Pricebook`, () => {
    const ctx = makeCtx({grants: [grant('margin', 'read'), grant('margin', 'edit')], evidence: {transition}});
    ctx.account.subscription = {plan, status, startsAt, endsAt: status === 'trial' ? '2026-12-07T00:00:00Z' : null};
    assert.equal(authorizeNamed(ctx, 'pricebookCatalog', read('GAP-001')).allowed, allowed);
    assert.equal(authorizeNamed(ctx, 'pricebookAssemblyEditAccess', read('GAP-001')).allowed, allowed);
    assert.equal(authorize(ctx, write('GAP-001')).allowed, allowed);
  });
}

for (const plan of ['Solo', 'Crew']) {
  test(`${plan} trial owner gets the paid subscription fact only for the Pricebook`, () => {
    const ctx = makeCtx();
    ctx.account.subscription = {plan, status: 'trial', startsAt, endsAt: '2026-12-07T00:00:00Z'};
    for (const id of Object.keys(entitlements.features)) {
      assert.equal(commercialFacts(ctx, write(id)).has('subscription.paid'), id === 'GAP-001', id);
    }
    for (const id of ['FIN-079', 'FIN-058', 'FIN-064', 'FIN-080', 'FIN-090']) {
      assert.equal(authorize(ctx, write(id)).allowed, false, id);
    }
  });
}

test('quote conversion applies job creation scope on the approved quote target', async () => {
  const { authorizeNamed } = await import('../src/index.ts');
  const ctx = makeCtx({ evidence: { transition } });
  ctx.principal.crewIds = ['active-crew'];
  const record = { ...target, ownerId: 'another', memberIds: ['operator'], crewIds: ['active-crew'] };
  function allowed(scope, target) {
    ctx.grants = [grant('jobs', 'create', scope)];
    return authorizeNamed(ctx, 'convertQuoteToJob', write('FIN-001', { target })).allowed;
  }
  assert.equal(allowed('own', record), false);
  assert.equal(allowed('own', { ...record, ownerId: 'operator' }), true);
  assert.equal(allowed('assigned', record), true);
  assert.equal(allowed('assigned', { ...record, memberIds: [] }), false);
  assert.equal(allowed('crew', { ...record, memberIds: [] }), true);
  assert.equal(allowed('crew', { ...record, memberIds: [], crewIds: ['expired-crew'] }), false);
  ctx.grants = [grant('quotes', 'create')];
  assert.equal(authorizeNamed(ctx, 'convertQuoteToJob', write('FIN-001', { target: record })).allowed, false);
});

test('a linked original-branch member change uses a named team grant without conferring Central principal rights',async()=>{
  const {authorizeNamed}=await import('../src/index.ts');
  const admin=makeCtx({grants:[grant('team','configure')],evidence:{transition}});
  const linked={...admin,account:{...admin.account,contracts:['linked_accounts']}};
  const req=write('FR-02');
  const check=ctx=>authorizeNamed(ctx,'manageOriginalSharedMember',req);
  assert.equal(check(linked).allowed,true);
  assert.equal(authorize(linked,req).allowed,false);
  assert.equal(check(admin).allowed,false);
  assert.equal(check({...linked,grants:[grant('team','configure','own')]}).allowed,false);
  assert.equal(check({...linked,principal:{...linked.principal,role:'manager'}}).allowed,false);
  assert.equal(check({...linked,grants:[grant('team','configure'),grant('team','configure','all','deny','override')]}).allowed,false);
});

for (const plan of ['Solo','Crew']) for (const status of ['trial','paid']) {
  test(plan+' '+status+' can configure and send review requests while campaigns remain gated',()=>{
    const ctx=makeCtx({
      grants:[grant('marketing','publish'),grant('marketing','configure'),grant('marketing','read')],
      evidence:{transition,communication:{purposeAllowed:true,optedOut:false,verifiedSender:true}},
    });
    ctx.account.subscription={plan,status,startsAt,endsAt};
    for (const feature of ['AP-020','AP-021']) assert.equal(authorize(ctx,write(feature)).allowed,true,feature);
    for (const feature of ['AP-011','AP-019','AP-031']) {
      assert.equal(commercialFacts(ctx,read(feature)).has('offer.marketing_suite'),false,feature);
      assert.equal(authorize(ctx,read(feature)).allowed,false,feature);
    }
  });
  test(plan+' '+status+' includes core Fieldwork features and keeps separate offers gated',()=>{
    const ctx=makeCtx();
    ctx.account.subscription={plan,status,startsAt,endsAt:status==='trial'?'2026-12-07T00:00:00Z':null};
    ctx.account.connections=[{provider:'qbo',state:'authorized',authorizerActive:true}];
    ctx.grants.push(grant('pipeline','read'),grant('memberships','read'),grant('pricing','read'),
      grant('jobs','read'),grant('reports','read'));
    const facts=commercialFacts(ctx,read());
    for (const id of ['FIN-081','OPS101','FIN-016','FIN-015','FIN-049','AP-059','OPS001','OPS105','OPS119']) {
      const offer=entitlements.features[id];
      assert(offer.anyTenancyOffer.some(branch=>branch.every(k=>facts.has(k))) && offer.requiresAll.every(k=>facts.has(k)),id);
    }
    assert(authorize(ctx,read('AP-059')).allowed);
    assert(authorizeNamed(ctx,'readMemberships',read('OPS001')).allowed);
    for (const name of ['offer.marketing_suite','offer.receptionist','offer.bookkeeping','contract.central'])
      assert.equal(facts.has(name),false,name);
    if (status==='trial') {
      ctx.account.subscription.endsAt='2026-12-07T00:00:01Z';
      assert.equal(commercialFacts(ctx,read()).size,0);
    }
  });
}
