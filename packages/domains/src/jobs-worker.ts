import type { Pool, PoolClient } from 'pg';
import {
  authorize,
  type AccountState,
  type Grant,
  type Evidence,
  type Role,
  type TrustedPolicyContext,
} from '../../policy/src/index.ts';
import { clientPolicyTarget } from './crm.ts';
import { jobTarget } from './jobs-access.ts';

interface DuePattern {
  id: string;
  job_id: string;
  authorized_by: string;
  revision: number;
}
const due = `FROM visit_patterns p JOIN jobs j ON (j.tenant_id,j.id)=(p.tenant_id,p.job_id)
  WHERE p.tenant_id=$1 AND p.retired_at IS NULL AND j.kind='recurring' AND j.status NOT IN('closed','archived')
    AND p.fill_retry_at <= statement_timestamp()
    AND p.starts_on <= (statement_timestamp() AT TIME ZONE p.tzid)::date+60
    AND coalesce(p.materialized_until,p.starts_on-1) < least((statement_timestamp() AT TIME ZONE p.tzid)::date+60,coalesce(p.ends_on,'infinity'::date))`;

export async function authorizeJobWorker(
  db: PoolClient,
  t: string,
  p: DuePattern,
  featureId: 'OPS056' | 'FIN-054' | 'FIN-055',
  extra: Evidence = {},
  invoiceCreate = false,
) {
  const context = (
    await db.query<{ as_of: Date; role: Role; account: AccountState; grants: Grant[]; crew_ids: string[] }>(
      `
    SELECT statement_timestamp() as_of, m.role_key AS role,
      jsonb_build_object('id',t.id,'access',t.access_state,'country',t.country,'channel',t.channel,'addons','[]'::jsonb,'subscription',
        jsonb_build_object('plan',s.plan,'status',s.state,'startsAt',lower(s.valid_during),'endsAt',upper(s.valid_during),'customAgreement',
         CASE WHEN s.plan='Custom' THEN jsonb_build_object('signed',s.signed_contract_ref IS NOT NULL,'basePlan',s.custom_base_plan,'seats',s.included_seats) END)) account,
      (SELECT coalesce(jsonb_agg(to_jsonb(g)),'[]') FROM (
        SELECT capability resource,action,scope,'allow' effect,'preset' source FROM role_capabilities WHERE role_key=m.role_key
        UNION ALL SELECT capability,action,scope,effect,'override' FROM member_permissions WHERE member_id=m.id AND tenant_id=m.tenant_id) g) grants,
      ARRAY(SELECT crew_id FROM fsm.current_crew_memberships WHERE tenant_id=t.id AND member_id=m.id) crew_ids
    FROM tenants t JOIN members m ON m.tenant_id=t.id AND m.id=$2 AND m.state='active'
    JOIN subscriptions s ON s.tenant_id=t.id AND s.valid_during @> statement_timestamp() WHERE t.id=$1`,
      [t, p.authorized_by],
    )
  ).rows[0];
  if (!context) return false;
  const target = featureId === 'FIN-055' ? await clientTarget() : await jobTarget(db, t, p.job_id);
  async function clientTarget() {
    const id = (
      await db.query<{ client_id: string }>('SELECT client_id FROM jobs WHERE tenant_id=$1 AND id=$2', [
        t,
        p.job_id,
      ])
    ).rows[0].client_id;
    return { id, tenantId: t, ...(await clientPolicyTarget(db, { tenantId: t }, id)) };
  }
  const staff: TrustedPolicyContext = {
    transport: 'authenticated_service',
    account: context.account,
    grants: context.grants,
    asOf: context.as_of.toISOString(),
    principal: {
      kind: 'member',
      id: p.authorized_by,
      memberId: p.authorized_by,
      role: context.role,
      tenantId: t,
      active: true,
      crewIds: context.crew_ids,
      expiresAt: new Date(context.as_of.getTime() + 60_000).toISOString(),
    },
    evidence: {
      ...extra,
      transition: { current: String(p.revision), expected: String(p.revision), permitted: true },
    },
  };
  if (!authorize(staff, { featureId, operation: 'write', surface: 'api', target }).allowed) return false;
  if (invoiceCreate) {
    const clientId = (
      await db.query<{ client_id: string }>('SELECT client_id FROM jobs WHERE tenant_id=$1 AND id=$2', [
        t,
        p.job_id,
      ])
    ).rows[0]?.client_id;
    if (!clientId) return false;
    const client = {
      id: clientId,
      tenantId: t,
      ...(await clientPolicyTarget(db, { tenantId: t }, clientId)),
    };
    if (
      !authorize(staff, { featureId: 'FIN-028', operation: 'write', surface: 'api', target: client }).allowed
    )
      return false;
  }
  const grants = (
    await db.query<Grant>(
      "SELECT capability resource,action,'all' scope,'allow' effect FROM principal_capabilities WHERE principal='worker'",
    )
  ).rows;
  const worker: TrustedPolicyContext = {
    ...staff,
    grants,
    principal: {
      kind: 'worker',
      id: p.id,
      active: true,
      tenantId: t,
      expiresAt: staff.principal.expiresAt,
      featureScopes: [featureId],
      targetIds: [target.id!],
    },
    evidence: {
      ...staff.evidence,
      worker: {
        eventId: p.id,
        tenantId: t,
        targetId: target.id!,
        featureId,
        initiatorActive: true,
        duplicate: false,
      },
    },
  };
  return authorize(worker, { featureId, operation: 'write', surface: 'worker', target }).allowed;
}
async function defer(db: PoolClient, t: string, id: string, reason: string) {
  await db.query(
    `UPDATE visit_patterns SET fill_error=$3,fill_attempts=fill_attempts+1,
    fill_retry_at=clock_timestamp()+make_interval(secs=>CASE WHEN $3='permission' THEN 3600 ELSE least(3600,30*(2^least(fill_attempts,7))::integer) END)
    WHERE tenant_id=$1 AND id=$2`,
    [t, id, reason],
  );
}
/** Extend one live contract per transaction. A conflicting assignment backs off independently. */
export async function drainJobRecurrence(
  pool: Pool,
  tenantId: string,
): Promise<'idle' | 'advanced' | 'deferred'> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenantId]);
    let outcome: 'idle' | 'advanced' | 'deferred' = 'idle';
    if ((await db.query('SELECT 1 ' + due + ' LIMIT 1', [tenantId])).rowCount) {
      await db.query('SELECT fsm.lock_job_schedule_authority()');
      const p = (
        await db.query<DuePattern>(
          'SELECT p.id,p.job_id,p.authorized_by,p.revision ' +
            due +
            ' ORDER BY p.fill_retry_at,p.materialized_until NULLS FIRST,p.id LIMIT 1 FOR UPDATE OF p SKIP LOCKED',
          [tenantId],
        )
      ).rows[0];
      if (p) {
        if (!(await authorizeJobWorker(db, tenantId, p, 'OPS056'))) {
          await defer(db, tenantId, p.id, 'permission');
          outcome = 'deferred';
        } else {
          await db.query('SAVEPOINT calendar_batch');
          try {
            const row = (
              await db.query<{ advanced: boolean }>('SELECT fsm.fill_due_job_pattern($1) advanced', [p.id])
            ).rows[0];
            // Check any deferrable reservation conflicts inside the savepoint.
            await db.query('SET CONSTRAINTS ALL IMMEDIATE');
            outcome = row.advanced ? 'advanced' : 'idle';
          } catch (e) {
            const code = (e as { code?: string }).code;
            if (code !== '23P01' && code !== '22023') throw e;
            await db.query('ROLLBACK TO calendar_batch');
            await defer(db, tenantId, p.id, code === '23P01' ? 'time_conflict' : 'invalid_pattern');
            outcome = 'deferred';
          }
          await db.query('RELEASE calendar_batch');
        }
      }
    }
    await db.query('COMMIT');
    return outcome;
  } catch (e) {
    await db.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    db.release();
  }
}
