import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Pool } from 'pg';
import { seedFieldDay } from '../../apps/mobile/tests/seed-field-day.ts';
import type { DayVisit, FieldCommandBody } from '../../packages/contracts/src/field-offline.ts';
import { FieldDayStore } from '../../packages/domains/src/field-sync-store.ts';
import { setBookableService, submitBooking } from '../../packages/domains/src/booking.ts';
import { LocalBookingRoutes } from '../../packages/domains/src/booking-routing.ts';
import { hashPassword, refreshSession } from '../../packages/domains/src/identity.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { drainFieldPush } from '../../services/worker/src/field-push.ts';

test('a prefetched visit accepts drafts and queued work through day seven without another snapshot', async t => {
  const sql = new DatabaseSync(':memory:');
  t.after(()=>sql.close());
  let today = '2026-12-01';
  const store = new FieldDayStore({
    async exec(q) {sql.exec(q);}, async run(q,...args) {sql.prepare(q).run(...args);},
    async all<T>(q:string,...args:(string|number|null)[]) {return sql.prepare(q).all(...args) as T[];},
  },{async keys(){return [];},async store(){},async remove(){}},randomUUID,()=>new Date(today+'T12:00:00Z'));
  await store.open();
  const visit: DayVisit = {id:randomUUID(),jobId:randomUUID(),title:'Return visit',clientName:'Customer',
    address:'',instructions:'',version:1,startsAt:null,endsAt:null,localDay:'2026-12-03',timezone:'UTC',
    routePosition:null,completed:false,allowNotes:true,allowTimer:true,allowComplete:true,checklists:[]};
  await store.saveSnapshot({tenantId:randomUUID(),memberId:randomUUID(),deviceId:randomUUID(),asOf:today+'T12:00:00Z',
    localDay:today,timezone:'UTC',visits:[],upcomingVisits:[visit]});
  const note = {kind:'add_note',body:'Replaced gasket',assetIds:[]} as const;
  const queue = () => store.enqueue(visit.id,{...note,assetIds:[]});
  await assert.rejects(queue);
  today='2026-12-03';
  await store.saveDraft(visit.id,'Draft');
  await queue();
  today='2026-12-10';
  await store.saveDraft(visit.id,'Prior day draft');
  await queue();
  today='2026-12-11';
  await assert.rejects(queue);
  await assert.rejects(store.saveDraft(visit.id,'Too late'));
  assert.equal((await store.queue()).length,2);
});

