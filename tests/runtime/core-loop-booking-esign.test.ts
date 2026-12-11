import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { before, after, describe, it, type TestContext } from 'node:test';
import { Pool } from 'pg';
import ts from 'typescript';
import { buildServer } from '../../services/api/src/server.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';
import { registerCentralRoutes } from '../../services/api/src/central.ts';
import { authenticate } from '../../packages/domains/src/identity.ts';
import { inTenant } from '../../packages/domains/src/developer-oauth.ts';
import { publishIntakeForm,getIntakeFormEditor,type PublishFormInput } from '../../packages/domains/src/intake.ts';
import { setBookableService } from '../../packages/domains/src/booking.ts';
import { configuredBookingRoutes } from '../../packages/domains/src/booking-routing.ts';
import { drainFieldPush } from '../../services/worker/src/field-push.ts';

const Fastify = createRequire(new URL('../../services/api/package.json',import.meta.url))('fastify') as () => Awaited<ReturnType<typeof buildServer>>;

function env(t:TestContext, values:Record<string,string>) {
  for (const [key,value] of Object.entries(values)) {
    const prior=process.env[key];
    process.env[key]=value;
    t.after(()=>{ if (prior===undefined) delete process.env[key]; else process.env[key]=prior; });
  }
}

describe('Public intake, booking and signature evidence',()=>{
  const tenant=randomUUID(), member=randomUUID(), session=randomUUID(), device=randomUUID(), identityId=randomUUID();
  const email=identityId+'@example.test', bearer='fs1.'+tenant+'.'+randomBytes(32).toString('base64url');
  const actor={tenantId:tenant,memberId:member,sessionId:session};
  const area={latitude:44.47553,longitude:-73.21963,miles:5};
  const form:PublishFormInput={commandId:randomUUID(),name:'Service request',slug:'requests',bookingType:'request',timezone:'UTC',
    pages:[{heading:'Details',questions:[]}],serviceRadius:area,allowedPostalCodes:['05401']};
  const address={line:'1 Main Street',city:'Burlington',region:'VT',country:'US',postalCode:'05401'};
  const payload=()=>({submissionKey:randomUUID(),version:1,name:'Rosa Baker',email:'rosa@example.test',summary:'Repair the pump',
    answers:{},address:{...address,latitude:area.latitude,longitude:area.longitude}});
  const forwardIp='2001:0db8:'+randomUUID().slice(0,4)+'::';
  let admin:Pool,app:Pool,identity:Pool,server:Awaited<ReturnType<typeof buildServer>>,link:Awaited<ReturnType<typeof publishIntakeForm>>;
  function post(url:string,body:object,ip=forwardIp+'1') {
    return server.inject({method:'POST',url,payload:body,remoteAddress:ip});
  }
  function publicPost(operation:string,body:object,ip?:string) {
    return post('/public/forms/'+link.token+'/'+operation,body,ip);
  }
  async function gql(query:string,input:object,ua='Browser/1') {
    const res=await server.inject({method:'POST',url:GRAPHQL_PATH,remoteAddress:forwardIp+'5',
      headers:{authorization:'Bearer '+bearer,'user-agent':ua},payload:{query,variables:{i:input}}});
    assert.equal(res.statusCode,200,res.body);
    assert.equal(res.json().errors,undefined,res.body);
    return res.json().data;
  }
  before(async()=>{
    assert(process.env.FSM_TEST_DATABASE_URL && process.env.FSM_DATABASE_URL && process.env.FSM_IDENTITY_DATABASE_URL);
    admin=new Pool({connectionString:process.env.FSM_TEST_DATABASE_URL});
    app=new Pool({connectionString:process.env.FSM_DATABASE_URL});
    identity=new Pool({connectionString:process.env.FSM_IDENTITY_DATABASE_URL});
    server=await buildServer({appPool:app,identityPool:identity});
    await admin.query("INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Pump Works','US','USD','UTC')",[tenant]);
    await admin.query('INSERT INTO identities(id,email) VALUES($1,$2)',[identityId,email]);
    await admin.query("INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Owner','owner','active')",[tenant,member,identityId]);
    await admin.query("INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Crew',10,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL),9900)",[tenant]);
    await admin.query("INSERT INTO access_sessions(tenant_id,id,member_id,access_digest,device_ref,generation,authenticated_at,expires_at) VALUES($1,$2,$3,$4,'fixture',1,now(),now()+interval '1 day')",
      [tenant,session,member,createHash('sha256').update(bearer).digest()]);
    await admin.query("INSERT INTO field_devices(tenant_id,id,member_id,install_key,platform) VALUES($1,$2,$3,$4,'ios')",[tenant,device,member,randomUUID()]);
    await admin.query("INSERT INTO field_push_subscriptions(tenant_id,device_id,member_id,session_id,mode,token,enabled) VALUES($1,$2,$3,$4,'simulator','fixture',true)",[tenant,device,member,session]);
    link=await inTenant(app,tenant,db=>publishIntakeForm(db,actor,form));
  });
  after(async()=>{await server?.close();await Promise.all([admin?.end(),app?.end(),identity?.end()]);});
  it('resolves an address and publishes the radius through the staff form editor API',async()=>{
    const res=await gql('query { bookingRadiusCenter(line:"1 Main Street",city:"Burlington",region:"VT",postalCode:"05401") }',{});
    assert.deepEqual(res.bookingRadiusCenter,{latitude:area.latitude,longitude:area.longitude});
    const created=await gql('mutation($i:PublishBookingFormInput!){publishBookingForm(input:$i){formId version}}',
      {...form,commandId:randomUUID(),slug:'staff-editor',serviceRadius:{...res.bookingRadiusCenter,miles:15}});
    const editor=await inTenant(app,tenant,db=>getIntakeFormEditor(db,actor,created.publishBookingForm));
    assert.deepEqual(editor.definition.serviceRadius,{...area,miles:15});
  });
  it('publishes a radius and ZIP filter, reads the editor definition, and rejects outside requests',async()=>{
    const editor=await inTenant(app,tenant,db=>getIntakeFormEditor(db,actor,link));
    assert.deepEqual(editor.definition.serviceRadius,area);
    const stored=await admin.query('SELECT ST_GeometryType(service_area) AS kind FROM booking_forms WHERE tenant_id=$1 AND id=$2',[tenant,link.formId]);
    assert.equal(stored.rows[0].kind,'ST_MultiPolygon');
    const data=payload();
    const inside=await publicPost('eligibility',{latitude:area.latitude,longitude:area.longitude,postalCode:'05401'});
    assert.equal(inside.statusCode,200,inside.body);assert.equal(inside.json().eligible,true);
    for (const change of [{latitude:42},{postalCode:'05602'}]) {
      const res=await publicPost('requests',{...data,address:{...data.address,...change}});
      assert.equal(res.statusCode,422,res.body);assert.equal(res.json().error.code,'OUTSIDE_AREA');
    }
    for(const invalid of [{miles:251},{miles:0},{latitude:91},{longitude:-181}])
      await assert.rejects(inTenant(app,tenant,db=>publishIntakeForm(db,actor,{...form,serviceRadius:{...area,...invalid}})),{code:'INVALID_INPUT'});
  });
  async function checkAlerts(id:string,booking:boolean) {
    const mail=await admin.query('SELECT recipient,subject,body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND body_text LIKE $2',[tenant,'%'+id+'%']);
    assert.equal(mail.rowCount,2);
    const owner=mail.rows.find(r=>r.recipient===email), customer=mail.rows.find(r=>r.recipient==='rosa@example.test');
    assert.match(owner.body_text,/Rosa Baker/);assert.match(owner.body_text,/1 Main Street/);
    assert.match(customer.subject,/Pump Works/);assert.match(customer.body_text,/Repair the pump/);
    if (booking) {assert.match(owner.body_text,/12:00/);assert.match(customer.body_text,/12:30/);}
    for(let i=0;i<4 && await drainFieldPush(admin,tenant);i++) { /* Also drain a visit assignment for a direct booking. */ }
    const push=await admin.query("SELECT push_mailbox_payload msg FROM outbox_events WHERE tenant_id=$1 AND topic='field_lead' AND payload->>'requestId'=$2 AND published_at IS NOT NULL",[tenant,id]);
    assert.deepEqual(push.rows.map(r=>r.msg.data),[{type:'field_lead',requestId:id}]);
  }
  it('covers both sides of the date line and includes a polar center in the generated polygon',async()=>{
    for(const [lat,lng,otherLng] of [[0,179.99,-179.99],[90,0,90],[-90,0,-90]]){
      const result=await admin.query(`SELECT ST_IsValid(area) valid,
        ST_Covers(area,ST_SetSRID(ST_MakePoint($2,$1),4326)) center,
        ST_Covers(area,ST_SetSRID(ST_MakePoint($3,$1),4326)) adjacent,
        ST_Covers(area,ST_SetSRID(ST_MakePoint(0,20),4326)) distant
        FROM (SELECT fsm.booking_radius_polygon($1,$2,5) area) q`,[lat,lng,otherLng]);
      assert.deepEqual(result.rows[0],{valid:true,center:true,adjacent:true,distant:false});
    }
  });
  it('emails both parties and delivers one owner push after a concurrent request replay',async()=>{
    const data=payload();
    const [a,b]=await Promise.all([publicPost('requests',data),publicPost('requests',data)]);
    assert.equal(a.statusCode,201,a.body);assert.equal(b.statusCode,201,b.body);
    assert.deepEqual(a.json(),b.json());
    await checkAlerts(a.json().requestId,false);
  });
  it('confirms a direct booking and coalesces two pending reschedules independently of dispatch',async()=>{
    const day=new Date(Date.now()+86400000).toISOString().slice(0,10), startsAt=day+'T12:00:00.000Z';
    const service=await inTenant(app,tenant,db=>setBookableService(db,tenant,{commandId:randomUUID(),name:'Pump service',
      unitPriceMinor:'9000',durationMinutes:30,quantityAllowed:false,published:true}));
    const direct=await inTenant(app,tenant,db=>publishIntakeForm(db,actor,{...form,commandId:randomUUID(),slug:'book',
      bookingType:'service',serviceIds:[service.id],workWindows:[{memberId:member,isoWeekday:new Date(startsAt).getUTCDay()||7,
        localStart:'08:00',localEnd:'17:00'}]}));
    const res=await post('/public/forms/'+direct.token+'/requests',{...payload(),booking:{startsAt},services:[{serviceId:service.id,quantity:1}]});
    assert.equal(res.statusCode,201,res.body);
    const {requestId,booking}=res.json();
    const events=[{member,kind:'field_reschedule',visit:booking.visitId,version:2}];
    for(let i=0;i<2;i++) await inTenant(app,tenant,db=>db.query('SELECT fsm.enqueue_dispatch_events($1,$2)',[tenant,JSON.stringify(events)]));
    const pending=await admin.query("SELECT topic FROM outbox_events WHERE tenant_id=$1 AND topic IN ('field_dispatch','field_reschedule') AND payload->>'jobId'=$2 AND published_at IS NULL ORDER BY topic",[tenant,booking.jobId]);
    assert.deepEqual(pending.rows.map(r=>r.topic),['field_dispatch','field_reschedule']);
    await checkAlerts(requestId,true);
  });
  it('applies the geocode IP budget before consuming the form budget',async()=>{
    for(let i=0;i<10;i++){
      const res=await publicPost('addresses/geocode',address,forwardIp+'2');
      assert.equal(res.statusCode,200,res.body);
    }
    const limited=await publicPost('addresses/geocode',address,forwardIp+'2');
    assert.equal(limited.statusCode,429);assert.ok(Number(limited.headers['retry-after'])>0);
    assert.equal((await publicPost('addresses/geocode',address,forwardIp+'3')).statusCode,200);
  });
  it('requires fresh Turnstile verification for geocoding and submission, including a retried command',async t=>{
    env(t,{FSM_TURNSTILE_SECRET_KEY:'test-secret'});
    let count=0;
    t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
      assert.equal(url,'https://challenges.cloudflare.com/turnstile/v0/siteverify');
      assert.equal(init.method,'POST');assert.ok(init.signal);
      const fields=init.body as URLSearchParams;
      assert.equal(fields.get('secret'),'test-secret');assert.equal(fields.get('remoteip'),forwardIp+'1');
      count++;
      if (fields.get('response')==='unavailable') throw Error('offline');
      return Response.json({success:fields.get('response')?.startsWith('valid')});
    });
    const data=payload();
    for(const [operation,body] of [['addresses/geocode',address],['requests',data]] as const) {
      for (const token of [undefined,'invalid','unavailable']) {
        const denied=await publicPost(operation,{...body,turnstileToken:token});
        assert.equal(denied.statusCode,403,denied.body);assert.equal(denied.json().error.code,'CAPTCHA_FAILED');
      }
    }
    assert.equal((await publicPost('addresses/geocode',{...address,turnstileToken:'valid1'})).statusCode,200);
    const a=await publicPost('requests',{...data,turnstileToken:'valid2'}),b=await publicPost('requests',{...data,turnstileToken:'valid3'});
    assert.equal(a.statusCode,201,a.body);assert.deepEqual(a.json(),b.json());assert.equal(count,7);
  });
  it('caches exact geocodes and directional rounded Google route legs and paths',async t=>{
    env(t,{FSM_PLACES_MODE:'production',GOOGLE_PLACES_API_KEY:'maps-fixture',FSM_ROUTES_MODE:'google',GOOGLE_ROUTES_API_KEY:'routes-fixture'});
    let places=0,routes=0;
    t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
      if (url.includes('routes.googleapis.com')) {
        routes++;
        return Response.json({routes:[{duration:'28s',polyline:{geoJsonLinestring:{coordinates:[[-73,44],[-72,45]]}}}]});
      }
      places++;
      if (url.endsWith('places:autocomplete')) return Response.json({suggestions:[{placePrediction:{placeId:'main',text:{text:'1 Main Street'}}}]});
      assert.match(url,/places\/main/);
      return Response.json({formattedAddress:'1 Main Street',location:{latitude:44,longitude:-73},addressComponents:
        [['street_number','1'],['route','Main Street'],['locality','Burlington'],['country','US'],['postal_code','05401']]
        .map(([type,value])=>({types:[type],shortText:value,longText:value}))});
    });
    for (const line of ['1 Main Street',' 1 MAIN Street ']) {
      const res=await publicPost('addresses/geocode',{...address,line},forwardIp+'6');
      assert.equal(res.statusCode,200,res.body);assert.deepEqual(res.json().point,{latitude:44,longitude:-73});
    }
    assert.equal(places,2);
    const from={latitude:44,longitude:-73},to={latitude:45,longitude:-72};
    for(const offset of [0,0.00001]) {
      const nearby={...from,latitude:from.latitude+offset};
      assert.equal(await configuredBookingRoutes().seconds(nearby,to),28);
      assert.deepEqual(await configuredBookingRoutes().path(nearby,to),[from,to]);
    }
    assert.equal(routes,2);
    assert.equal(await configuredBookingRoutes().seconds(to,from),28);assert.equal(routes,3);
  });
  it('records the signer address and bounded browser agent in sealed evidence, retaining it on replay',async()=>{
    const client=randomUUID(),property=randomUUID();
    await admin.query("INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,'Rosa','person')",[tenant,client]);
    await admin.query("INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'1 Main Street','Burlington','US')",[tenant,property,client]);
    const {createQuote:q}=await gql('mutation($i:CreateQuoteInput!){createQuote(input:$i){id revision}}',{requestId:randomUUID(),
      clientId:client,propertyId:property,signatureRequired:true,lines:[{id:randomUUID(),name:'Pump',quantity:'1',unitPriceMinor:'5000'}]});
    const mutation='mutation($i:ApproveQuoteInput!){captureOnsiteApproval(input:$i){status}}';
    const data={requestId:randomUUID(),quoteId:q.id,expectedRevision:q.revision,signature:{method:'typed',name:'Rosa',consent:true}};
    const ua='Browser/'+ 'x'.repeat(600);
    assert.equal((await gql(mutation,data,ua)).captureOnsiteApproval.status,'approved');
    await gql(mutation,data,'Other browser');
    const evidence=await admin.query(`SELECT s.signer_ip=$3::inet AS matches_request,
      s.signer_ip=(a.payload->>'ipAddress')::inet AS matches_snapshot,s.signer_user_agent ua,a.payload
      FROM quote_signatures s JOIN quote_acceptances a USING(tenant_id,quote_id,revision)
      WHERE s.tenant_id=$1 AND s.quote_id=$2`,[tenant,q.id,forwardIp+'5']);
    const {matches_request,matches_snapshot,ua:saved,payload:snapshot}=evidence.rows[0];
    assert.equal(matches_request,true);assert.equal(matches_snapshot,true);
    assert.equal(saved,ua.slice(0,512));assert.equal(snapshot.userAgent,saved);
  });
  it('maps a session revoked between authentication and switch-location policy loading to HTTP 401',async t=>{
    const race=Fastify();t.after(()=>race.close());
    registerCentralRoutes(race,async()=>{
      const principal=await authenticate(identity,bearer);
      await admin.query('UPDATE access_sessions SET revoked_at=now() WHERE tenant_id=$1 AND id=$2',[tenant,session]);
      return {actor:principal,appPool:app,transport:'authenticated_service'};
    },identity);
    const res=await race.inject({method:'POST',url:'/v1/session/switch-location',payload:{tenantId:tenant}});
    assert.equal(res.statusCode,401,res.body);assert.equal(res.json().error.code,'UNAUTHORIZED');
  });
  it('acknowledges unknown subscription shapes without writes and keeps a canceled term ended across two dunning webhooks',async t=>{
    const secret=randomUUID(),customer='cus_'+randomUUID(),subscription='sub_'+randomUUID();
    env(t,{FSM_STRIPE_BILLING_WEBHOOK_SECRET:secret,FSM_STRIPE_BILLING_SECRET_KEY:'test',
      FSM_STRIPE_PRICE_SOLO_MONTHLY:'price_s',FSM_STRIPE_PRICE_CREW_MONTHLY:'price_c',FSM_STRIPE_PRICE_CREW_EXTRA_SEAT_MONTHLY:'price_e'});
    await admin.query("UPDATE subscriptions SET state='ended',billing_status='canceled',stripe_customer_id=$2,stripe_subscription_id=$3 WHERE tenant_id=$1",[tenant,customer,subscription]);
    const read=()=>admin.query('SELECT * FROM subscriptions WHERE tenant_id=$1',[tenant]).then(r=>r.rows);
    const prior=await read();
    let items:[string,number][]=[];
    t.mock.method(globalThis,'fetch',async()=>Response.json({id:subscription,customer,status:'past_due',metadata:{fsm_tenant:tenant},
      items:{data:items.map(([price,quantity],i)=>({id:'si_'+i,price:{id:price},quantity}))}}));
    async function send(ignored:boolean) {
      const raw=JSON.stringify({id:'evt_'+randomUUID(),type:'customer.subscription.updated',data:{object:{id:subscription,customer,metadata:{fsm_tenant:tenant}}}});
      const now=Math.floor(Date.now()/1000),signature=createHmac('sha256',secret).update(now+'.'+raw).digest('hex');
      const res=await server.inject({method:'POST',url:'/webhooks/stripe/billing',payload:raw,headers:{
        'content-type':'application/json','stripe-signature':'t='+now+',v1='+signature}});
      assert.equal(res.statusCode,200,res.body);assert.deepEqual(res.json(),ignored?{received:true,ignored:true}:{received:true});
      assert.deepEqual(await read(),prior);
    }
    items=[['price_other',1]];await send(true);
    items=[['price_c',2]];await send(true);
    items=[['price_s',1],['price_e',1]];await send(true);
    items=[['price_c',1]];await send(false);await send(false);
  });
});

it('renders the configured map tiles and attribution, and uses an offline fallback in production',t=>{
  const require=createRequire(new URL('../../apps/web/package.json',import.meta.url));
  const {renderToStaticMarkup}=require('react-dom/server'),{createElement}=require('react');
  const exports:{LocationMap?:unknown}={};
  const component=readFileSync(new URL('../../packages/ui/src/LocationMap.tsx',import.meta.url),'utf8');
  const compiled=ts.transpileModule(component,{compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}});
  new Function('require','exports',compiled.outputText)(require,exports);
  const render=()=>renderToStaticMarkup(createElement(exports.LocationMap,{destination:{latitude:44,longitude:-73}}));
  env(t,{NEXT_PUBLIC_FSM_MAP_TILE_URL:'https://tiles.example.test/{z}/{x}/{y}.png',NEXT_PUBLIC_FSM_MAP_ATTRIBUTION:'Example map'});
  assert.match(render(),/https:\/\/tiles\.example\.test\/15\/\d+\/\d+\.png/);assert.match(render(),/Example map/);
  env(t,{NEXT_PUBLIC_FSM_MAP_TILE_URL:'',NODE_ENV:'production'});
  assert.doesNotMatch(render(),/<image\b|tile\.openstreetmap\.org/);
});
