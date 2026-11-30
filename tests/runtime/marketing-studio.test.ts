import assert from 'node:assert/strict';import {it} from 'node:test';import {createHash,randomBytes,randomUUID} from 'node:crypto';import {Pool} from 'pg';
import {buildServer} from '../../services/api/src/server.ts';import {drainMarketing} from '../../services/worker/src/marketing.ts';
import {quoteBrandSnapshot} from '../../packages/domains/src/quote-brand.ts';import {RemoteSocialProvider} from '../../packages/connectors/src/social-publishing.ts';
const id=randomUUID;
it('Marketing brand, social consent, scoped publication, selective draft refresh and quarterly calendar share one workspace',async()=>{
 const t=id(),m=id(),identity=id(),session=id(),secret='fs1.'+t+'.'+randomBytes(32).toString('base64url'),fixture=new Pool({connectionString:process.env.FSM_TEST_DATABASE_URL}),app=new Pool({connectionString:process.env.FSM_DATABASE_URL}),auth=new Pool({connectionString:process.env.FSM_IDENTITY_DATABASE_URL}),worker=new Pool({connectionString:process.env.FSM_WORKER_DATABASE_URL??process.env.FSM_TEST_DATABASE_URL});
 const server=await buildServer({appPool:app,identityPool:auth}),asOf='2027-03-01T10:00:00Z';
 async function req(query:string,variables:object={}){return (await server.inject({method:'POST',url:'/api/graphql/2026-11-01',headers:{authorization:'Bearer '+secret},payload:{query,variables}})).json();}
 async function gql<T>(query:string,variables:object={}):Promise<T>{const r=await req(query,variables);assert.equal(r.errors,undefined,JSON.stringify(r.errors));return r.data;}
 async function mut(name:string,type:string,input:object){return (await gql<Record<string,{id:string;revision:number;count:number}>>('mutation($i:'+type+'!){'+name+'(input:$i){id revision count}}',{i:{commandId:id(),...input}}))[name];}
 try{
 await fixture.query("INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Garden business','US','USD','UTC')",[t]);
 await fixture.query("INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Core',1,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),4000)",[t]);
 await fixture.query('INSERT INTO identities(id,email) VALUES($1,$2)',[identity,m+'@example.test']);
 await fixture.query("INSERT INTO members(tenant_id,id,identity_id,display_name,state,role_key) VALUES($1,$2,$3,'Studio owner','active','owner')",[t,m,identity]);
 await fixture.query("INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,access_digest,device_ref,generation,authenticated_at,expires_at) VALUES($1,$2,$3,gen_random_bytes(32),$4,'studio',1,now(),now()+interval '1 day')",[t,session,m,createHash('sha256').update(secret).digest()]);
 await fixture.query('INSERT INTO retention_sim_clock(tenant_id,as_of) VALUES($1,$2)',[t,asOf]);
 assert.equal((await req('query{marketingBrand{voice}}')).errors[0].extensions.code,'FORBIDDEN');
 await fixture.query("INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount) VALUES($1,'marketing_suite',tstzrange(now()-interval '1 day',NULL,'[)'),9900)",[t]);
 const brand={expectedRevision:0,primary:'#214C47',accent:'#C39A68',voice:'professional',instructions:'Plain language',emojiChannels:[],refreshDrafts:false};
 await mut('saveMarketingBrand','MarketingBrandInput',brand);
 const quote=await quoteBrandSnapshot(fixture as unknown as import('pg').PoolClient,t);assert.equal(quote.headerColor,brand.primary);
 assert.equal((await fixture.query('SELECT brand_accent FROM portal_settings WHERE tenant_id=$1',[t])).rows[0].brand_accent,brand.accent);
 const v=(await gql<{marketingVoices:{voice:string;body:string}[]}>('query{marketingVoices(channel:"facebook",idea:"Spring inspections"){voice body}}')).marketingVoices;assert.equal(v.length,3);assert.equal(new Set(v.map(r=>r.body)).size,3);
 for(const driver of ['meta','google']){
  const begin=await gql<{startSocialConsent:{url:string}}>('mutation($d:String!){startSocialConsent(driver:$d){url}}',{d:driver}),state=new URL(begin.startSocialConsent.url).searchParams.get('state');
  const input={state,simulate:true};const complete='mutation($i:SocialConsentInput!){finishSocialConsent(input:$i){id count}}';
  assert.equal((await gql<{finishSocialConsent:{count:number}}>(complete,{i:input})).finishSocialConsent.count,driver==='meta'?2:1);assert.ok((await req(complete,{i:input})).errors);
 }
 const accounts=(await gql<{publishingAccounts:{id:string;channel:string}[]}>('query{publishingAccounts{id channel}}')).publishingAccounts,fb=accounts.find(a=>a.channel==='facebook')!,google=accounts.find(a=>a.channel==='google_business')!,ig=accounts.find(a=>a.channel==='instagram')!;
 await mut('generateSocialPosts','SocialGenerateInput',{accountIds:[fb.id,google.id],prompt:'Spring inspections',email:true});
 const posts=async()=>(await gql<{publishingPosts:{id:string;revision:number;body:string;status:string;channel:string;providerRef:string}[]}>('query{publishingPosts{ id revision body status channel providerRef }}')).publishingPosts;
 const drafts=await posts(),a=drafts.find(p=>p.channel==='facebook')!,b=drafts.find(p=>p.channel==='google_business')!;
 await mut('scheduleSocialPost','ScheduleSocialInput',{id:a.id,expectedRevision:a.revision,cancel:false});
 const updated=await mut('saveMarketingBrand','MarketingBrandInput',{...brand,expectedRevision:1,voice:'friendly',emojiChannels:['google_business'],refreshDrafts:true});
 assert.equal(updated.count,2);
 for(let n=0;n<6;n++)await drainMarketing(worker,t);
 const after=await posts(),sent=after.find(p=>p.id===a.id)!,rewritten=after.find(p=>p.id===b.id)!;
 assert.equal(sent.body,a.body);assert.equal(sent.status,'sent');assert.ok(sent.providerRef.startsWith('local/facebook/'));assert.equal(rewritten.status,'draft');assert.ok(rewritten.body.includes('✨'));assert.ok(rewritten.body.includes('Hello from our team'));
 const igDraft=await mut('saveSocialPost','SocialDraftInput',{expectedRevision:0,accountId:ig.id,body:'Site photo',photos:[],approvePhotoUsage:false});assert.ok((await req('mutation($i:ScheduleSocialInput!){scheduleSocialPost(input:$i){id}}',{i:{id:igDraft.id,commandId:id(),expectedRevision:1,cancel:false}})).errors);
 const line=await mut('saveMarketingLine','MarketingFocusInput',{expectedRevision:0,name:'Garden maintenance',emailFrequency:'reduced',socialFrequency:'increased',priorityIds:[]});
 const planned=await mut('generateMarketingCalendar','MarketingQuarterInput',{lineId:line.id,quarter:'2027-04-01',idea:'Garden cleanup'});assert.equal(planned.count,7);
 const calendar=async()=>(await gql<{marketingCalendar:{id:string;revision:number;dueAt:string;channel:string;status:string;postId:string}[]}>('query{marketingCalendar(quarter:"2027-04-01"){id revision dueAt channel status postId}}')).marketingCalendar;
 const activity=(await calendar()).find(x=>x.channel==='facebook')!;
 const changed=await mut('changeMarketingActivity','MarketingActivityInput',{id:activity.id,expectedRevision:activity.revision,action:'update',body:'A seasonal garden check',dueAt:'2027-05-12T10:00:00Z'});
 const saved=await mut('changeMarketingActivity','MarketingActivityInput',{id:activity.id,expectedRevision:changed.revision,action:'approve',accountId:fb.id});assert.equal(saved.revision,3);
 await fixture.query("UPDATE retention_sim_clock SET as_of='2027-05-12T10:00:01Z' WHERE tenant_id=$1",[t]);await drainMarketing(worker,t);assert.equal((await calendar()).find(x=>x.id===activity.id)?.status,'published');
 await gql('mutation($id:ID!){disconnectSocial(id:$id){id}}',{id:fb.id});assert.equal((await gql<{publishingAccounts:{id:string}[]}>('query{publishingAccounts{id}}')).publishingAccounts.some(x=>x.id===fb.id),false);
 }finally{await server.close();await Promise.all([app.end(),auth.end(),fixture.end(),worker.end()]);}
});
it('Production Meta publishing uses an authorized page feed, and preserves the composite post receipt',async test=>{
 const restore=process.env.FSM_META_GRAPH_VERSION;process.env.FSM_META_GRAPH_VERSION='v23.0';const seen:string[]=[];
 test.mock.method(globalThis,'fetch',async(url:string,i:RequestInit)=>{seen.push(url);assert.equal(new Headers(i.headers).get('authorization'),'Bearer sample-page-token');assert.equal(new URLSearchParams(String(i.body)).get('message'),'Service update');return Response.json({id:'123_456'});});
 try{const ref=await new RemoteSocialProvider().publish({} as import('pg').PoolClient,{tenantId:'x',id:'y',channel:'facebook',objectId:'123',body:'Service update',photos:[]},{channel:'facebook',objectId:'123',name:'Page',access:'sample-page-token'});assert.equal(ref,'123_456');assert.deepEqual(seen,['https://graph.facebook.com/v23.0/123/feed']);}finally{if(restore)process.env.FSM_META_GRAPH_VERSION=restore;else delete process.env.FSM_META_GRAPH_VERSION;}
});