test('native restore retains an expired bearer offline, rotates once on reconnect, and locks on rejection', async t => {
  const vault=new Map<string,string>();
  Object.assign(globalThis,{offlineTestVault:vault,__DEV__:true});
  const stubs:Record<string,string>={
    'react-native':"export const Platform={OS:'ios'}",
    'expo-secure-store':'export const getItemAsync=k=>offlineTestVault.get(k),setItemAsync=(k,v)=>offlineTestVault.set(k,v),deleteItemAsync=k=>offlineTestVault.delete(k)',
    './upload':'export const pickAndSend=()=>{}','./locale':'export const t=x=>x,translateError=x=>x',
    '../../../packages/domains/src/field-sync-store':'export class SyncIssue extends Error{}',
  };
  const hook=registerHooks({resolve(name,ctx,next){
    if(ctx.parentURL?.includes('/apps/mobile/src/') && stubs[name])
      return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(stubs[name])};
    return next(name,ctx);
  }});
  t.after(()=>hook.deregister());
  const path='../../apps/mobile/src/transport.ts';
  const mobile=await import(path);
  const viewer={tenantId:randomUUID(),memberId:randomUUID(),roleKey:'field_crew'};
  let rotations=0, reject=false, networkFailure=false;
  const credentials=()=>({accessToken:'access'+rotations,refreshToken:'refresh'+rotations,
    expiresAt:new Date(Date.now()+3600000).toISOString(),refreshExpiresAt:new Date(Date.now()+30*86400000).toISOString()});
  t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
    if(url.endsWith('/v1/session/login')) return Response.json({...credentials(),viewer});
    if(url.endsWith('/v1/session/refresh')) {
      assert.equal(JSON.parse(String(init.body)).refreshToken,'refresh'+rotations);
      if (networkFailure) throw new TypeError('offline');
      rotations++;
      return reject ? new Response(null,{status:401}) : Response.json(credentials());
    }
    return reject ? new Response(null,{status:401}) : Response.json({ok:true});
  });
  await mobile.login(viewer.tenantId,'user','password');
  const key='com.fieldwork.fsm.access';
  const saved=JSON.parse(vault.get(key)!);
  vault.set(key,JSON.stringify({...saved,localExpiresAt:Date.now()-1000}));
  mobile.setSessionOnline(false);
  assert.deepEqual(await mobile.restore(),viewer);
  assert.equal(mobile.enforceSessionExpiry(),false);
  mobile.setSessionOnline(true);
  await Promise.all([mobile.request('/probe','GET'),mobile.request('/probe','GET')]);
  assert.equal(rotations,1);
  assert.equal(JSON.parse(vault.get(key)!).refreshToken,'refresh1');
  const scheduled: {delay: number; run: () => void}[] = [];
  const nativeTimeout = globalThis.setTimeout;
  t.mock.method(globalThis,'setTimeout',(callback:()=>void, delay:number) => {
    if ([5_000,15_000,30_000,60_000].includes(delay)) {
      scheduled.push({delay,run:callback});
      return {unref(){}};
    }
    return nativeTimeout(callback,delay);
  });
  const timeout = t.mock.method(AbortSignal,'timeout',AbortSignal.timeout);
  networkFailure=true;
  await assert.rejects(mobile.checkResponseSession(mobile.sessionGeneration(),401));
  for (const delay of [5_000,15_000,30_000,60_000]) {
    const retry=scheduled.shift();
    assert.equal(retry?.delay,delay);
    if (delay===60_000) networkFailure=false;
    retry!.run();
    await new Promise<void>(resolve=>setImmediate(resolve));
  }
  assert.equal(rotations,2);
  assert.ok(timeout.mock.calls.every(call=>call.arguments[0]===12_000));
  networkFailure=true;
  await assert.rejects(mobile.checkResponseSession(mobile.sessionGeneration(),401));
  assert.deepEqual(scheduled.map(retry=>retry.delay),[5_000]);
  networkFailure=false;
  reject=true;
  await assert.rejects(mobile.request('/probe','GET'));
  assert.equal(mobile.enforceSessionExpiry(),true);
  assert.equal(vault.has(key),false);
});

