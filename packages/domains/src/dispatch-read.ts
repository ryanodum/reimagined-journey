import type { PoolClient } from 'pg';
import { authorize, authorizeNamed, type TrustedPolicyContext, type Target } from '../../policy/src/index.ts';

export class DispatchError extends Error {
  readonly code: 'INVALID_INPUT' | 'NOT_FOUND' | 'CONFLICT' | 'FORBIDDEN' | 'UNAVAILABLE';
  constructor(code: DispatchError['code'], message: string) {
    super(message);
    this.code = code;
  }
}
export function invalid(message: string): never {
  throw new DispatchError('INVALID_INPUT', message);
}
export function missing(): never {
  throw new DispatchError('NOT_FOUND', 'Scheduled work is unavailable.');
}
export function deny(): never {
  throw new DispatchError('FORBIDDEN', 'Your account or role does not permit this dispatch operation.');
}
export function conflict(message: string): never {
  throw new DispatchError('CONFLICT', message);
}
export function uuid(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value))
    invalid('Supply a valid record ID.');
  return value.toLowerCase();
}
export function dayValue(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    invalid('Supply a calendar day in ISO format.');
  const date = new Date(value + 'T00:00:00Z');
  if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== value)
    invalid('Invalid calendar day.');
  return value;
}
export function days(from: string, to: string, max = 182) {
  dayValue(from);
  dayValue(to);
  const span = (Date.parse(to) - Date.parse(from)) / 86400000;
  if (span < 0 || span >= max) invalid('Select up to ' + max + ' consecutive calendar days.');
}
export function ids(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 100) invalid('Supply up to 100 distinct staff or crew IDs.');
  const result = value.map(uuid);
  if (new Set(result).size !== result.length) invalid('Duplicate member or crew ID.');
  return result;
}
export interface DispatchItem {
  id: string;
  version: number;
  kind: string;
  title: string;
  state: string;
  day: string | null;
  startsAt: string | null;
  endsAt: string | null;
  durationMinutes: number;
  timezone: string;
  propertyId: string | null;
  address: string | null;
  latitude: number | null;
  longitude: number | null;
  visitId: string | null;
  jobId: string | null;
  arrivalWindowMinutes: number | null;
  memberIds: string[];
  directMemberIds: string[];
  crewIds: string[];
  ownerId: string | null;
  canEdit: boolean;
  canAssign: boolean;
}
export type Raw = Omit<DispatchItem, 'canEdit' | 'canAssign' | 'startsAt' | 'endsAt'> & {
  startsAt: Date | null;
  endsAt: Date | null;
};
export const dispatchColumns = `SELECT s.id,s.version::int,s.kind,s.title,s.state,s.local_day AS native_day,to_char(s.local_day,'YYYY-MM-DD') AS day,
  s.starts_at AS "startsAt",s.ends_at AS "endsAt",s.duration_minutes AS "durationMinutes",s.tzid AS timezone,s.property_id AS "propertyId",
  CASE WHEN p.id IS NOT NULL THEN concat_ws(', ',p.address_line,p.city,p.region,p.postal_code) END AS address,
  ST_Y(p.location::geometry) AS latitude,ST_X(p.location::geometry) AS longitude,v.id AS "visitId",v.job_id AS "jobId",fsm.visit_arrival_window(j.tenant_id,j.id) AS "arrivalWindowMinutes",
  ARRAY(SELECT DISTINCT a.member_id FROM schedule_assignments a WHERE (a.tenant_id,a.schedule_item_id)=(s.tenant_id,s.id) ORDER BY a.member_id) AS "memberIds",
  ARRAY(SELECT a.member_id FROM schedule_assignments a WHERE (a.tenant_id,a.schedule_item_id)=(s.tenant_id,s.id) AND a.source_crew_id IS NULL ORDER BY a.member_id) AS "directMemberIds",
  ARRAY(SELECT c.crew_id FROM schedule_crews c WHERE (c.tenant_id,c.schedule_item_id)=(s.tenant_id,s.id) ORDER BY c.crew_id) AS "crewIds",
  s.created_by AS "ownerId"`;
export const dispatchSources = `FROM schedule_items s LEFT JOIN properties p ON (p.tenant_id,p.id)=(s.tenant_id,s.property_id)
  LEFT JOIN visits v ON(v.tenant_id,v.schedule_item_id)=(s.tenant_id,s.id) LEFT JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id)`;
