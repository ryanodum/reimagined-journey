import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {after, before, describe, it} from 'node:test';
import {Pool, type PoolClient} from 'pg';
import { commercialAccount, changeCommercialAccount } from '../../packages/domains/src/commercial.ts';
import {memberPermissionOptions,assignTeamRole, deactivateTeamMember, getRegionalSettings, listTeamMembers, reactivateTeamMember,
  setMemberPermission, TeamError, updateRegionalSettings, type TeamActor} from '../../packages/domains/src/team.ts';

describe('PostgreSQL team commands', () => {
  let runtime: Pool;
  let fixture: Pool;
  const tenantId=randomUUID();
  const owner: TeamActor={tenantId,memberId:randomUUID(),sessionId:randomUUID()};
  const admin: TeamActor={tenantId,memberId:randomUUID(),sessionId:randomUUID()};
  const tech: TeamActor={tenantId,memberId:randomUUID(),sessionId:randomUUID()};
  const pending: TeamActor={tenantId,memberId:randomUUID(),sessionId:randomUUID()};

  async function tx<T>(actor: TeamActor, run: (client:PoolClient)=>Promise<T>): Promise<T> {
    const client=await runtime.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('fsm.tenant_id',$1,true)",[actor.tenantId]);
      const result=await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }
  function denied(code: TeamError['code']) {
    return (error: unknown) => error instanceof TeamError && error.code===code;
  }

  before(async () => {
    assert(process.env.FSM_DATABASE_URL && process.env.FSM_TEST_DATABASE_URL);
    runtime=new Pool({connectionString:process.env.FSM_DATABASE_URL});
    fixture=new Pool({connectionString:process.env.FSM_TEST_DATABASE_URL});
    await fixture.query("INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Team tests','CA','CAD')",[tenantId]);
    for (const [person,role] of [[owner,'owner'],[admin,'admin'],[tech,'field_crew'],[pending,'field_crew']] as const) {
      const identityId=randomUUID();
      await fixture.query('INSERT INTO identities(id,email) VALUES($1,$2)',[identityId,identityId+'@example.test']);
      await fixture.query(`INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at)
        VALUES($1,$2,$3,$4,$4,$5,CASE WHEN $5='active' THEN now() END)`,
        [tenantId,person.memberId,identityId,role,person===pending?'invited':'active']);
      if (person!==pending) {
        await fixture.query(`INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,device_ref,generation,authenticated_at,expires_at)
          VALUES($1,$2,$3,$4,'device',1,now(),now()+interval '1 hour')`,[tenantId,person.sessionId,person.memberId,randomBytes(32)]);
      }
    }
    await fixture.query(`INSERT INTO subscriptions(tenant_id,plan,included_seats,extra_seats,state,commitment,valid_during,regular_monthly_equivalent)
      VALUES($1,'Connect',5,1,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),19900)`,[tenantId]);
  });
  after(async () => { await Promise.all([runtime?.end(),fixture?.end()]); });

  it('paginates a tenant roster and rejects unverified sessions, role escalation and tenant mismatches', async () => {
    const first=await tx(owner,db=>listTeamMembers(db,owner,{limit:2}));
    const second=await tx(owner,db=>listTeamMembers(db,owner,{afterId:first[1]!.id}));
    assert.equal(new Set([...first,...second].map(r=>r.id)).size,4);
    for (const actor of [tech,{...owner,sessionId:randomUUID()},{...owner,tenantId:randomUUID()}]) {
      await assert.rejects(tx(owner,db=>listTeamMembers(db,actor)), denied('FORBIDDEN'));
    }
    await assert.rejects(tx(admin,db=>assignTeamRole(db,admin,{memberId:owner.memberId,role:'manager',requestId:randomUUID()})),denied('FORBIDDEN'));
    await assert.rejects(tx(owner,db=>assignTeamRole(db,owner,{memberId:tech.memberId,role:'owner',requestId:randomUUID()})),denied('INVALID_INPUT'));
  });

  it('serializes simultaneous retries, records one audit, returns the original response and rejects reused keys',async () => {
    const input={memberId:tech.memberId,role:'crew_lead',requestId:randomUUID()};
    const results=await Promise.all(Array.from({length:3},()=>tx(owner,db=>assignTeamRole(db,owner,input))));
    assert.deepEqual(results[0],results[2]);
    assert.equal((await fixture.query('SELECT count(*) AS n FROM audit_events WHERE tenant_id=$1 AND request_id=$2',[tenantId,input.requestId])).rows[0].n,'1');
    await tx(owner,db=>assignTeamRole(db,owner,{...input,role:'manager',requestId:randomUUID()}));
    assert.equal((await tx(owner,db=>assignTeamRole(db,owner,input))).role,'crew_lead');
    await assert.rejects(tx(owner,db=>assignTeamRole(db,owner,{...input,role:'manager'})),denied('CONFLICT'));
    await assert.rejects(tx(admin,db=>assignTeamRole(db,admin,input)),denied('CONFLICT'));
  });

  it('sets and removes a real permission, refuses invented grants and enforces actor denies', async () => {
    const base={memberId:tech.memberId,capability:'schedule',action:'read'};
    const scope=await tx(owner,db=>setMemberPermission(db,owner,{...base,effect:'allow',scope:'assigned',requestId:randomUUID()}));
    assert.equal(scope.scope,'assigned');
    const option=(await tx(owner,db=>memberPermissionOptions(db,owner,{memberId:tech.memberId}))).find(o=>o.capability==='schedule' && o.action==='read');
    assert.equal(option?.effect,'allow');assert.equal(option?.scope,'assigned');
    const inherited=await tx(owner,db=>setMemberPermission(db,owner,{...base,effect:'inherit',requestId:randomUUID()}));
    assert.equal(inherited.scope,null);
    assert.equal((await fixture.query('SELECT FROM member_permissions WHERE tenant_id=$1 AND member_id=$2',[tenantId,tech.memberId])).rowCount,0);
    for (const [capability,action] of [['settings','configure'],['schedule','invented'],['quotes','import']]) {
      await assert.rejects(tx(owner,db=>setMemberPermission(db,owner,{...base,capability:capability!,action:action!,effect:'allow',scope:'all',requestId:randomUUID()})),denied('INVALID_INPUT'));
    }
    await fixture.query(`INSERT INTO member_permissions(tenant_id,member_id,capability,action,effect,changed_by)
      VALUES($1,$2,'team','configure','deny',$3)`,[tenantId,admin.memberId,owner.memberId]);
    await assert.rejects(tx(admin,db=>listTeamMembers(db,admin)),denied('FORBIDDEN'));
  });

  it('deactivates once and preserves billing, revoked sessions and invitation status on reactivation',async () => {
    const input={memberId:tech.memberId,requestId:randomUUID()};
    await Promise.all([tx(owner,db=>deactivateTeamMember(db,owner,input)),tx(owner,db=>deactivateTeamMember(db,owner,input))]);
    assert.equal((await fixture.query("SELECT count(*) AS n FROM outbox_events WHERE tenant_id=$1 AND topic='identity.member.deactivated'",[tenantId])).rows[0].n,'1');
    assert.equal((await fixture.query('SELECT extra_seats FROM subscriptions WHERE tenant_id=$1',[tenantId])).rows[0].extra_seats,1);
    assert.equal((await tx(owner,db=>reactivateTeamMember(db,owner,{...input,requestId:randomUUID()}))).state,'active');
    assert.equal((await fixture.query('SELECT revoked_at IS NOT NULL AS revoked FROM access_sessions WHERE tenant_id=$1 AND id=$2',[tenantId,tech.sessionId])).rows[0].revoked,true);
    await tx(owner,db=>deactivateTeamMember(db,owner,{memberId:pending.memberId,requestId:randomUUID()}));
    assert.equal((await tx(owner,db=>reactivateTeamMember(db,owner,{memberId:pending.memberId,requestId:randomUUID()}))).state,'invited');
    await assert.rejects(tx(owner,db=>deactivateTeamMember(db,owner,{memberId:owner.memberId,requestId:randomUUID()})),denied('FORBIDDEN'));
  });

  it('resolves currency from country and validates timezone and formatting in one transaction',async () => {
    const canadian=await tx(owner,db=>updateRegionalSettings(db,owner,{timezone:'America/Toronto',weekStart:7,hourCycle:24,requestId:randomUUID()}));
    assert.equal(canadian.currency,'CAD');
    const british=await tx(owner,db=>updateRegionalSettings(db,owner,{country:'GB',dateFormat:'DD/MM/YYYY',requestId:randomUUID()}));
    assert.equal(british.currency,'GBP');
    await assert.rejects(tx(owner,db=>updateRegionalSettings(db,owner,{country:'CA',currency:'USD',requestId:randomUUID()})),denied('INVALID_INPUT'));
    await assert.rejects(tx(owner,db=>updateRegionalSettings(db,owner,{timezone:'Mars/Base',requestId:randomUUID()})),denied('INVALID_INPUT'));
    assert.deepEqual(await tx(owner,db=>getRegionalSettings(db,owner)),british);
  });
  it('confirms one owner contract change, preserves prior intervals, and ends a standalone add-on on upgrade to Plus',async()=>{
    const current=()=>tx(owner,db=>commercialAccount(db,owner));
    const old=await current();
    await assert.rejects(tx(admin,db=>commercialAccount(db,admin)),denied('FORBIDDEN'));
    const buy={requestId:randomUUID(),expectedVersion:old.version,addon:'sales_pipeline',enabled:true};
    const receipts=await Promise.all([1,2].map(()=>tx(owner,db=>changeCommercialAccount(db,owner,buy))));
    assert.deepEqual(receipts[0],receipts[1]);
    assert.equal((await current()).addons.find((a:{addon:string})=>a.addon==='sales_pipeline').amount,4900);
    const change={requestId:randomUUID(),expectedVersion:receipts[0].version,plan:'Plus',includedSeats:5,extraSeats:2,commitment:'annual_prepaid'};
    await tx(owner,db=>changeCommercialAccount(db,owner,change));
    const next=await current();assert.equal(next.plan,'Plus');assert.equal(next.extraSeats,2);assert.equal(next.baseAmount,39900);
    assert(!next.addons.some((v:{addon:string})=>v.addon==='sales_pipeline'));
    assert.equal((await fixture.query("SELECT FROM subscriptions WHERE tenant_id=$1 AND id=$2 AND NOT upper_inf(valid_during)",[tenantId,old.id])).rowCount,1);
    await assert.rejects(tx(owner,db=>changeCommercialAccount(db,owner,{...change,requestId:randomUUID()})),denied('CONFLICT'));
    await assert.rejects(tx(owner,db=>changeCommercialAccount(db,owner,{...change,requestId:randomUUID(),expectedVersion:next.version,plan:'Core',includedSeats:1,extraSeats:0})),denied('INVALID_INPUT'));
  });

  it('binds negotiated rates to the account, product and term, and preserves a scheduled successor', async () => {
    const current = () => tx(owner, db => commercialAccount(db, owner));
    const tailor = randomUUID(), books = randomUUID(), expired = randomUUID();
    await fixture.query(`INSERT INTO commercial_offers(tenant_id,id,product,signed_ref,monthly_amount,base_plan,included_seats,commitment,expires_at)
      VALUES($1,$2,'Custom','custom-agreement',85000,'Plus',20,'monthly_12m_term',now()+interval '1 day'),
      ($1,$3,'bookkeeping','book-agreement',22000,NULL,NULL,NULL,now()+interval '1 day'),
      ($1,$4,'bookkeeping','expired-agreement',12000,NULL,NULL,NULL,now()-interval '1 day')`,[tenantId,tailor,books,expired]);
    const a = await current();
    const activate = {requestId:randomUUID(),expectedVersion:a.version,addon:'bookkeeping',enabled:true,offerId:books};
    await assert.rejects(tx(owner,db=>changeCommercialAccount(db,owner,activate)),denied('INVALID_INPUT'));
    await tx(owner,db=>updateRegionalSettings(db,owner,{country:'US',requestId:randomUUID()}));
    for(const offerId of [expired,tailor,randomUUID()])
      await assert.rejects(tx(owner,db=>changeCommercialAccount(db,owner,{...activate,offerId})),denied('INVALID_INPUT'));
    await tx(owner,db=>changeCommercialAccount(db,owner,activate));
    const plan = {requestId:randomUUID(),expectedVersion:(await current()).version,plan:'Custom',includedSeats:20,extraSeats:0,commitment:'monthly_12m_term',offerId:tailor};
    await assert.rejects(tx(owner,db=>changeCommercialAccount(db,owner,{...plan,includedSeats:16})),denied('INVALID_INPUT'));
    const end = (await fixture.query("UPDATE subscriptions SET valid_during=tstzrange(lower(valid_during),now()+interval '30 days','[)') WHERE tenant_id=$1 AND id=$2 RETURNING upper(valid_during)::text AS at",[tenantId,a.id])).rows[0].at;
    await fixture.query(`INSERT INTO subscriptions(tenant_id,plan,included_seats,extra_seats,commitment,state,regular_monthly_equivalent,valid_during)
      VALUES($1,'Grow',5,0,'month_to_month','paid',19900,tstzrange($2,NULL,'[)'))`,[tenantId,end]);
    await tx(owner,db=>changeCommercialAccount(db,owner,plan));
    const after = await current();
    assert.equal(after.plan,'Custom'); assert.equal(after.basePlan,'Plus'); assert.equal(after.baseAmount,85000);
    assert.equal(after.scheduledEnd,end); assert.equal(after.addons.find((item:{addon:string})=>item.addon==='bookkeeping').amount,22000);
  });

});
