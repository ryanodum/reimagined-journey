import type { PoolClient } from 'pg';
import { createHash } from 'node:crypto';
import {
  authorize,
  authorizeNamed,
  type Target,
  type TrustedPolicyContext,
  type PolicyDecision,
  type Grant
} from '../../policy/src/index.ts';
import type { IdentityPrincipal } from './identity.ts';
import { CrmError } from './crm.ts';
import type { FieldParent, FieldParentKind } from '../../contracts/src/field-records.ts';

export async function requireVisitWorkDay(db: PoolClient, tenant: string, visit: string, options: {offlineGraceDays?: number} = {}) {
  const result = await db.query(
    `SELECT coalesce(s.local_day,(s.starts_at AT TIME ZONE s.tzid)::date) BETWEEN ($3::timestamptz AT TIME ZONE s.tzid)::date - $4::int AND ($3::timestamptz AT TIME ZONE s.tzid)::date AS work_day
     FROM visits v JOIN schedule_items s ON (s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
     JOIN tenants t ON t.id=v.tenant_id WHERE v.tenant_id=$1 AND v.id=$2 FOR SHARE OF s`,
    [tenant, visit, new Date(Date.now()), options.offlineGraceDays ?? 7],
  );
  if (!result.rows[0]?.work_day) fail('CONFLICT', 'The visit is outside the offline work window.');
}

export interface FieldRecordContext {
  actor: IdentityPrincipal;
  policy: TrustedPolicyContext;
}
export type FieldScopeContext = {
  actor: Pick<IdentityPrincipal, 'tenantId' | 'memberId' | 'roleKey'>;
  policy: TrustedPolicyContext;
};
export function fail(code: 'FORBIDDEN' | 'INVALID_INPUT' | 'NOT_FOUND' | 'CONFLICT', message: string): never {
  throw new CrmError(code, message);
}
export function uuid(value: unknown) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value))
    fail('INVALID_INPUT', 'Expected a record identifier.');
  return value.toLowerCase();
}
export function label(value: unknown, max = 500) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0'))
    fail('INVALID_INPUT', 'Invalid text.');
  return value.trim();
}
export const kinds: FieldParentKind[] = [
  'client',
  'request',
  'quote',
  'job',
  'visit',
  'invoice',
  'assessment'
];
export type Bound = {
  target: Target;
  policy: TrustedPolicyContext;
  parent: FieldParent;
  clientId: string;
  propertyId: string | null;
  itemId: string | null;
  jobId: string | null;
  proof: PolicyDecision;
};
const visitSource =
  'SELECT v.id parent_id,j.client_id,j.property_id,(SELECT a.owner_id FROM fsm.job_access a WHERE (a.tenant_id,a.id)=(j.tenant_id,j.id)) owner_id,v.schedule_item_id item_id,j.id job_id,ARRAY[v.schedule_item_id] items FROM visits v JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id) WHERE v.tenant_id=$1';