const projection = dispatchColumns + ' ' + dispatchSources;
export async function withCurrentCrews(
  db: PoolClient,
  p: TrustedPolicyContext
): Promise<TrustedPolicyContext> {
  const rows = await db.query<{ crew_id: string }>(
    'SELECT crew_id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND member_id=$2',
    [p.account.id, p.principal.memberId]
  );
  return { ...p, principal: { ...p.principal, crewIds: rows.rows.map((r) => r.crew_id) } };
}
export function target(
  p: TrustedPolicyContext,
  item?: Pick<DispatchItem, 'id' | 'ownerId' | 'memberIds' | 'crewIds'>
): Target {
  if (!item) return { tenantId: p.account.id, id: p.account.id, collection: true, fields: {} };
  const actor = p.principal.memberId!;
  return {
    id: item.id,
    tenantId: p.account.id,
    ownerId: item.memberIds.includes(actor) ? actor : (item.ownerId ?? undefined),
    memberIds: item.memberIds,
    crewIds: item.crewIds,
    fields: {}
  };
}
export function decide(
  p: TrustedPolicyContext,
  feature: string,
  write: boolean,
  t: Target = write
    ? { tenantId: p.account.id, id: p.account.id, ownerId: p.principal.memberId, fields: {} }
    : target(p)
) {
  return authorize(
    { ...p, evidence: { ...p.evidence, transition: { expected: t.id, current: t.id, permitted: true } } },
    { featureId: feature, surface: 'api', operation: write ? 'write' : 'read', target: t }
  );
}
export function namedDispatchGrant(
  p: TrustedPolicyContext,
  name: 'masterRoute' | 'setDispatchHours' | 'reorderBacklog',
  feature: string,
  write: boolean,
  t: Target
) {
  const decision = authorizeNamed(
    { ...p, evidence: { ...p.evidence, transition: { expected: t.id, current: t.id, permitted: true } } },
    name,
    { featureId: feature, surface: 'api', operation: write ? 'write' : 'read', target: t }
  );
  if (!decision.allowed) deny();
  return decision;
}
export function grant(p: TrustedPolicyContext, feature: string, write: boolean, t?: Target) {
  const d = decide(p, feature, write, t);
  if (!d.allowed) deny();
  return d;
}
export function scopeSql(scope: string) {
  return scope === 'all'
    ? 'true'
    : `("ownerId"=$2 OR $2=ANY("memberIds") ${scope === 'crew' ? 'OR "crewIds" && $3::uuid[]' : ''})`;
}
async function load(
  db: PoolClient,
  p: TrustedPolicyContext,
  feature: string,
  filter: string,
  args: unknown[],
  limit?: number
): Promise<DispatchItem[]> {
  const policy = await withCurrentCrews(db, p),
    scope = grant(policy, feature, false).scope;
  const rows = await db.query<Raw>(
    `SELECT projected.* FROM (${projection} WHERE s.tenant_id=$1) projected
    WHERE $2::uuid IS NOT NULL AND $3::uuid[] IS NOT NULL AND ${scopeSql(scope)} AND ${filter}
    ORDER BY day NULLS FIRST,"startsAt" NULLS LAST,title,id${limit ? ' LIMIT ' + limit : ''}`,
    [p.account.id, p.principal.memberId, policy.principal.crewIds ?? [], ...args]
  );
  return rows.rows.map((row) => dispatchProjection(policy, row));
}
export function dispatchProjection(policy: TrustedPolicyContext, row: Raw): DispatchItem {
  return {
    id: row.id,
    version: row.version,
    kind: row.kind,
    title: row.title,
    state: row.state,
    day: row.day,
    startsAt: row.startsAt?.toISOString() ?? null,
    endsAt: row.endsAt?.toISOString() ?? null,
    durationMinutes: row.durationMinutes,
    timezone: row.timezone,
    propertyId: row.propertyId,
    address: row.address,
    latitude: row.latitude,
    longitude: row.longitude,
    visitId: row.visitId,
    jobId: row.jobId,
    arrivalWindowMinutes: row.arrivalWindowMinutes,
    memberIds: row.memberIds,
    directMemberIds: row.directMemberIds,
    crewIds: row.crewIds,
    ownerId: row.ownerId,
    canEdit: row.state === 'open' && decide(policy, 'OPS038', true, target(policy, row)).allowed,
    canAssign: row.state === 'open' && decide(policy, 'OPS043', true, target(policy, row)).allowed
  };
}
export interface ScheduleRange {
  fromDay: string;
  toDay: string;
  memberId?: string | null;
  crewId?: string | null;
}
/** An external feed narrows the normal schedule query before any rows leave PostgreSQL. */
export function schedule(
  db: PoolClient,
  p: TrustedPolicyContext,
  input: ScheduleRange,
  publication?: { kinds: readonly string[]; google: boolean }
) {
  days(input.fromDay, input.toDay);
  return load(
    db,
    p,
    'OPS037',
    'native_day BETWEEN $4::date AND $5::date AND ($6::uuid IS NULL OR $6=ANY("memberIds")) AND ($7::uuid IS NULL OR $7=ANY("crewIds")) AND ($8::text[] IS NULL OR kind=ANY($8))',
    [
      input.fromDay,
      input.toDay,
      input.memberId ? uuid(input.memberId) : null,
      input.crewId ? uuid(input.crewId) : null,
      publication?.kinds ?? null
    ],
    publication?.google ? 1111 : undefined
  );
}
export function scheduleMap(db: PoolClient, p: TrustedPolicyContext, input: ScheduleRange) {
  days(input.fromDay, input.toDay);
  return load(
    db,
    p,
    'OPS040',
    `latitude IS NOT NULL AND longitude IS NOT NULL AND
    (native_day BETWEEN $4::date AND $5::date OR (day IS NULL AND state='open' AND kind IN ('visit','assessment','task'))) AND
    ($6::uuid IS NULL OR $6=ANY("memberIds")) AND ($7::uuid IS NULL OR $7=ANY("crewIds"))`,
    [
      input.fromDay,
      input.toDay,
      input.memberId ? uuid(input.memberId) : null,
      input.crewId ? uuid(input.crewId) : null
    ]
  );
}
export function unscheduledBacklog(db: PoolClient, p: TrustedPolicyContext, limit = 150) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) invalid('Use a backlog limit from 1 to 1000.');
  return load(
    db,
    p,
    'OPS039',
    `state='open' AND (day IS NULL OR (kind IN ('visit','assessment','task') AND cardinality("memberIds")=0))`,
    [],
    limit
  );
}
export async function dispatchItemsById(db: PoolClient, policy: TrustedPolicyContext, ids: string[]) {
  const rows = await load(db, policy, 'OPS037', 'id=ANY($4::uuid[])', [ids]);
  const byId = new Map(rows.map(row => [row.id,row]));
  return ids.map(key => byId.get(key) ?? missing());
}
export async function dispatchItem(db: PoolClient, p: TrustedPolicyContext, id: string) {
  return (await load(db, p, 'OPS037', 'id=$4', [uuid(id)]))[0] ?? missing();
}
export async function dispatchResources(db: PoolClient, p: TrustedPolicyContext) {
  const policy = await withCurrentCrews(db, p),
    scope = grant(policy, 'OPS037', false).scope;
  const result = await db.query<{ id: string; name: string; crewId: string | null; crewName: string | null }>(
    `SELECT m.id,m.display_name AS name,c.id AS "crewId",c.name AS "crewName"
    FROM members m LEFT JOIN fsm.current_crew_memberships cm ON(cm.tenant_id,cm.member_id)=(m.tenant_id,m.id)
    LEFT JOIN crews c ON(c.tenant_id,c.id)=(cm.tenant_id,cm.crew_id) AND c.retired_at IS NULL
    WHERE m.tenant_id=$1 AND m.state='active' AND ($2='all' OR m.id=$3 OR ($2='crew' AND c.id=ANY($4))) ORDER BY m.display_name,m.id`,
    [p.account.id, scope, p.principal.memberId, policy.principal.crewIds ?? []]
  );
  const crews = (
    await db.query<{ id: string; name: string }>(
      `SELECT id,name FROM crews WHERE tenant_id=$1 AND retired_at IS NULL AND ($2='all' OR id=ANY($3)) ORDER BY name,id`,
      [p.account.id, scope, policy.principal.crewIds ?? []]
    )
  ).rows;
  const region = (await db.query<{timezone:string;weekStart:number}>('SELECT timezone,week_start AS "weekStart" FROM tenants WHERE id=$1',[p.account.id])).rows[0]!;
  return {
    ...region,
    members: result.rows.map(({ id, name }) => ({ id, name })),
    crews: crews.map((c) => ({
      ...c,
      memberIds: result.rows.filter((m) => m.crewId === c.id).map((m) => m.id)
    }))
  };
}
export function dispatchAccess(p: TrustedPolicyContext) {
  const read = decide(p, 'OPS037', false),
    admin = ['owner', 'admin'].includes(p.principal.role ?? '');
  return {
    schedule: read.allowed,
    scope: read.allowed ? read.scope : null,
    edit: decide(p, 'OPS038', true).allowed,
    assign: decide(p, 'OPS043', true).allowed,
    crew: decide(p, 'OPS050', true).allowed,
    optimize: admin && decide(p, 'OPS047', true).allowed,
    findTime: decide(p, 'OPS046', false).allowed
  };
}
