import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {Pool} from 'pg';
import {hashPassword} from '../../packages/domains/src/identity.ts';
import {buildServer} from '../../services/api/src/server.ts';
import {GRAPHQL_PATH} from '../../services/api/src/budget.ts';

test('EXT-009 · active users choose their own English or Spanish web experience across sessions',async()=>{
  const fixture=new Pool({connectionString:process.env.FSM_TEST_DATABASE_URL}),app=new Pool({connectionString:process.env.FSM_DATABASE_URL}),identity=new Pool({connectionString:process.env.FSM_IDENTITY_DATABASE_URL});
  const api=await buildServer({identityPool:identity,appPool:app});
  const tenant=randomUUID(),password=randomUUID(),roles=['owner','admin','field_crew'];
  const update='mutation($next:WebLanguage!,$old:WebLanguage!){setWebLanguage(language:$next,expected:$old)}';
  async function gql(token:string,query:string,variables:object={},status=200){
    const res=await api.inject({method:'POST',url:GRAPHQL_PATH,headers:{authorization:'Bearer '+token},payload:{query,variables}});
    assert.equal(res.statusCode,status,res.body);return res.json();
  }
  async function sign(email:string){
    const login=await api.inject({method:'POST',url:'/v1/session/login',payload:{email,password,tenantId:tenant}});
    assert.equal(login.statusCode,200,login.body);return String(login.json().accessToken);
  }
  try{
    await fixture.query("INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Web language','US','USD')",[tenant]);
    await fixture.query("INSERT INTO subscriptions(tenant_id,plan,state,commitment,valid_during,included_seats,regular_monthly_equivalent) VALUES($1,'Grow','paid','month_to_month',tstzrange(now()-interval '1 day',NULL),5,10000)",[tenant]);
    const secrets=await hashPassword(password),people=[];
    for(const role of roles){
      const person=randomUUID(),member=randomUUID(),email=person+'@example.test';
      await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)',[person,email,secrets]);
      await fixture.query("INSERT INTO members(tenant_id,id,identity_id,role_key,state,display_name) VALUES($1,$2,$3,$4,'active',$4)",[tenant,member,person,role]);
      people.push({email,member,token:await sign(email)});
    }
    const [owner,admin,crew]=people;
    for(const actor of people){const initial=await gql(actor.token,'{webLanguage}');assert.deepEqual(initial.data,{webLanguage:'en'},JSON.stringify(initial.errors));}
    for(const actor of [owner,crew]){
      assert.deepEqual((await gql(actor.token,update,{next:'es',old:'en'})).data,{setWebLanguage:'es'});
      const me=await api.inject({method:'GET',url:'/v1/me',headers:{authorization:'Bearer '+await sign(actor.email)}});
      assert.equal(me.json().preferredLocale,'es');
    }
    assert.equal((await gql(admin.token,'{webLanguage}')).data.webLanguage,'en');
    assert.equal((await gql(admin.token,update,{next:'es',old:'en'})).data.setWebLanguage,'es');
    assert.equal((await gql(admin.token,update,{next:'en',old:'en'})).errors[0].extensions.code,'CONFLICT');
    assert((await gql(admin.token,update,{next:'fr',old:'es'},400)).errors?.length);
    assert((await gql(admin.token,'mutation{setWebLanguage(language:en,expected:es,memberId:"'+owner.member+'")}',{},200)).errors?.length);
    assert.equal((await gql(admin.token,update,{next:'en',old:'es'})).data.setWebLanguage,'en');
    await fixture.query("INSERT INTO member_permissions(tenant_id,member_id,capability,action,scope,effect,changed_by) VALUES($1,$2,'profile','edit',NULL,'deny',$3)",[tenant,crew.member,owner.member]);
    assert.equal((await gql(crew.token,update,{next:'en',old:'es'})).errors[0].extensions.code,'FORBIDDEN');
    const states=await fixture.query('SELECT role_key,preferred_locale FROM members WHERE tenant_id=$1 ORDER BY role_key',[tenant]);
    assert.deepEqual(states.rows,[{role_key:'admin',preferred_locale:'en'},{role_key:'field_crew',preferred_locale:'es'},{role_key:'owner',preferred_locale:'es'}]);
  }finally{await api.close();await Promise.all([fixture.end(),app.end(),identity.end()]);}
});
