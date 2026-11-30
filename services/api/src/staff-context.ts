import { GraphQLError } from 'graphql';
import type { Pool, PoolClient } from 'pg';
import type { AccountState, Grant, Role, TrustedPolicyContext } from '../../../packages/policy/src/types.ts';
import type { IdentityPrincipal } from '../../../packages/domains/src/identity.ts';
import { TeamError } from '../../../packages/domains/src/team.ts';

export interface ApiContext { appPool: Pool; actor: IdentityPrincipal; transport: TrustedPolicyContext['transport'] }
interface LiveRow {
  asOf: Date; expiresAt: Date; role: Role; access: AccountState['access']; channel: AccountState['channel'];
  country: string; subscription: AccountState['subscription']; addons: AccountState['addons']; grants: Grant[]; epoch: string;
}

async function liveConfiguration(db: PoolClient, actor: IdentityPrincipal, write: boolean): Promise<LiveRow> {
  // Serialize a command with policy changes before loading the snapshot used for its decision.
  if (write) await db.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [actor.tenantId]);
  const result = await db.query<LiveRow>(`
    SELECT statement_timestamp() AS "asOf", sess.expires_at AS "expiresAt", m.role_key AS role,
      t.access_state AS access,t.channel,t.country,t.policy_epoch AS epoch,
      (SELECT jsonb_build_object('plan',s.plan,'status',s.state,'startsAt',lower(s.valid_during),
        'endsAt',upper(s.valid_during),'customAgreement',
        CASE WHEN s.plan='Custom' THEN jsonb_build_object('signed',s.signed_contract_ref IS NOT NULL,
          'basePlan',s.custom_base_plan,'seats',s.included_seats) END)
       FROM subscriptions s WHERE s.tenant_id=t.id AND s.valid_during @> statement_timestamp()) AS subscription,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('name',a.addon,'startsAt',lower(a.effective_during),
        'endsAt',upper(a.effective_during))) FROM addon_subscriptions a WHERE a.tenant_id=t.id
        AND a.effective_during @> statement_timestamp()),'[]') AS addons,
      COALESCE((SELECT jsonb_agg(to_jsonb(g)) FROM (
        SELECT capability AS resource,action,scope,'allow' AS effect,'preset' AS source FROM role_capabilities WHERE role_key=m.role_key
        UNION ALL SELECT capability,action,scope,effect,'override' FROM member_permissions
        WHERE tenant_id=t.id AND member_id=m.id
      ) g),'[]') AS grants
    FROM tenants t JOIN members m ON m.tenant_id=t.id JOIN access_sessions sess ON (sess.tenant_id,sess.member_id)=(t.id,m.id)
    WHERE t.id=$1 AND m.id=$2 AND sess.id=$3 AND m.state='active' AND sess.revoked_at IS NULL
      AND sess.expires_at > clock_timestamp()`, [actor.tenantId,actor.memberId,actor.sessionId]);
  if (!result.rowCount) throw new TeamError('FORBIDDEN','The session is no longer active.');
  return result.rows[0];
}

export async function currentPolicy(db:PoolClient,ctx:ApiContext,write:boolean):Promise<TrustedPolicyContext> {
    const live=await liveConfiguration(db,ctx.actor,write);
    return {
        asOf: live.asOf.toISOString(), transport: ctx.transport,
        account: {id:ctx.actor.tenantId, access:live.access, country:live.country, channel:live.channel,
          subscription:live.subscription, addons:live.addons},
        principal: {id:ctx.actor.memberId,memberId:ctx.actor.memberId,tenantId:ctx.actor.tenantId,
          kind:'member',active:true,role:live.role,expiresAt:live.expiresAt.toISOString()},
        grants: live.grants,
        // The locked tenant epoch is the prerequisite for a configuration command. The domain
        // command validates the specific transition and commits its receipt within this transaction.
        evidence: write ? {transition:{expected:live.epoch,current:live.epoch,permitted:live.access==='open'}} : {}
      };
}

export async function withStaffContext<T>(ctx:ApiContext,write:boolean,
    work:(db:PoolClient,policy:TrustedPolicyContext)=>Promise<T>):Promise<T> {
  const db=await ctx.appPool.connect();
  let discard=false;
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [ctx.actor.tenantId]);
    const policy=await currentPolicy(db,ctx,write);
    const data=await work(db,policy);
    await db.query('COMMIT');
    return data;
  } catch (err) {
    try { await db.query('ROLLBACK'); } catch { discard=true; }
    if (err instanceof TeamError) throw new GraphQLError(err.message,{extensions:{code:err.code}});
    throw err;
  } finally { db.release(discard); }
}
