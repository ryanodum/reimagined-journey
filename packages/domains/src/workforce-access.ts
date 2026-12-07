import type { PoolClient } from 'pg';
import {
  authorize,
  authorizeNamed,
  type Target,
  type TrustedPolicyContext,
  type PolicyDecision,
} from '../../policy/src/index.ts';
import type { TeamActor } from './team.ts';
import { digest } from './intake-validation.ts';
export interface WorkContext {
  actor: TeamActor;
  policy: TrustedPolicyContext;
}
export class WorkError extends Error {
  code: 'INVALID_INPUT' | 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT';
  constructor(code: WorkError['code'], msg: string) {
    super(msg);
    this.code = code;
  }
}
export const bad = (m: string): never => {
  throw new WorkError('INVALID_INPUT', m);
};
export const lost = (m: string): never => {
  throw new WorkError('NOT_FOUND', m);
};
export const conflict = (m: string): never => {
  throw new WorkError('CONFLICT', m);
};
export const deny = (): never => {
  throw new WorkError('FORBIDDEN', 'Workforce action is unavailable for this record.');
};
export function id(v: unknown): string {
  if (typeof v !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v))
    return bad('A valid record ID is required.');
  return v.toLowerCase();
}
export function day(v: unknown): string {
  if (
    typeof v !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(v) ||
    !Number.isFinite(Date.parse(v)) ||
    new Date(v).toISOString().slice(0, 10) !== v
  )
    return bad('Enter a valid calendar date.');
  return v;
}
export function instant(v: unknown): string {
  if (
    typeof v !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(v) ||
    !Number.isFinite(Date.parse(v))
  )
    return bad('Supply an ISO time including its timezone.');
  return new Date(Date.parse(v)).toISOString();
}
export function note(v: unknown, max: number) {
  if (v == null) return '';
  if (typeof v !== 'string' || v.length > max || v.includes('\0'))
    return bad('Text exceeds its permitted size.');
  return v.trim();
}
export async function command<T>(
  db: PoolClient,
  c: WorkContext,
  op: string,
  input: { commandId: string },
  run: () => Promise<T>
): Promise<T> {
  const t = c.actor.tenantId,
    k = id(input.commandId),
    hash = digest({ op, input });
  // Ordinary staff writes also take this lock while loading current policy. Offline replay enters through its device transaction.
  await db.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [t]);
  const old = (
    await db.query('SELECT member_id,input_hash,result FROM workforce_commands WHERE tenant_id=$1 AND id=$2', [
      t,
      k,
    ])
  ).rows[0];
  if (old) {
    if (old.member_id !== c.actor.memberId || !old.input_hash.equals(hash))
      return conflict('The command ID has already been used.');
    return old.result;
  }
  const result = await run();
  await db.query(
    'INSERT INTO workforce_commands(tenant_id,id,member_id,input_hash,result) VALUES($1,$2,$3,$4,$5)',
    [t, k, c.actor.memberId, hash, JSON.stringify(result)]
  );
  return result;
}
export async function config(db: PoolClient, t: string) {
  const r = (
    await db.query<{ timezone: string; currency: string }>(
      'SELECT timezone,currency FROM tenants WHERE id=$1',
      [t]
    )
  ).rows[0];
  if (!r) return lost('Workspace unavailable.');
  return r;
}
export async function localDay(db: PoolClient, t: string, when: string) {
  return (
    await db.query<{ day: string }>(
      "SELECT to_char($2::timestamptz AT TIME ZONE timezone,'YYYY-MM-DD') AS day FROM tenants WHERE id=$1",
      [t, when]
    )
  ).rows[0].day;
}
export function access(
  c: WorkContext,
  feature: string,
  target: Target,
  operation: 'read' | 'write' = 'write',
  variant?: string,
  extra?: TrustedPolicyContext['evidence']
): Extract<PolicyDecision, { allowed: true }> {
  const p = {
    ...c.policy,
    evidence: { ...c.policy.evidence, payroll: { periodTenantId: c.actor.tenantId, locked: false }, ...extra },
  };
  const req = { featureId: feature, operation, surface: 'api' as const, target };
  const decision = variant ? authorizeNamed(p, variant, req) : authorize(p, req);
  if (!decision.allowed) return deny();
  return decision;
}
export const tenantTarget = (c: WorkContext): Target => ({ id: c.actor.tenantId, tenantId: c.actor.tenantId });
export function memberScope(c: WorkContext, member: string, key: string, crews: string[], actorCrews: string[]) {
  return {
    ctx: {
      ...c,
      policy: { ...c.policy, principal: { ...c.policy.principal, crewIds: actorCrews } },
    },
    target: {
      tenantId: c.actor.tenantId,
      id: key,
      ownerId: member,
      memberIds: [member],
      crewIds: crews,
    },
  };
}
export async function activeTimeMembers(db: PoolClient, c: WorkContext, member: string | null = null) {
  return (await db.query<{id:string;name:string;crews:string[];actor_crews:string[]}>(
    `SELECT m.id,m.display_name name,
       ARRAY(SELECT crew_id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND member_id=m.id) crews,
       ARRAY(SELECT crew_id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND member_id=$2) actor_crews
     FROM members m WHERE m.tenant_id=$1 AND m.state='active' AND ($3::uuid IS NULL OR m.id=$3)
     ORDER BY m.display_name,m.id`, [c.actor.tenantId,c.actor.memberId,member]
  )).rows;
}
export async function memberTarget(db: PoolClient, c: WorkContext, member: string, key?: string) {
  const [row] = await activeTimeMembers(db,c,id(member));
  if (!row) return lost('Active team member unavailable.');
  return memberScope(c,member,key ?? member,row.crews,row.actor_crews);
}
export async function workJobRows(db: PoolClient, c: WorkContext, jobId: string | null) {
  return (await db.query(
    `SELECT j.id,j.client_id,j.kind,j.job_type,j.currency,j.title,acl.owner_id owner,acl.member_ids members,acl.crew_ids crews, ARRAY(SELECT unnest(acl.member_ids) UNION SELECT cm.member_id FROM fsm.current_crew_memberships cm WHERE cm.tenant_id=j.tenant_id AND cm.crew_id=ANY(acl.crew_ids)) active_workers,
  ARRAY(SELECT cm.crew_id FROM fsm.current_crew_memberships cm WHERE cm.tenant_id=j.tenant_id AND cm.member_id=$3) own_crews
  FROM jobs j JOIN fsm.job_access acl ON(acl.tenant_id,acl.id)=(j.tenant_id,j.id)
  WHERE j.tenant_id=$1 AND (($2::uuid IS NULL AND j.status<>'archived') OR j.id=$2) ORDER BY j.job_number`, [c.actor.tenantId,jobId,c.actor.memberId]
  )).rows;
}
export async function workJob(db: PoolClient, c: WorkContext, jobId: string) {
  const [row] = await workJobRows(db,c,id(jobId));
  if (!row) return lost('Job unavailable.');
  return workJobScope(c,row);
}
export function workJobScope(c: WorkContext, row: Awaited<ReturnType<typeof workJobRows>>[number]) {
  const ctx = { ...c, policy: { ...c.policy, principal: { ...c.policy.principal, crewIds: row.own_crews } } };
  const target = {
    id: row.id,
    tenantId: c.actor.tenantId,
    ownerId: row.owner ?? undefined,
    customerId: row.client_id,
    memberIds: row.members,
    crewIds: row.crews,
  };
  access(ctx, 'OPS059', target, 'read');
  return { row, ctx, target };
}
