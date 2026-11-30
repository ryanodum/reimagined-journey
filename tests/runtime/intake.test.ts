import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {after,before,describe,it} from 'node:test';
import {Pool,type PoolClient} from 'pg';
import {readBrandLogo} from '../../packages/domains/src/brand-logo.ts';
import {currentReferralForm} from '../../packages/domains/src/referrals.ts';
import {getPublishedForm,publishIntakeForm,submitIntake,reviewIntakeRequest,convertIntakeRequest,listIntakeRequests,
  readIntakePhoto,getIntakeRequest,recordInquiry,IntakeError,type PublishFormInput,type SubmissionInput} from '../../packages/domains/src/intake.ts';

describe('Versioned intake from publication to reviewed work',()=>{
 const t=randomUUID(),memberId=randomUUID(),sessionId=randomUUID(),actor={tenantId:t,memberId,sessionId};
 const q1=randomUUID(),q2=randomUUID(),q3=randomUUID(),existing=randomUUID();
 const image='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNgYPgPAAEDAQBdlO9aAAAAAElFTkSuQmCC';
 let app:Pool,fixture:Pool,link:{formId:string;version:number;token:string},requestId:string;
 const form:PublishFormInput={commandId:randomUUID(),name:'Exterior service',slug:'exterior-service',bookingType:'request',approvalRequired:true,
  timezone:'America/New_York',accentColor:'#246AB2',isDefault:true,pages:[
   {heading:'Property',questions:[{id:q1,label:'Surface',kind:'multiple',required:true,choices:['Stone','Wood']},{id:q2,label:'Area',kind:'area'}]},
   {heading:'Condition',questions:[{id:q3,label:'Photo',kind:'images',required:true}]}],
  serviceArea:{type:'Polygon',coordinates:[[[0,0],[1,0],[1,1],[0,1],[0,0]]]}};
 const submission:SubmissionInput={submissionKey:randomUUID(),version:1,name:'A customer',email:'known@example.test',summary:'Wash the stone.',
  address:{line:'1 Main St',city:'Sample',country:'US',latitude:.5,longitude:.5},answers:{[q1]:['Stone'],[q2]:{value:120,unit:'sqft'}},
  utm:{source:'spring',campaign:'exterior',medium:'email',term:'stone',content:'clean'},photos:[{questionId:q3,name:'before.png',mimeType:'image/png',base64:image}]};
 async function tx<T>(fn:(db:PoolClient)=>Promise<T>):Promise<T>{
   const db=await app.connect();
   try{await db.query('BEGIN');await db.query("SELECT set_config('fsm.tenant_id',$1,true)",[t]);const result=await fn(db);await db.query('COMMIT');return result;}
   catch(e){await db.query('ROLLBACK');throw e;}finally{db.release();}
 }
 function code(k:string){return (e:unknown)=>e instanceof IntakeError && e.code===k;}
 before(async()=>{
   app=new Pool({connectionString:process.env.FSM_DATABASE_URL});fixture=new Pool({connectionString:process.env.FSM_TEST_DATABASE_URL});
   const identity=randomUUID(),contact=randomUUID();
   await fixture.query("INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Service Business','US','USD')",[t]);
   await fixture.query('INSERT INTO identities(id,email) VALUES($1,$2)',[identity,identity+'@example.test']);
   await fixture.query("INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Owner','owner','active')",[t,memberId,identity]);
   await fixture.query(`INSERT INTO access_sessions(tenant_id,id,member_id,access_digest,device_ref,generation,authenticated_at,expires_at)
     VALUES($1,$2,$3,$4,'dev',1,now(),now()+interval '2 hours')`,[t,sessionId,memberId,randomBytes(32)]);
   await fixture.query(`INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
     VALUES($1,'Core',1,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL),4900)`,[t]);
   await fixture.query("INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,'Existing profile','person')",[t,existing]);
   await fixture.query("INSERT INTO contacts(tenant_id,id,client_id,display_name) VALUES($1,$2,$3,'Existing profile')",[t,contact,existing]);
   await fixture.query("INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,verified_at) VALUES($1,$2,'email','known@example.test',now())",[t,contact]);
 });
 after(async()=>{await Promise.all([app?.end(),fixture?.end()]);});
 it('publishes immutable question order, branding and default link only for active authorized accounts',async()=>{
   await assert.rejects(tx(db=>publishIntakeForm(db,{...actor,sessionId:randomUUID()},form)),code('FORBIDDEN'));
   link=await tx(db=>publishIntakeForm(db,actor,form));
   assert.deepEqual(await tx(db=>publishIntakeForm(db,actor,form)),link);
   const publicForm=await getPublishedForm(app,link.token);
   assert.equal(publicForm.businessName,'Service Business');assert.equal(publicForm.accentColor,'#246AB2');
   assert.deepEqual(publicForm.pages.map(p=>p.heading),['Property','Condition']);assert.equal('tenantId' in publicForm,false);
   await assert.rejects(getPublishedForm(app,'a'.repeat(64)),code('NOT_FOUND'));
 });
 it('normalizes and isolates form logos, retains them across edits and supports explicit removal',async()=>{
   const args={...form,commandId:randomUUID(),slug:'logo-test',isDefault:false,pages:[{heading:'Details',questions:[]}],logoUpload:image};
   const created=await tx(db=>publishIntakeForm(db,actor,args));
   const branded=await getPublishedForm(app,created.token);
   assert(branded.logoAssetId);
   const png=await tx(db=>readBrandLogo(db,t,branded.logoAssetId!));
   assert.ok(png&&png.subarray(1,4).toString()==='PNG');
   assert.equal(await tx(db=>readBrandLogo(db,randomUUID(),branded.logoAssetId!)),null);
   const {logoUpload:_,...unchanged}=args;
   await tx(db=>publishIntakeForm(db,actor,{...unchanged,commandId:randomUUID(),formId:created.formId,expectedVersion:1}));
   assert.equal((await getPublishedForm(app,created.token)).logoAssetId,branded.logoAssetId);
   await assert.rejects(tx(db=>publishIntakeForm(db,actor,{...args,formId:created.formId,commandId:randomUUID(),expectedVersion:2,logoUpload:'YWJj'})),code('INVALID_INPUT'));
   await tx(db=>publishIntakeForm(db,actor,{...args,formId:created.formId,commandId:randomUUID(),expectedVersion:2,logoUpload:null}));
   assert.equal((await getPublishedForm(app,created.token)).logoAssetId,null);
 });
 it('atomically rejects out-of-area requests and invalid choices, sizes and missing photos',async()=>{
   await assert.rejects(submitIntake(app,link.token,{...submission,address:{...submission.address,latitude:2}}),code('OUTSIDE_AREA'));
   await assert.rejects(submitIntake(app,link.token,{...submission,answers:{[q1]:['Glass']}}),code('INVALID_INPUT'));
   await assert.rejects(submitIntake(app,link.token,{...submission,photos:[]}),code('INVALID_INPUT'));
   await assert.rejects(submitIntake(app,link.token,{...submission,photos:Array(11).fill(submission.photos![0])}),code('INVALID_INPUT'));
   await assert.rejects(submitIntake(app,link.token,{...submission,photos:[{...submission.photos![0]!,base64:'b3BhcXVl'}]}),code('INVALID_INPUT'));
   assert.equal((await fixture.query('SELECT FROM requests WHERE tenant_id=$1',[t])).rowCount,0);
 });
 it('replays one submission from concurrent clients, persists image bytes and UTM without auto-linking unverified contacts',async()=>{
   const [a,b]=await Promise.all([submitIntake(app,link.token,submission),submitIntake(app,link.token,submission)]);
   assert.deepEqual(a,b);requestId=a.requestId;
   assert.deepEqual(Object.keys(a).sort(),['receiptToken','requestId','status']);
   await assert.rejects(submitIntake(app,link.token,{...submission,summary:'changed'}),code('CONFLICT'));
   const detail=await tx(db=>getIntakeRequest(db,actor,requestId));assert.deepEqual(detail.duplicateCandidateIds,[existing]);assert.notEqual(detail.clientId,existing);
   assert.deepEqual(detail.answers,submission.answers);assert.equal(detail.uploads[0].name,'before.png');
   const photo=await tx(db=>readIntakePhoto(db,actor,requestId,detail.uploads[0].assetId));
   assert.deepEqual(photo.bytes,Buffer.from(image,'base64'));
   assert.equal((await fixture.query('SELECT utm_content FROM client_attributions WHERE tenant_id=$1 AND client_id=$2',[t,detail.clientId])).rows[0].utm_content,'clean');
   assert.equal((await fixture.query("SELECT FROM outbox_events WHERE tenant_id=$1 AND topic='request.submitted'",[t])).rowCount,1);
 });
 it('matches only after staff review, carries the request into one draft quote and supports independent staff inquiries',async()=>{
   const review=await tx(db=>reviewIntakeRequest(db,actor,{requestId,candidateClientId:existing,action:'approve'}));assert.equal(review.status,'assessed');
   const q=await tx(db=>convertIntakeRequest(db,actor,{requestId,target:'quote'}));
   assert.deepEqual(await tx(db=>convertIntakeRequest(db,actor,{requestId,target:'quote'})),q);
   assert.equal((await fixture.query('SELECT client_id FROM quotes WHERE tenant_id=$1 AND id=$2',[t,q.targetId])).rows[0].client_id,existing);
   const matched=await tx(db=>getIntakeRequest(db,actor,requestId));
   assert.equal(matched.uploads.length,1);assert.equal(matched.clientId,existing);
   const i={commandId:randomUUID(),clientId:existing,propertyId:matched.propertyId!,summary:'Phone request'};
   assert.deepEqual(await tx(db=>recordInquiry(db,actor,i)),await tx(db=>recordInquiry(db,actor,i)));
   assert.equal((await tx(db=>listIntakeRequests(db,actor))).length,2);
 });
 it('republishes one stable link, prevents stale edits and replays completed submissions across revisions',async()=>{
   const next=await tx(db=>publishIntakeForm(db,actor,{...form,formId:link.formId,expectedVersion:1,commandId:randomUUID(),pages:[{heading:'New page',questions:[]}]}));
   assert.equal(next.token,link.token);assert.equal(next.version,2);
   await assert.rejects(tx(db=>publishIntakeForm(db,actor,{...form,formId:link.formId,expectedVersion:1,commandId:randomUUID()})),code('CONFLICT'));
   await assert.rejects(submitIntake(app,link.token,{...submission,submissionKey:randomUUID()}),code('CONFLICT'));
   assert.equal((await submitIntake(app,link.token,submission)).requestId,requestId);
   assert.equal((await getPublishedForm(app,link.token)).pages[0]!.questions.length,0);
   assert.equal((await fixture.query('SELECT FROM booking_form_versions WHERE tenant_id=$1 AND form_id=$2',[t,link.formId])).rowCount,2);
 });
 it('keeps a shared referral current through default-form changes and honors the account switch',async()=>{
   const code='stable-customer-referral';
   await fixture.query("INSERT INTO portal_settings(tenant_id,public_business_name,show_referrals) VALUES($1,'Booking Co',true)",[t]);
   const r=await fixture.query('INSERT INTO hub_referral_links(tenant_id,client_id,opaque_code) VALUES($1,$2,$3) RETURNING id',[t,existing,code]);
   assert.equal(await currentReferralForm(app,t,code),link.token);
   assert.equal(await currentReferralForm(app,randomUUID(),code),null);
   const next=await tx(db=>publishIntakeForm(db,actor,{...form,slug:'default-now',formId:undefined,commandId:randomUUID(),
     pages:[{heading:'Details',questions:[]}],isDefault:true}));
   assert.equal(await currentReferralForm(app,t,code),next.token);
   const data={...submission,version:1,submissionKey:randomUUID(),referralCode:code,answers:{},photos:[]};
   const receipt=await submitIntake(app,next.token,data);
   const row=await fixture.query('SELECT referral_link_id FROM requests WHERE tenant_id=$1 AND id=$2',[t,receipt.requestId]);
   assert.equal(row.rows[0].referral_link_id,r.rows[0].id);
   await fixture.query('UPDATE portal_settings SET show_referrals=false WHERE tenant_id=$1',[t]);
   assert.equal(await currentReferralForm(app,t,code),null);
   await assert.rejects(submitIntake(app,next.token,{...data,submissionKey:randomUUID()}),e=>e instanceof IntakeError && e.code==='INVALID_INPUT');
 });
});