test('PG16 refresh rotation, work-day boundaries, compatible revisions and dispatch delivery', {
  skip: !process.env.FSM_TEST_DATABASE_URL,
}, async t=>{
  const db=new Pool({connectionString:process.env.FSM_TEST_DATABASE_URL});
  const appPool=new Pool({connectionString:process.env.FSM_DATABASE_URL});
  const identityPool=new Pool({connectionString:process.env.FSM_IDENTITY_DATABASE_URL});
  const api=await buildServer({appPool,identityPool});
  t.after(async()=>{await api.close();await Promise.all([db.end(),appPool.end(),identityPool.end()]);});
  const forbidden=await db.query(`SELECT role_name,col,priv FROM
    unnest(ARRAY['fsm_app_runtime','fsm_worker_runtime','fsm_identity_runtime']) role_name,
    unnest(ARRAY['refresh_digest','previous_refresh_digest','refresh_history_digests']) col,
    unnest(ARRAY['SELECT','UPDATE']) priv WHERE has_column_privilege(role_name,'access_sessions',col,priv)`);
  assert.deepEqual(forbidden.rows,[]);
  const tenant=randomUUID(), identity=randomUUID(), email=identity+'@example.test',password='Offline fixture password';
  await db.query("INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Offline','US','USD')",[tenant]);
  await db.query(`INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
    VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now(),NULL,'[)'),49900)`,[tenant]);
  await db.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)',[identity,email,await hashPassword(password)]);
  await db.query("INSERT INTO members(tenant_id,identity_id,display_name,role_key,state) VALUES($1,$2,'Technician','owner','active')",[tenant,identity]);
  const f=await seedFieldDay(db,tenant);
  let bearer='';
  const post=(url:string,payload:Record<string,unknown>)=>api.inject({method:'POST',url,payload,remoteAddress:'127.0.5.4',headers:bearer?{authorization:'Bearer '+bearer}:{}});
  const login=async()=>{
    const r=await post('/v1/session/login',{tenantId:tenant,email,password});
    assert.equal(r.statusCode,200,r.body);
    const data=r.json();
    assert.match(data.refreshToken,new RegExp('^fsr1\\.'+tenant+'\\.[a-f0-9-]{36}\\.[A-Za-z0-9_-]{43}$'));
    assert.ok(Date.parse(data.refreshExpiresAt)>Date.now()+29*86400000);
    return data;
  };
  const rotate=(refreshToken:string)=>post('/v1/session/refresh',{refreshToken});
  const me=(accessToken:string)=>api.inject({url:'/v1/me',headers:{authorization:'Bearer '+accessToken}});
  async function rotated(refreshToken:string) {
    const response=await rotate(refreshToken);
    assert.equal(response.statusCode,200,response.body);
    return response.json();
  }
  async function assertRevoked(session: {accessToken:string;refreshToken:string}) {
    assert.equal((await me(session.accessToken)).statusCode,401);
    assert.equal((await rotate(session.refreshToken)).statusCode,401);
  }
  for (const scenario of ['two rotations old','orphan in grace','second retry in grace','after grace']) {
    await t.test(scenario,async()=>{
      const a=await login(), b=await rotated(a.refreshToken);
      const sessionId=(await me(b.accessToken)).json().sessionId;
      let active=b, stale=a;
      if (scenario==='two rotations old') active=await rotated(b.refreshToken);
      if (scenario==='orphan in grace' || scenario==='second retry in grace') {
        active=await rotated(a.refreshToken);
        if (scenario==='orphan in grace') stale=b;
      }
      if (scenario==='after grace') {
        const {rows}=await db.query(`UPDATE access_sessions SET previous_refresh_until=now()-interval '1 second'
          WHERE tenant_id=$1 AND id=$2 AND previous_refresh_until=rotated_at+interval '120 seconds' RETURNING id`,[tenant,sessionId]);
        assert.equal(rows.length,1);
      }
      assert.equal((await rotate(stale.refreshToken)).statusCode,401);
      assert.ok((await db.query('SELECT revoked_at FROM access_sessions WHERE tenant_id=$1 AND id=$2',[tenant,sessionId])).rows[0].revoked_at);
      await assertRevoked(active);
    });
  }
  await t.test('random secret leaves the refresh owner active',async()=>{
    const a=await login();
    const wrong=a.refreshToken.slice(0,-43)+randomBytes(32).toString('base64url');
    assert.equal((await rotate(wrong)).statusCode,401);
    assert.equal((await me(a.accessToken)).statusCode,200);
    await rotated(a.refreshToken);
  });
  await t.test('rotation retains the most recent 128 digests',async()=>{
    const first=await login();
    let active=await refreshSession(identityPool,first.refreshToken);
    const oldestRetained=active.refreshToken;
    for (let i=0;i<128;i++) active=await refreshSession(identityPool,active.refreshToken);
    const {rows}=await db.query('SELECT cardinality(refresh_history_digests) AS count FROM access_sessions WHERE refresh_family_id=$1',[active.refreshToken.split('.')[2]]);
    assert.equal(rows[0].count,128);
    assert.equal((await rotate(first.refreshToken)).statusCode,401);
    assert.equal((await me(active.accessToken)).statusCode,200);
    assert.equal((await rotate(oldestRetained)).statusCode,401);
    await assertRevoked(active);
  });
  await t.test('three simultaneous refreshes consume grace once and revoke on reuse',async()=>{
    const a=await login();
    const concurrent=await Promise.all(Array.from({length:3},()=>rotate(a.refreshToken)));
    assert.deepEqual(concurrent.map(r=>r.statusCode).sort(),[200,200,401]);
    for (const response of concurrent.filter(r=>r.statusCode===200)) await assertRevoked(response.json());
  });
  const destination=randomUUID(), contract=randomUUID();
  await db.query("INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Linked','US','USD')",[destination]);
  await db.query("INSERT INTO members(tenant_id,identity_id,display_name,role_key,state) VALUES($1,$2,'Linked technician','admin','active')",[destination,identity]);
  await db.query(`INSERT INTO policy_grant_scopes(tenant_id,contract_ref,capability,effective_during)
    SELECT id,$2,'linked_accounts',tstzrange(now()-interval '1 day',NULL) FROM unnest($1::uuid[]) id`,[[tenant,destination],contract]);
  for (const action of ['replay source','logout at source','logout at destination']) {
    await t.test('switch preserves bearer access, caps refresh and revokes family on '+action,async()=>{
      const origin=await login();
      bearer=origin.accessToken;
      const sid=(await me(bearer)).json().sessionId;
      const {rows}=await db.query(`UPDATE access_sessions SET refresh_expires_at=now()+interval '1 hour'
        WHERE tenant_id=$1 AND id=$2 RETURNING refresh_expires_at,expires_at`,[tenant,sid]);
      const response=await post('/v1/session/switch-location',{tenantId:destination});
      assert.equal(response.statusCode,200,response.body);
      const switched=response.json();
      assert.equal(Date.parse(switched.refreshExpiresAt),rows[0].refresh_expires_at.getTime());
      assert.ok(Date.parse(switched.expiresAt)<=rows[0].expires_at.getTime());
      assert.equal((await me(origin.accessToken)).statusCode,200);
      const active=await rotated(switched.refreshToken);
      assert.equal(Date.parse(active.refreshExpiresAt),rows[0].refresh_expires_at.getTime());
      assert.equal((await me(active.accessToken)).statusCode,200);
      if (action==='replay source') assert.equal((await rotate(origin.refreshToken)).statusCode,401);
      else {
        bearer=action==='logout at source' ? origin.accessToken : active.accessToken;
        assert.equal((await post('/v1/session/logout',{})).statusCode,204);
      }
      await assertRevoked(origin);
      await assertRevoked(active);
      bearer='';
    });
  }
  bearer=(await login()).accessToken;
  const r=await post('/v1/field/snapshot',{installKey:randomUUID(),platform:'ios',locale:'en'});
  assert.equal(r.statusCode,200,r.body);
  const snapshot=r.json();
  assert.ok(snapshot.upcomingVisits.some((v:DayVisit)=>v.id===f.tomorrow.id));
  const note:FieldCommandBody={kind:'add_note',body:'Replaced gasket',assetIds:[]};
  const replay=(visitId:string,baseVersion:number,body:FieldCommandBody)=>post('/v1/field/sync',{
    visitId,deviceId:snapshot.deviceId,operationId:randomUUID(),baseVersion,body,
  });
  for (const offset of [-1,-6,-7,-8,1]) {
    const row=await db.query(`UPDATE schedule_items SET local_day=(now() AT TIME ZONE tzid)::date+$3::int,version=version+1
      WHERE tenant_id=$1 AND id=$2 RETURNING version::int`,[tenant,f.changed.item,offset]);
    const ack=await replay(f.changed.id,row.rows[0].version,note);
    if(offset < -7 || offset>0) assert.equal(ack.json().error?.code,'CONFLICT',ack.body);
    else assert.equal(ack.statusCode,200,ack.body);
  }
  const client=await db.connect();
  try {
    await client.query('BEGIN');
    await client.query("UPDATE visits SET instruction_override='Use side entrance' WHERE tenant_id=$1 AND id=$2",[tenant,f.today.id]);
    await client.query('UPDATE schedule_items SET version=version+1 WHERE tenant_id=$1 AND id=$2',[tenant,f.today.item]);
    await client.query('COMMIT');
  } finally {client.release();}
  const visit=snapshot.visits.find((v:DayVisit)=>v.id===f.today.id),timerId=randomUUID();
  for(const body of [note,{kind:'save_checklist',instanceId:f.checklist,expectedRevision:visit.checklists[0].revision,
    answers:[{questionId:f.question,value:'Good'}]}, {kind:'timer_event',action:'start',timerId,instant:new Date(Date.now()-2000).toISOString()},
    {kind:'timer_event',action:'stop',timerId,instant:new Date().toISOString()}] as FieldCommandBody[]) {
    const ack=await replay(f.today.id,visit.version,body);
    assert.equal(ack.statusCode,200,ack.body);
    assert.equal(ack.json().rebasedFromVersion,visit.version);
    assert.equal(ack.json().appliedVersion,visit.version+1);
  }
  const session=(await api.inject({url:'/v1/me',headers:{authorization:'Bearer '+bearer}})).json();
  await db.query(`INSERT INTO field_push_subscriptions(tenant_id,device_id,member_id,session_id,mode,token,enabled)
    VALUES($1,$2,$3,$4,'simulator',$5,true)`,[tenant,snapshot.deviceId,f.member,session.sessionId,randomUUID()]);
  async function change(action:string,inputType:string,input:Record<string,unknown>) {
    const result=await post('/api/graphql/2026-11-01',{query:'mutation($i:'+inputType+'!){'+action+'(input:$i){version}}',
      variables:{i:{commandId:randomUUID(),itemId:f.other.item,...input}}});
    assert.equal(result.json().errors,undefined,result.body);
    return result.json().data[action].version;
  }
  const teammateIdentity=randomUUID();
  await db.query('INSERT INTO identities(id,email) VALUES($1,$2)',[teammateIdentity,teammateIdentity+'@example.test']);
  const teammate=await db.query(`INSERT INTO members(tenant_id,identity_id,display_name,role_key,state)
    VALUES($1,$2,'Helper','field_crew','active') RETURNING id`,[tenant,teammateIdentity]);
  const teamVersion=await change('assignWorkers','DispatchAssignInput',{
    itemId:f.today.item,expectedVersion:visit.version+1,memberIds:[f.member,teammate.rows[0].id],
  });
  const teamAck=await replay(f.today.id,visit.version,note);
  assert.equal(teamAck.statusCode,200,teamAck.body);
  assert.equal(teamAck.json().appliedVersion,teamVersion);
  const assigned=await change('assignWorkers','DispatchAssignInput',{expectedVersion:1,memberIds:[f.member]});
  await change('moveScheduleItem','DispatchMoveInput',{expectedVersion:assigned,durationMinutes:90});
  assert.equal((await replay(f.other.id,assigned,note)).json().error.code,'CONFLICT');
  // Deliver this assignment before scheduling a separate one-off on the same job.
  assert.equal(await drainFieldPush(db,tenant),true);
  assert.equal(await drainFieldPush(db,tenant),true);
  const add=await post('/api/graphql/2026-11-01',{
    query:'mutation($i:AddOneOffVisitInput!){addOneOffVisit(input:$i){visits{id oneOffSlot memberIds}}}',
    variables:{i:{jobId:f.job,expectedVersion:1,requestId:randomUUID(),visit:{durationMinutes:30,memberIds:[f.member]}}},
  });
  assert.equal(add.json().errors,undefined,add.body);
  const added=add.json().data.addOneOffVisit.visits.find((v:{oneOffSlot:number})=>v.oneOffSlot===5);
  assert.deepEqual(added.memberIds,[f.member]);
  const queued=await db.query(`SELECT payload FROM outbox_events WHERE tenant_id=$1 AND topic='field_dispatch'
    AND correlation_id=$2 AND published_at IS NULL`,[tenant,added.id]);
  assert.deepEqual(queued.rows.map(r=>r.payload.deviceId),[snapshot.deviceId]);
  assert.equal(await drainFieldPush(db,tenant),true);
  assert.equal(await drainFieldPush(db,tenant),false);
  const mailbox=await db.connect();
  try {
    await mailbox.query('BEGIN');
    await mailbox.query("SELECT set_config('fsm.tenant_id',$1,true)",[tenant]);
    const delivered=await mailbox.query('SELECT payload FROM fsm.field_push_mailbox WHERE tenant_id=$1',[tenant]);
    assert.deepEqual(delivered.rows.map(r=>[r.payload.data.type,r.payload.data.visitId]).sort(),
      [['field_dispatch',f.other.id],['field_dispatch',added.id],['field_reschedule',f.other.id]].sort());
    for(const row of delivered.rows) {
      assert.equal(row.payload.channelId,'dispatch');
    }
    await mailbox.query('COMMIT');
  } finally {mailbox.release();}
  const dates=(await db.query(`SELECT (current_date+1)::text tomorrow,(current_date+10)::text later,(current_date+30)::text last`)).rows[0];
  async function jobCommand(action:string,type:string,input:object) {
    const result=await post('/api/graphql/2026-11-01',{
      query:'mutation($i:'+type+'!){'+action+'(input:$i){id version visits{id}}}',variables:{i:{requestId:randomUUID(),...input}},
    });
    assert.equal(result.json().errors,undefined,result.body);
    return result.json().data[action];
  }
  async function queuedFor(jobId:string) {
    const result=await db.query(`SELECT payload FROM outbox_events WHERE tenant_id=$1 AND topic='field_dispatch'
      AND payload->>'jobId'=$2 AND published_at IS NULL AND dead_at IS NULL`,[tenant,jobId]);
    return result.rows.map(row=>row.payload.memberId);
  }
  const jobBase={clientId:f.client,propertyId:f.property,title:'Service'};
  const recurring=await jobCommand('createJob','CreateJobInput',{...jobBase,kind:'recurring',memberIds:[f.member],
    pattern:{frequency:'DAILY',startsOn:dates.tomorrow,through:dates.last,endsOn:dates.last,localTime:'10:00',durationMinutes:30}});
  assert.equal(recurring.visits.length,30);
  assert.deepEqual(await queuedFor(recurring.id),[f.member]);
  const far=await jobCommand('createJob','CreateJobInput',{...jobBase,kind:'one_off',memberIds:[f.member],
    visits:[{day:dates.later,localTime:'16:00',durationMinutes:30},{day:dates.later,durationMinutes:30}]});
  assert.deepEqual(await queuedFor(far.id),[]);
  const team=await jobCommand('createJob','CreateJobInput',{...jobBase,kind:'one_off',
    visits:Array.from({length:4},(_,i)=>({day:dates.tomorrow,localTime:String(12+i)+':15',durationMinutes:15}))});
  assert.deepEqual(await queuedFor(team.id),[]);
  await jobCommand('reviseJob','ReviseJobInput',{jobId:team.id,expectedVersion:team.version,memberIds:[f.member]});
  assert.deepEqual(await queuedFor(team.id),[f.member]);
  await t.test('near-term public form booking reaches the worker mailbox',async()=>{
    const form=randomUUID(), requestId=randomUUID();
    await db.query(`INSERT INTO booking_forms(tenant_id,id,name,slug,booking_type,status,timezone,slot_interval_minutes,service_area)
      VALUES($1,$2,'Field booking','field','service','published','UTC',30,ST_Multi(ST_MakeEnvelope(-74,44,-73,45,4326)))`,[tenant,form]);
    await db.query("INSERT INTO booking_form_versions(tenant_id,form_id,version,definition) VALUES($1,$2,1,'{}')",[tenant,form]);
    await db.query(`INSERT INTO booking_work_windows(tenant_id,form_id,member_id,iso_weekday,local_start,local_end)
      SELECT $1,$2,$3,n,'16:00','22:00' FROM generate_series(1,7) n`,[tenant,form,f.member]);
    const app=await appPool.connect();
    let booking;
    try {
      await app.query('BEGIN');
      await app.query("SELECT set_config('fsm.tenant_id',$1,true)",[tenant]);
      const service=await setBookableService(app,tenant,{commandId:randomUUID(),name:'Field service',unitPriceMinor:'5000',
        durationMinutes:30,quantityAllowed:true,published:true});
      await app.query('INSERT INTO booking_form_services(tenant_id,form_id,service_id) VALUES($1,$2,$3)',[tenant,form,service.id]);
      await app.query(`INSERT INTO requests(tenant_id,id,client_id,property_id,form_id,form_version,origin,status,summary,submission_key)
        VALUES($1,$2,$3,$4,$5,1,'public_form','new','Field service',$6)`,[tenant,requestId,f.client,f.property,form,randomUUID()]);
      await app.query(`INSERT INTO requested_services(tenant_id,request_id,service_id,quantity,unit_duration_minutes,unit_price_minor,currency)
        VALUES($1,$2,$3,1,30,5000,'USD')`,[tenant,requestId,service.id]);
      booking=await submitBooking(app,tenant,{requestId,startsAt:dates.tomorrow+'T18:00:00Z',memberId:f.member,commandId:randomUUID()},new LocalBookingRoutes());
      await app.query('COMMIT');
    } catch(error) {
      await app.query('ROLLBACK');
      throw error;
    } finally {app.release();}
    assert.deepEqual(await queuedFor(booking.jobId!),[f.member]);
    for(let i=0;i<3;i++) assert.equal(await drainFieldPush(db,tenant),true);
    const delivered=await db.query(`SELECT push_mailbox_payload FROM outbox_events WHERE tenant_id=$1 AND topic='field_dispatch'
      AND correlation_id=$2 AND published_at IS NOT NULL`,[tenant,booking.visitId]);
    assert.deepEqual(delivered.rows.map(row=>row.push_mailbox_payload.data),[{type:'field_dispatch',visitId:booking.visitId}]);
  });
  await db.query("UPDATE schedule_items SET state='cancelled',version=version+1 WHERE tenant_id=$1 AND id=$2",[tenant,f.today.item]);
  assert.equal((await replay(f.today.id,visit.version,note)).json().error.code,'CONFLICT');
  await db.query('DELETE FROM schedule_assignments WHERE tenant_id=$1 AND schedule_item_id=$2',[tenant,f.other.item]);
  assert.equal((await replay(f.other.id,assigned,note)).json().error.code,'CONFLICT');
});
