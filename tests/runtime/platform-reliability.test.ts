import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { analyzeDocument } from '../../services/api/src/budget.ts';
import { tenantTransaction } from '../../packages/domains/src/partner-work.ts';
import { credentials, type Installed } from '../../packages/domains/src/partner-installs.ts';
import { Gusto, ProviderError, seal, type Credential } from '../../packages/connectors/src/partner-rails.ts';
import { bookRail, BookError, type BookConnection, type BookObject } from '../../packages/connectors/src/accounting.ts';
import { simAccounts } from '../../packages/domains/src/accounting-access.ts';

test('public list costs follow operation selection, variable defaults and export fragments', () => {
  const query = 'query A($n:Int=4){search(kind:"clients",limit:$n){id label}} query B {exportResult(id:"abc"){...Fields}} fragment Fields on Export{status rows:records{id}}';
  assert.deepEqual(analyzeDocument({query,operationName:'A'},'developer'),{cost:12,operation:'query'});
  assert.equal(analyzeDocument({query,operationName:'A',variables:{n:9}},'developer').cost,27);
  assert.equal(analyzeDocument({query,operationName:'B'},'developer').cost,102);
  assert.equal(analyzeDocument({query:'mutation{queueExport(kind:"clients"){id status}}'},'developer').operation,'mutation');
});

test('developer HTTP surfaces retain safe service errors and distinguish invalid requests', async t => {
  const unavailable = new Pool({connectionString:process.env.FSM_DATABASE_URL});
  const identity = new Pool({connectionString:process.env.FSM_IDENTITY_DATABASE_URL});
  const app = await buildServer({appPool:unavailable,identityPool:identity});
  const failure = t.mock.method(unavailable,'connect', async () => { throw new Error('Private database failure details'); });
  t.after(async()=>{failure.mock.restore();await app.close();await unavailable.end();await identity.end()});
  const token=(kind:string) => 'fw_'+kind+'.'+randomUUID()+'.'+randomBytes(32).toString('base64url');
  const schema=await app.inject({method:'GET',url:'/api/developer/schema/2026-11-01',headers:{authorization:'Bearer '+token('a')}});
  const exchange=await app.inject({method:'POST',url:'/oauth/token',payload:{grant_type:'refresh_token',refresh_token:token('r'),client_id:randomUUID()}});
  for (const response of [schema,exchange]) {
    assert.equal(response.statusCode,500,response.body);
    assert.equal(response.json().error,'server_error');
    assert.doesNotMatch(response.body,/private database/i);
  }
  const invalid=await app.inject({method:'POST',url:'/oauth/token',payload:{grant_type:'not_supported'}});
  assert.equal(invalid.statusCode,400);
  assert.equal(invalid.json().error,'unsupported_grant_type');
  const malformed = await app.inject({method:'POST',url:'/oauth/token',
    headers:{authorization:'Basic '+ Buffer.from('%invalid:secret').toString('base64')},
    payload:{grant_type:'authorization_code'}});
  assert.equal(malformed.statusCode,401);
  assert.equal(malformed.json().error,'invalid_client');
});

test('malformed upstream accounting bodies use the retryable provider error classification', async t => {
  const responses = ['{"Customer":','null','{"Elements":{}}','{"Customer":{"Id":"43","SyncToken":"1"}}'];
  t.mock.method(globalThis,'fetch', async()=>new Response(responses.shift(),{status:200}));
  const rail=bookRail(false), c:BookConnection={id:'account',tenant:'tenant',provider:'qbo',account:'123',access:'local'},
    doc:BookObject={kind:'customer',id:'c',title:'Service customer',day:'2026-12-01',currency:'USD'};
  const send=()=>rail.send({} as PoolClient,c,doc,simAccounts,'stable-command');
  for(let i=0;i<3;i++) await assert.rejects(send,e=>e instanceof BookError && e.code==='temporary');
  assert.deepEqual(await send(),{id:'43',version:'1'});
});

test('Gusto token rotation commits before downstream payroll failure and retry does not reconnect', async t => {
  const fixture = new Pool({connectionString:process.env.FSM_TEST_DATABASE_URL});
  const worker = new Pool({connectionString:process.env.FSM_TEST_DATABASE_URL,options:'-c role=fsm_worker_runtime',max:1});
  t.after(async()=>{await Promise.all([fixture.end(),worker.end()])});
  const tenant=randomUUID(), member=randomUUID(), connection=randomUUID(), identity=randomUUID(), payroll=randomUUID();
  const overrides: Record<string,string> = {FSM_PARTNER_VAULT_KEY:randomBytes(32).toString('base64'),
    FSM_GUSTO_CLIENT_ID:'fixture',FSM_GUSTO_CLIENT_SECRET:'fixture',FSM_WEB_ORIGIN:'http://127.0.0.1:3000'};
  for(const [name,value] of Object.entries(overrides)){
    const old=process.env[name]; process.env[name]=value;
    t.after(()=>{if(old===undefined)delete process.env[name];else process.env[name]=old});
  }
  const original:Credential={access:'old-access',refresh:'old-refresh',account:'company',base:'https://api.gusto.com',expiresAt:Date.now()-1};
  await fixture.query("INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Payroll','US','USD','UTC')",[tenant]);
  await fixture.query("INSERT INTO identities(id,email,password_hash) VALUES($1,$2,'fixture')",[identity,identity+'@example.test']);
  await fixture.query("INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Owner','owner','active')",[tenant,member,identity]);
  await fixture.query("INSERT INTO connector_connections(tenant_id,id,member_id,provider_key,external_account,mode,authorization_scopes,status) VALUES($1,$2,$3,'gusto','company','production',ARRAY['payroll'],'connected')",[tenant,connection,member]);
  await fixture.query('INSERT INTO provider_settings(tenant_id,connection_id,credential) VALUES($1,$2,$3)',[tenant,connection,seal(tenant,connection,original)]);
  let rotations=0, preparations=0;
  t.mock.method(globalThis,'fetch', async(input: RequestInfo | URL, init?:RequestInit)=>{
    const url=new URL(String(input));
    if(url.pathname==='/oauth/token'){
      assert.equal(new URLSearchParams(String(init?.body)).get('refresh_token'),'old-refresh');
      assert.equal(++rotations,1,'an invalidated refresh token was reused');
      return Response.json({access_token:'fresh-access',refresh_token:'fresh-refresh',expires_in:1200});
    }
    assert.equal(new Headers(init?.headers).get('Authorization'),'Bearer fresh-access');
    if(url.pathname.endsWith('/prepare')){
      if(++preparations===1)return new Response('',{status:503});
      return Response.json({pay_period:{start_date:'2026-12-01',end_date:'2026-12-07'},employee_compensations:[]});
    }
    assert.equal(url.pathname,'/v1/companies/company/payrolls/'+payroll);
    return Response.json({});
  });
  const run=()=>tenantTransaction(worker,tenant,async db=>{
    const installed:Installed={id:connection,member_id:member,grant_id:'',provider_key:'gusto',mode:'production',external_account:'company',credential:null,sim_hook_key:null,configuration:{},authorization_scopes:[]};
    const rail=new Gusto(await credentials(db,tenant,installed));
    return rail.syncApproved({payrollId:payroll,start:'2026-12-01',end:'2026-12-07',employees:[]});
  });
  await assert.rejects(run,e=>e instanceof ProviderError && e.category==='transient');
  assert.equal(await run(),payroll);
  assert.equal(rotations,1);
  assert.equal(preparations,2);
});
