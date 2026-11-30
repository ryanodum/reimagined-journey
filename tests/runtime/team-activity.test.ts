import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID as id} from 'node:crypto';
import {Pool} from 'pg';
import {buildServer} from '../../services/api/src/server.ts';
import {hashPassword} from '../../packages/domains/src/identity.ts';
test('Account activity and record history apply real record, role, preference and pricing scopes before limiting results',async t=>{
 const fixture=new Pool({connectionString:process.env.FSM_TEST_DATABASE_URL}),pool=new Pool({connectionString:process.env.FSM_DATABASE_URL}),identity=new Pool({connectionString:process.env.FSM_IDENTITY_DATABASE_URL}),app=await buildServer({appPool:pool,identityPool:identity});const base=await app.listen({port:0,host:'127.0.0.1'});t.after(async()=>{await app.close();await Promise.all([fixture.end(),pool.end(),identity.end()]);});
 const tenant=id(),other=id(),password='test-'+id(),hash=await hashPassword(password),members:Record<string,{token:string;id:string}>={};
 for(const key of [tenant,other]){
  await fixture.query("INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'History test','US','USD')",[key]);
  await fixture.query("INSERT INTO subscriptions(tenant_id,plan,included_seats,extra_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,0,'paid','annual_prepaid',tstzrange(now()-interval '1 day',null,'[)'),39900)",[key]);
 }
 for(const [name,w,role] of [['owner',tenant,'owner'],['field',tenant,'field_crew'],['foreign',other,'owner']]){
  const ident=id(),member=id(),email=ident+'@activity.test';await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)',[ident,email,hash]);
  await fixture.query("INSERT INTO members(tenant_id,id,identity_id,role_key,display_name,state) VALUES($1,$2,$3,$4,$4,'active')",[w,member,ident,role]);
  const r=await fetch(base+'/v1/session/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({tenantId:w,email,password})});assert.equal(r.status,200);members[name]={id:member,token:(await r.json()).accessToken};
 }
 const graph=async(query:string,variables:Record<string,unknown>,name='owner',deny=false)=>{
  const r=await fetch(base+'/api/graphql/2026-11-01',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+members[name].token},body:JSON.stringify({query,variables})});assert.equal(r.status,200);const data=await r.json();if(deny){assert.ok(data.errors?.length,query);return null;}assert.equal(data.errors,undefined,JSON.stringify(data.errors));return Object.values(data.data)[0] as any;
 };
 const client=id(),hidden=id();for(const [ref,owner] of [[client,members.field.id],[hidden,members.owner.id]])await fixture.query("INSERT INTO clients(tenant_id,id,kind,display_name,lifecycle,converted_at,created_by) VALUES($1,$2,'company','Service customer','client',now(),$3)",[tenant,ref,owner]);
 const inquiry=async(ref:string,summary:string)=>graph('mutation($i:RecordInquiryInput!){recordInquiry(input:$i){id}}',{i:{commandId:id(),clientId:ref,summary}});
 const visible=await inquiry(client,'Visible visit'),secret=await inquiry(hidden,'Restricted request');
 await fixture.query("INSERT INTO member_permissions(tenant_id,member_id,capability,action,scope,effect,changed_by) VALUES($1,$2,'requests','read','own','allow',$3) ON CONFLICT(tenant_id,member_id,capability,action) DO UPDATE SET scope='own',effect='allow'",[tenant,members.field.id,members.owner.id]);
 const fields='id label actor objectId eventType changes{field from to}';
 const history=(type:string,ref:string,who='owner',forbidden=false)=>graph('query($t:String!,$i:ID!){recordHistory(type:$t,id:$i){'+fields+'}}',{t:type,i:ref},who,forbidden);
 assert.ok((await history('request',visible.id,'field')).some((e:any)=>e.actor==='owner'&&e.eventType==='request.created'));await history('request',secret.id,'field',true);await history('request',visible.id,'foreign',true);
 await fixture.query("INSERT INTO audit_events(tenant_id,actor_type,event_type,object_type,object_id,safe_diff,request_id,happened_at) SELECT $1,'worker','request.updated','request',$2,jsonb_build_object('gateway_token','secret'),gen_random_uuid(),now()-interval '2 minute'+s.n*interval '1 microsecond' FROM generate_series(1,101)s(n)",[tenant,visible.id]);
 const feed=()=>graph('{activityFeed(type:"request"){'+fields+'}}',{},'field');
 assert.equal((await feed()).length,100);assert.ok((await feed()).every((e:any)=>e.objectId===visible.id&&!e.changes.some((c:any)=>c.field==='gateway_token')));
 await graph('mutation{setActivityPreference(type:"request",visible:false){type visible}}',{},'field');assert.deepEqual(await feed(),[]);assert.ok((await history('request',visible.id,'field')).length);
 const csv=await graph('{exportActivity(type:"request")}',{});assert.match(csv,/Restricted request/);assert.doesNotMatch(await graph('{exportActivity(type:"request")}',{},'field'),/Restricted request/);
 const inv=await graph('mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}',{i:{commandId:id(),clientId:client,issuedOn:'2026-11-30',dueOn:'2026-12-31',currency:'USD',lines:[{description:'Inspection',quantity:'1',unitPriceMinor:'5000',taxable:false}]}});
 await graph('mutation($i:FinancialRecordPayment!){recordFinancialPayment(input:$i)}',{i:{commandId:id(),invoiceId:inv.id,amountMinor:'5000',method:'cash',receivedOn:'2026-11-30'}});
 const invoiceRows=await history('invoice',inv.id);assert.ok(invoiceRows.some((e:any)=>e.changes.some((c:any)=>c.field==='state'&&c.to==='paid')));
 assert.ok(invoiceRows.some((e:any)=>e.changes.some((c:any)=>c.field==='total_minor'&&c.to==='5000')));
 await history('invoice',inv.id,'field',true);
 await fixture.query("INSERT INTO member_permissions(tenant_id,member_id,capability,action,scope,effect,changed_by) VALUES($1,$2,'pricing','read','all','deny',$2)",[tenant,members.owner.id]);assert.ok((await history('invoice',inv.id)).every((e:any)=>!e.changes.some((c:any)=>c.field.endsWith('_minor'))));
 await fixture.query("UPDATE subscriptions SET plan='Core',included_seats=1,extra_seats=1 WHERE tenant_id=$1",[tenant]);
 await graph('{activityFeed{label}}',{},'owner',true);assert.ok((await history('invoice',inv.id)).length);await history('timesheet',id(),'owner',true);
});
