import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {after, before, describe, it} from 'node:test';
import {Pool, type PoolClient} from 'pg';
import {assignTeamRole, deactivateTeamMember, getRegionalSettings, listTeamMembers, reactivateTeamMember,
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
});
