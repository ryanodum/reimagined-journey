import type { PoolClient } from 'pg';
import { authorize, authorizeNamed, type PolicyRequest, type Target } from '../../policy/src/index.ts';
import { CrmError, clientPolicyTarget } from './crm.ts';
import type { QuoteContext } from './quotes-types.ts';

export type JobContext = QuoteContext;
export type JobKey = { requestId: string; jobId: string; expectedVersion: number };
export function invalid(message: string): never {
  throw new CrmError('INVALID_INPUT', message);
}
export function conflict(message: string): never {
  throw new CrmError('CONFLICT', message);
}
export function missing(): never {
  throw new CrmError('NOT_FOUND', 'Job or related record unavailable.');
}
export function forbidden(): never {
  throw new CrmError('FORBIDDEN', 'Your account or role does not permit this job action.');
}
export { uuid, str, optionalText } from './quotes-access.ts';
export function date(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000-'))
    invalid('Use a calendar date in YYYY-MM-DD format.');
  const milliseconds = Date.parse(value + 'T00:00:00.000Z');
  if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString().slice(0, 10) !== value)
    invalid('Invalid calendar date.');
  return value;
}
export async function crewContext(db: PoolClient, ctx: JobContext): Promise<JobContext> {
  const crewIds = (
    await db.query<{ id: string }>(
      'SELECT crew_id id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND member_id=$2',
      [ctx.actor.tenantId, ctx.actor.memberId],
    )
  ).rows.map((r) => r.id);
  return { ...ctx, policy: { ...ctx.policy, principal: { ...ctx.policy.principal, crewIds } } };
}
export async function jobTarget(db: PoolClient, t: string, id: string): Promise<Target> {
  const row =
    (
      await db.query<{ owner_id: string | null; member_ids: string[]; crew_ids: string[] }>(
        'SELECT owner_id,member_ids,crew_ids FROM fsm.job_access WHERE tenant_id=$1 AND id=$2',
        [t, id],
      )
    ).rows[0] ?? missing();
  return {
    id,
    tenantId: t,
    ownerId: row.owner_id ?? undefined,
    memberIds: row.member_ids,
    crewIds: row.crew_ids,
  };
}
export function permit(
  ctx: JobContext,
  target: Target,
  featureId: string,
  operation: PolicyRequest['operation'] = 'write',
  named?: string,
) {
  const request = { target, featureId, operation, surface: 'api' as const };
  const d = named ? authorizeNamed(ctx.policy, named, request) : authorize(ctx.policy, request);
  if (!d.allowed) forbidden();
  return d;
}
export async function newJobTarget(db: PoolClient, ctx: JobContext, clientId: string) {
  const target = {
    tenantId: ctx.actor.tenantId,
    id: clientId,
    ...(await clientPolicyTarget(db, ctx.actor, clientId)),
  };
  permit(ctx, target, 'OPS060', 'write', 'createServiceJob');
  return target;
}
export async function authorizeAssignment(
  db: PoolClient,
  ctx: JobContext,
  target: Target,
  addedOrRemoved: string[],
) {
  const d = permit(ctx, target, 'OPS043');
  if (d.scope === 'all') return;
  const team =
    d.scope === 'crew'
      ? (
          await db.query<{ id: string }>(
            'SELECT DISTINCT member_id id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND crew_id=ANY($2::uuid[])',
            [ctx.actor.tenantId, ctx.policy.principal.crewIds ?? []],
          )
        ).rows.map((m) => m.id)
      : [];
  const allowed = new Set([ctx.actor.memberId, ...team]);
  if (addedOrRemoved.some((id) => !allowed.has(id))) forbidden();
}
export function priceAccess(ctx: JobContext, target: Target) {
  const d = authorize(ctx.policy, {
    featureId: 'OPS059',
    operation: 'read',
    surface: 'api',
    target: { ...target, fields: { price: 'price', cost: 'cost' } },
    requestedFields: ['price', 'cost'],
  });
  const margin = authorize(ctx.policy, { featureId: 'FIN-019', operation: 'read', surface: 'api', target });
  return {
    price: d.allowed && d.fields.includes('price'),
    cost: d.allowed && d.fields.includes('cost') && margin.allowed,
  };
}
export async function checkVersion(db: PoolClient, t: string, input: JobKey, open = true) {
  const row =
    (
      await db.query<{
        version: number;
        kind: string;
        status: string;
        client_id: string;
        property_id: string;
        title: string;
        arrival_window_minutes:number|null;
        ends_on: string | null;
        starts_on: string | null;
        tzid: string;
      }>(
        'SELECT j.version::int,j.kind,j.status,j.client_id,j.property_id,j.title,j.arrival_window_minutes,j.ends_on::text,j.starts_on::text,t.timezone tzid FROM jobs j JOIN tenants t ON t.id=j.tenant_id WHERE j.tenant_id=$1 AND j.id=$2 FOR UPDATE OF j',
        [t, input.jobId],
      )
    ).rows[0] ?? missing();
  if (input.expectedVersion !== row.version) conflict('Job changed. Refresh and try again.');
  if (open && ['closed', 'archived'].includes(row.status)) conflict('Reopen this job before changing it.');
  return row;
}
export async function bump(db: PoolClient, t: string, id: string) {
  await db.query('UPDATE jobs SET version=version+1 WHERE tenant_id=$1 AND id=$2', [t, id]);
}
export async function jobEvent(
  db: PoolClient,
  t: string,
  topic: string,
  type: string,
  id: string,
  version: number,
  key: string,
  payload: object,
) {
  await db.query(
    'INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,correlation_id,payload) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [t, topic, type, id, version, key, JSON.stringify(payload)],
  );
}
