import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Pool} from 'pg';
test('Future contracted capacity limits current active and invited seats, independently of billing',async t=>{
  const db=new Pool({connectionString:process.env.FSM_TEST_DATABASE_URL});t.after(()=>db.end());
  const tenant=randomUUID(),q=(sql:string,args:unknown[])=>db.query(sql,args);
  await q("INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Term rollover','US','USD')",[tenant]);
  await q("INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Grow',5,'paid','month_to_month',tstzrange(now()-interval '1 day',date_trunc('day',now())+interval '20 days'),5000)",[tenant]);
  async function reserve(){const identity=randomUUID();await q('INSERT INTO identities(id,email) VALUES($1,$2)',[identity,identity+'@example.test']);return (await q("INSERT INTO members(tenant_id,identity_id,role_key,state,display_name) VALUES($1,$2,'field_crew','invited','Worker') RETURNING id",[tenant,identity])).rows[0].id;}
  await reserve();const second=await reserve();
  const next=()=>q("INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Core',1,'paid','annual_prepaid',tstzrange(date_trunc('day',now())+interval '20 days',NULL),2000)",[tenant]);
  await assert.rejects(next(),/without seats/);await q("UPDATE members SET state='deactivated',deactivated_at=now() WHERE tenant_id=$1 AND id=$2",[tenant,second]);await next();
  await assert.rejects(reserve(),/capacity exhausted/);
  await assert.rejects(q("UPDATE members SET state='active',deactivated_at=NULL WHERE tenant_id=$1 AND id=$2",[tenant,second]),/capacity exhausted/);
  assert.deepEqual((await q('SELECT included_seats,extra_seats FROM subscriptions WHERE tenant_id=$1 ORDER BY lower(valid_during)',[tenant])).rows,[{included_seats:5,extra_seats:0},{included_seats:1,extra_seats:0}]);
  await q("UPDATE subscriptions SET extra_seats=1 WHERE tenant_id=$1 AND plan='Core'",[tenant]);await reserve();
});