const parents = {
  client:
    'SELECT c.id client_id,NULL::uuid property_id,c.created_by owner_id,NULL::uuid item_id,NULL::uuid job_id,ARRAY(SELECT v.schedule_item_id FROM jobs j JOIN visits v ON(v.tenant_id,v.job_id)=(j.tenant_id,j.id) WHERE j.tenant_id=c.tenant_id AND j.client_id=c.id) items FROM clients c WHERE c.tenant_id=$1 AND c.id=$2 AND c.merged_into IS NULL',
  request:
    'SELECT r.client_id,r.property_id,(SELECT a.assigned_to FROM assessments a WHERE a.tenant_id=r.tenant_id AND a.request_id=r.id ORDER BY a.starts_at DESC NULLS LAST LIMIT 1) owner_id,NULL::uuid item_id,NULL::uuid job_id,ARRAY(SELECT schedule_item_id FROM assessments a WHERE a.tenant_id=r.tenant_id AND a.request_id=r.id) items FROM requests r WHERE r.tenant_id=$1 AND r.id=$2',
  quote:
    'SELECT q.client_id,q.property_id,coalesce(q.salesperson_id,q.created_by) owner_id,NULL::uuid item_id,NULL::uuid job_id,ARRAY(SELECT v.schedule_item_id FROM jobs j JOIN visits v ON(v.tenant_id,v.job_id)=(j.tenant_id,j.id) WHERE j.tenant_id=q.tenant_id AND j.quote_id=q.id) items FROM quotes q WHERE q.tenant_id=$1 AND q.id=$2 AND q.reverted_at IS NULL',
  job: 'SELECT j.client_id,j.property_id,(SELECT a.owner_id FROM fsm.job_access a WHERE (a.tenant_id,a.id)=(j.tenant_id,j.id)) owner_id,NULL::uuid item_id,j.id AS job_id,ARRAY(SELECT v.schedule_item_id FROM visits v WHERE(v.tenant_id,v.job_id)=(j.tenant_id,j.id)) items FROM jobs j WHERE j.tenant_id=$1 AND j.id=$2',
  visit: visitSource + ' AND v.id=$2',
  assessment:
    'SELECT r.client_id,r.property_id,a.assigned_to owner_id,a.schedule_item_id item_id,NULL::uuid job_id,ARRAY[a.schedule_item_id] items FROM assessments a JOIN requests r ON(r.tenant_id,r.id)=(a.tenant_id,a.request_id) WHERE a.tenant_id=$1 AND a.id=$2',
  invoice:
    'SELECT i.client_id,i.property_id,i.salesperson_id owner_id,NULL::uuid item_id,NULL::uuid job_id,ARRAY(SELECT v.schedule_item_id FROM invoice_sources s JOIN visits v ON(v.tenant_id,v.job_id)=(s.tenant_id,s.job_id) WHERE s.tenant_id=i.tenant_id AND s.invoice_id=i.id) items FROM invoices i WHERE i.tenant_id=$1 AND i.id=$2'
};
type ScopeRow = {
  parent_id?: string;
  client_id: string;
  property_id: string | null;
  owner_id: string | null;
  item_id: string | null;
  job_id: string | null;
  assigned: string[];
  crews: string[];
  own_crews: string[];
};
async function loadScopeRows(
  db: PoolClient,
  ctx: FieldScopeContext,
  kind: FieldParentKind,
  source: string,
  ids: string | string[]
) {
  const result = await db.query<ScopeRow>(
    `WITH record AS (${source})
  SELECT r.*,ARRAY(SELECT DISTINCT a.member_id FROM schedule_assignments a WHERE a.tenant_id=$1 AND a.schedule_item_id=ANY(r.items) AND a.source_crew_id IS NULL UNION SELECT j.member_id FROM job_team_members j WHERE j.tenant_id=$1 AND j.job_id=r.job_id AND $4='job') assigned,
  ARRAY(SELECT DISTINCT c.crew_id FROM schedule_crews c WHERE c.tenant_id=$1 AND c.schedule_item_id=ANY(r.items)) crews,
  ARRAY(SELECT c.crew_id FROM fsm.current_crew_memberships c WHERE c.tenant_id=$1 AND c.member_id=$3) own_crews FROM record r`,
    [ctx.actor.tenantId, ids, ctx.actor.memberId, kind]
  );
  return result.rows;
}
export async function fieldParent(db: PoolClient, ctx: FieldScopeContext, parent: FieldParent): Promise<Bound> {
  if (!Object.hasOwn(parents, parent.kind)) fail('INVALID_INPUT', 'Choose a supported work record.');
  const id = uuid(parent.id);
  const [row] = await loadScopeRows(db, ctx, parent.kind, parents[parent.kind], id);
  return bindParent(ctx, { kind: parent.kind, id }, row);
}
export async function fieldVisitParents(db: PoolClient, ctx: FieldScopeContext, visitIds: string[]) {
  const result = new Map<string, Bound>();
  if (!visitIds.length) return result;
  const ids = visitIds.map(uuid);
  const rows = await loadScopeRows(db, ctx, 'visit', visitSource + ' AND v.id=ANY($2::uuid[])', ids);
  const byId = new Map(rows.map((row) => [row.parent_id, row]));
  for (const id of ids) result.set(id, bindParent(ctx, { kind: 'visit', id }, byId.get(id)));
  return result;
}
function bindParent(ctx: FieldScopeContext, parent: FieldParent, r: ScopeRow | undefined): Bound {
  if (!r) fail('NOT_FOUND', 'Work record unavailable.');
  const t = ctx.actor.tenantId;
  const target: Target = {
    id: parent.id,
    tenantId: t,
    customerId: r.client_id,
    ownerId: r.owner_id ?? undefined,
    memberIds: r.assigned,
    crewIds: r.crews
  };
  const policy = {
    ...ctx.policy,
    transaction: ctx.policy.transaction ?? {},
    principal: { ...ctx.policy.principal, crewIds: r.own_crews }
  };
  const proof = authorizeNamed(policy, 'fieldParent.' + parent.kind, {
    featureId: 'OPS001',
    operation: 'read',
    surface: 'api',
    target
  });
  if (!proof.allowed) fail('FORBIDDEN', 'This work record is outside your access.');
  return {
    parent,
    policy,
    proof,
    target,
    clientId: r.client_id,
    propertyId: r.property_id,
    itemId: r.item_id,
    jobId: r.job_id
  };
}
export function permitsFieldAction(
  parent: Bound,
  feature: string,
  operation: 'read' | 'write',
  action?: string
) {
  try {
    return fieldDecision(parent, feature, operation, action).allowed;
  } catch (error) {
    if ((error as { code?: string }).code === 'FORBIDDEN') return false;
    throw error;
  }
}
export function fieldDecision(
  b: Bound,
  featureId: string,
  operation: 'write' | 'read' = 'write',
  action?: string,
  extra?: TrustedPolicyContext['evidence']
) {
  const parent = { kind: 'parent_media' as const, featureId: 'OPS001', targetId: b.target.id };
  const policy: TrustedPolicyContext = {
    ...b.policy,
    evidence: {
      ...b.policy.evidence,
      requiredChecks: [parent],
      nestedChecks: [{ kind: 'parent_media', decision: b.proof }],
      ...extra
    }
  };
  const request = { featureId, operation, surface: 'api' as const, target: b.target };
  const result = action ? authorizeNamed(policy, action, request) : authorize(policy, request);
  if (!result.allowed) fail('FORBIDDEN', 'Your role or subscription does not permit this field action.');
  return result;
}
export function tenantDecision(
  ctx: FieldRecordContext,
  featureId: string,
  operation: 'write' | 'read',
  name?: string
) {
  const t = ctx.actor.tenantId,
    request = { featureId, operation, surface: 'api' as const, target: { id: t, tenantId: t } };
  const proof = name ? authorizeNamed(ctx.policy, name, request) : authorize(ctx.policy, request);
  if (!proof.allowed) fail('FORBIDDEN', 'This field setting is unavailable to your role or plan.');
}
function stable(v: unknown): unknown {
  return Array.isArray(v)
    ? v.map(stable)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.entries(v)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, x]) => [k, stable(x)])
        )
      : v;
}
export async function fieldCommand<T>(
  db: PoolClient,
  ctx: FieldRecordContext,
  id: string,
  operation: string,
  input: unknown,
  work: () => Promise<T>
): Promise<T> {
  const t = ctx.actor.tenantId,
    key = uuid(id),
    digest = createHash('sha256')
      .update(JSON.stringify(stable(input)))
      .digest();
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [t + '/field-command/' + key]);
  const old = (
    await db.query<{ author_id: string; operation: string; digest: Buffer; result: T }>(
      'SELECT author_id,operation,digest,result FROM field_record_commands WHERE tenant_id=$1 AND id=$2',
      [t, key]
    )
  ).rows[0];
  if (old) {
    if (old.author_id !== ctx.actor.memberId || old.operation !== operation || !old.digest.equals(digest))
      fail('CONFLICT', 'Field command was already used for another change.');
    return old.result;
  }
  const result = await work();
  await db.query(
    'INSERT INTO field_record_commands(tenant_id,id,author_id,operation,digest,result) VALUES($1,$2,$3,$4,$5,$6)',
    [t, key, ctx.actor.memberId, operation, digest, JSON.stringify(result)]
  );
  return result;
}
export async function memberCanRead(db: PoolClient, b: Bound, member: string) {
  const r = (
    await db.query<{ role: IdentityPrincipal['roleKey']; crews: string[]; grants: Grant[] }>(
      `SELECT m.role_key role,ARRAY(SELECT crew_id FROM fsm.current_crew_memberships cm WHERE cm.tenant_id=m.tenant_id AND cm.member_id=m.id) crews,
  (SELECT coalesce(jsonb_agg(to_jsonb(g)),'[]') FROM (SELECT capability resource,action,scope,'allow' effect,'preset' source FROM role_capabilities WHERE role_key=m.role_key UNION ALL SELECT capability,action,scope,effect,'override' FROM member_permissions WHERE tenant_id=m.tenant_id AND member_id=m.id) g) grants
  FROM members m WHERE m.tenant_id=$1 AND m.id=$2 AND m.state='active'`,
      [b.target.tenantId, member]
    )
  ).rows[0];
  if (!r) return false;
  const p = {
    ...b.policy,
    grants: r.grants,
    principal: { ...b.policy.principal, id: member, memberId: member, role: r.role, crewIds: r.crews }
  };
  const parentRead = authorizeNamed(p, 'fieldParent.' + b.parent.kind, {
    surface: 'api',
    featureId: 'OPS001',
    operation: 'read',
    target: b.target
  });
  if (!parentRead.allowed) return false;
  try {
    fieldDecision({ ...b, policy: p, proof: parentRead }, 'OPS068', 'read', 'readFieldNotes');
    return true;
  } catch (e) {
    if ((e as { code: string }).code === 'FORBIDDEN') return false;
    throw e;
  }
}
