import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import authorization from '../../../architecture/authorization.json' with {type:'json'};

export interface TeamActor { tenantId: string; memberId: string; sessionId: string }
export type TeamRole = 'owner' | 'admin' | 'manager' | 'crew_lead' | 'senior_field_crew' | 'field_crew';
export type MemberState = 'active' | 'invited' | 'deactivated';
export interface TeamMember {
  id: string;
  displayName: string;
  role: TeamRole;
  state: MemberState;
  preferredLocale: string;
}
export interface RegionalSettings {
  country: string;
  currency: string;
  timezone: string;
  weekStart: number;
  dateFormat: string;
  hourCycle: number;
}
type PermissionEffect = 'allow' | 'deny' | 'inherit';
type PermissionScope = 'all' | 'own' | 'assigned' | 'crew';
interface PermissionSelection {
  memberId: string;
  capability: string;
  action: string;
  effect: PermissionEffect;
  scope: PermissionScope | null;
}
export type PermissionInput = Omit<PermissionSelection,'scope'> & {requestId: string; scope?: PermissionScope | null};
type MemberCommand = {memberId: string; requestId: string};

export class TeamError extends Error {
  code: 'FORBIDDEN' | 'NOT_FOUND' | 'INVALID_INPUT' | 'CONFLICT';
  constructor(code: TeamError['code'], message: string) { super(message); this.code = code; }
}

const editableRoles = new Set(['field_crew', 'senior_field_crew', 'crew_lead', 'manager', 'admin']);
const scopes = new Set(['all','assigned','own','crew']);
const formats = new Set(['YYYY-MM-DD','MM/DD/YYYY','DD/MM/YYYY','DD.MM.YYYY','DD-MM-YYYY','MM-DD-YYYY']);
const regionsProjection = 'country,currency,timezone,week_start AS "weekStart",date_format AS "dateFormat",hour_cycle AS "hourCycle"';
const memberProjection = 'id,display_name AS "displayName",role_key AS role,state,preferred_locale AS "preferredLocale",technician_bio AS "technicianBio",avatar_asset_id AS "avatarAssetId"';
const uuidForm = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuid(value: string): string {
  if (typeof value !== 'string' || !uuidForm.test(value)) throw new TeamError('INVALID_INPUT','A UUID is required.');
  return value.toLowerCase();
}

// Caller owns BEGIN/COMMIT and binds fsm.tenant_id from a verified session.
// Serialize changes on the tenant before rechecking active membership. The fresh
// check also enforces immediate revocation when policy was read earlier in the request.
export async function requireAdmin(db: PoolClient, actor: TeamActor, capability: 'team' | 'settings', write: boolean) {
  const tenant = await db.query(
    `SELECT id FROM tenants WHERE id=$1 AND id=fsm.tenant_id() AND access_state='open'
     ${write ? 'FOR UPDATE' : ''}`, [actor.tenantId]);
  if (!tenant.rowCount) throw new TeamError('FORBIDDEN','This account is unavailable.');
  const active = await db.query(
    `SELECT m.role_key FROM members m
      JOIN access_sessions s ON (s.tenant_id,s.member_id)=(m.tenant_id,m.id)
      JOIN role_capabilities r ON r.role_key=m.role_key AND r.capability=$4 AND r.action='configure'
      LEFT JOIN member_permissions p ON (p.tenant_id,p.member_id)=(m.tenant_id,m.id)
           AND p.capability=r.capability AND p.action=r.action
     WHERE m.tenant_id=$1 AND m.id=$2 AND s.id=$3 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
       AND m.state='active' AND m.role_key IN ('owner','admin') AND p.effect IS DISTINCT FROM 'deny'
       AND EXISTS (SELECT FROM subscriptions WHERE tenant_id=m.tenant_id AND state IN ('paid','trial')
                    AND valid_during @> clock_timestamp()) FOR SHARE OF s,m`, [actor.tenantId,actor.memberId,actor.sessionId,capability]);
  if (!active.rowCount) throw new TeamError('FORBIDDEN','Active administrator access is required.');
  return active.rows[0].role_key as TeamRole;
}

type MutationResult<T> = {value: T; diff?: Record<string,unknown>; deactivatedIdentity?: string};
export async function teamCommand<T>(
  db: PoolClient, actor: TeamActor, capability: 'team' | 'settings', operation: string, requestId: string,
  objectType: 'member' | 'tenant', objectId: string, input: readonly unknown[],
  apply: (actorRole: TeamRole) => Promise<MutationResult<T>>,
): Promise<T> {
  const key = uuid(requestId);
  const actorRole = await requireAdmin(db,actor,capability,true);
  // Callers supply an ordered tuple of validated primitives, stable across input field order.
  const digest = createHash('sha256').update(JSON.stringify([operation,objectId,...input])).digest();
  const previous = (await db.query<{member_id: string; input_hash: Buffer; response: T}>(
    'SELECT member_id,input_hash,response FROM team_command_receipts WHERE tenant_id=$1 AND id=$2',
    [actor.tenantId,key])).rows[0];
  if (previous) {
    if (previous.member_id !== actor.memberId || !previous.input_hash.equals(digest)) {
      throw new TeamError('CONFLICT','This request ID was used for a different change.');
    }
    return previous.response;
  }
  const { value, diff, deactivatedIdentity } = await apply(actorRole);
  if (diff) {
    const epoch = (await db.query<{policy_epoch: string}>(
      'UPDATE tenants SET policy_epoch=policy_epoch+1 WHERE id=$1 RETURNING policy_epoch', [actor.tenantId])).rows[0]!.policy_epoch;
    await db.query(
      `INSERT INTO audit_events(tenant_id,actor_id,actor_type,event_type,object_type,object_id,safe_diff,request_id)
       VALUES($1,$2,'member',$3,$4,$5,$6,$7)`,[actor.tenantId,actor.memberId,operation,objectType,objectId,diff,key]);
    if (deactivatedIdentity) {
      await db.query(
        `INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id)
         VALUES($1,'identity.member.deactivated','member',$2,$3,
           jsonb_build_object('memberId',$2::uuid,'identityId',$4::uuid,'policyEpoch',$3::bigint),$5)`,
        [actor.tenantId,objectId,epoch,deactivatedIdentity,key]);
    }
  }
  await db.query(
    'INSERT INTO team_command_receipts(tenant_id,id,member_id,input_hash,response) VALUES($1,$2,$3,$4,$5)',
    [actor.tenantId,key,actor.memberId,digest,value]);
  return value;
}

async function target(db: PoolClient, tenantId: string, memberId: string) {
  const result = (await db.query<TeamMember & {identityId: string; activated: boolean}>(
    `SELECT ${memberProjection},identity_id AS "identityId",activated_at IS NOT NULL AS activated
       FROM members WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, [tenantId,memberId])).rows[0];
  if (!result) throw new TeamError('NOT_FOUND','Member does not exist in this account.');
  if (result.role === 'owner') throw new TeamError('FORBIDDEN','Ownership changes require the ownership transfer workflow.');
  return result;
}

function projection(row: TeamMember): TeamMember {
  return {id:row.id,displayName:row.displayName,role:row.role,state:row.state,preferredLocale:row.preferredLocale};
}

export async function updateTechnicianProfile(
  db: PoolClient,
  actor: TeamActor,
  input: MemberCommand & {
    technicianBio?: string | null;
    avatarAssetId?: string | null;
    avatarBase64?: string | null;
  },
) {
  const member = uuid(input.memberId),
    bio = input.technicianBio?.trim() || null,
    avatar = input.avatarAssetId ? uuid(input.avatarAssetId) : null;
  if (bio && bio.length > 800)
    throw new TeamError('INVALID_INPUT', 'Use a technician bio of up to 800 characters.');
  return teamCommand(
    db,
    actor,
    'team',
    'member.arrival_profile_updated',
    input.requestId,
    'member',
    member,
    [
      input.technicianBio !== undefined,
      bio,
      input.avatarAssetId !== undefined,
      avatar,
      input.avatarBase64 ? createHash('sha256').update(input.avatarBase64).digest('hex') : null,
    ],
    async () => {
      let photoId = avatar;
      if (input.avatarBase64) {
        if (input.avatarBase64.length > 1500000)
          throw new TeamError('INVALID_INPUT', 'Choose an image smaller than 1 MB.');
        const { default: sharp } = await import('sharp');
        const bytes = Buffer.from(input.avatarBase64, 'base64');
        const image = sharp(bytes, { limitInputPixels: 32000000, failOn: 'warning' });
        const meta = await image.metadata();
        if (!['png', 'jpeg', 'webp'].includes(meta.format ?? ''))
          throw new TeamError('INVALID_INPUT', 'Choose a PNG, JPEG or WebP photo.');
        const preview = await image
          .rotate()
          .resize(256, 256, { fit: 'cover' })
          .jpeg({ quality: 82 })
          .toBuffer();
        photoId = (
          await db.query(
            `INSERT INTO media_assets(tenant_id,created_by,storage_key,byte_length,mime_type,display_name,sha256,scan_state)
        VALUES($1,$2,$3,$4,'image/jpeg','Arrival profile photo',$5,'ready') RETURNING id`,
            [
              actor.tenantId,
              actor.memberId,
              'arrival/' + input.requestId,
              preview.length,
              createHash('sha256').update(preview).digest(),
            ],
          )
        ).rows[0].id;
        await db.query(
          "INSERT INTO quote_asset_content(tenant_id,id,preview,preview_mime) VALUES($1,$2,$3,'image/jpeg')",
          [actor.tenantId, photoId, preview],
        );
      }
      const photo = photoId
        ? await (await import('./service-notices.ts')).arrivalAvatar(db, actor.tenantId, photoId!)
        : null;
      const value = (
        await db.query(
          'UPDATE members SET technician_bio=CASE WHEN $5 THEN $3 ELSE technician_bio END,avatar_asset_id=CASE WHEN $6 THEN $4 ELSE avatar_asset_id END,avatar_preview=CASE WHEN $6 THEN $7 ELSE avatar_preview END WHERE tenant_id=$1 AND id=$2 RETURNING id,technician_bio "technicianBio",avatar_asset_id "avatarAssetId"',
          [
            actor.tenantId,
            member,
            bio,
            photoId,
            input.technicianBio !== undefined,
            input.avatarAssetId !== undefined || !!input.avatarBase64,
            photo,
          ],
        )
      ).rows[0];
      if (!value) throw new TeamError('NOT_FOUND', 'Technician unavailable.');
      return { value, diff: { profileUpdated: true } };
    },
  );
}
export async function listTeamMembers(db: PoolClient, actor: TeamActor, options: {limit?: number; afterId?: string | null} = {}): Promise<TeamMember[]> {
  await requireAdmin(db,actor,'team',false);
  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit<1 || limit>100) throw new TeamError('INVALID_INPUT','Limit must be 1 to 100.');
  return (await db.query<TeamMember>(
    `SELECT ${memberProjection} FROM members WHERE tenant_id=$1 AND ($2::uuid IS NULL OR id>$2)
     ORDER BY id LIMIT $3`, [actor.tenantId,options.afterId == null ? null : uuid(options.afterId),limit])).rows;
}

export async function assignTeamRole(db: PoolClient, actor: TeamActor, input: MemberCommand & {role: string}): Promise<TeamMember> {
  const id = uuid(input.memberId);
  if (!editableRoles.has(input.role)) throw new TeamError('INVALID_INPUT','Select an assignable team role.');
  return teamCommand(db,actor,'team','member.role_assigned',input.requestId,'member',id,[input.role],async (actorRole) => {
    const member = await target(db,actor.tenantId,id);
    if (actorRole !== 'owner' && (input.role === 'admin' || member.role === 'admin'))
      throw new TeamError('FORBIDDEN','Only the owner can manage administrators.');
    if (member.role===input.role) return {value:projection(member)};
    const next = (await db.query<TeamMember>(
      `UPDATE members SET role_key=$3 WHERE tenant_id=$1 AND id=$2 RETURNING ${memberProjection}`, [actor.tenantId,id,input.role])).rows[0]!;
    return {value:next,diff:{from:member.role,to:next.role}};
  });
}

async function changeState(db: PoolClient, actor: TeamActor, input: MemberCommand, activate: boolean): Promise<TeamMember> {
  const id=uuid(input.memberId);
  return teamCommand(db,actor,'team',activate ? 'member.reactivated' : 'member.deactivated',input.requestId,'member',id,[],async (actorRole) => {
    const member = await target(db,actor.tenantId,id);
    if (actorRole !== 'owner' && member.role === 'admin')
      throw new TeamError('FORBIDDEN','Only the owner can manage administrators.');
    if (activate !== (member.state==='deactivated')) return {value:projection(member)};
    const state = activate ? (member.activated ? 'active' : 'invited') : 'deactivated';
    const readOrigin = async () => (await db.query('SELECT fsm.shared_seat_origin($1,$2) id',[actor.tenantId,id])).rows[0].id;
    const originBefore = await readOrigin();
    let next: TeamMember;
    try {
      next = (await db.query<TeamMember>(
        `UPDATE members SET activated_at=CASE WHEN state='active' THEN COALESCE(activated_at,invited_at) ELSE activated_at END,
              state=$3, deactivated_at=CASE WHEN $3='deactivated' THEN now() END
          WHERE tenant_id=$1 AND id=$2 RETURNING ${memberProjection}`,[actor.tenantId,id,state])).rows[0]!;
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code==='23514') throw new TeamError('CONFLICT',error.message);
      throw error;
    }
    const originAfter = await readOrigin();
    return {value:next,diff:{from:member.state,to:next.state,...(originAfter!==originBefore?{managementFrom:originBefore,managementTo:originAfter}:{})},deactivatedIdentity:activate ? undefined : member.identityId};
  });
}
export function deactivateTeamMember(db: PoolClient, actor: TeamActor, input: MemberCommand) {
  return changeState(db,actor,input,false);
}
export function reactivateTeamMember(db: PoolClient, actor: TeamActor, input: MemberCommand) {
  return changeState(db,actor,input,true);
}

// Toggle families are the administrator-configurable operational grants. Validate
// the action against the seeded catalog as well, so an arbitrary resource/action
// pair cannot become an effective grant. Hard role ceilings stay with the policy engine.
const configurableResources = new Set(['clients','properties','requests','quotes','jobs','visits','invoices',
  'checklists','notes','media','schedule','expenses','timesheets','reports','pricing','pipeline','marketing',
  'activity','history','payments','exports']);
type Binding = {resource: string; action: string; paths: readonly {principal: string; roleCeiling?: readonly string[]}[]};
const roleCeilings = new Map<string, Set<string>>();
for (const binding of Object.values<Binding>(authorization.bindings)) {
  const key = binding.resource + '/' + binding.action;
  const roles = roleCeilings.get(key) ?? new Set<string>();
  for (const path of binding.paths) {
    if (path.principal==='member') for (const role of path.roleCeiling ?? []) roles.add(role);
  }
  roleCeilings.set(key,roles);
}
export async function memberPermissionOptions(db: PoolClient, actor: TeamActor, input: {memberId: string}) {
  await requireAdmin(db,actor,'team',false);
  const id = uuid(input.memberId);
  const subject = (await db.query('SELECT role_key FROM members WHERE tenant_id=$1 AND id=$2',[actor.tenantId,id])).rows[0];
  if(!subject) throw new TeamError('NOT_FOUND','Member unavailable.');
  const rows = (await db.query(`SELECT a.capability,a.action,p.effect,p.scope,base.scope AS "presetScope"
    FROM (SELECT DISTINCT capability,action FROM role_capabilities WHERE capability=ANY($4::text[])) a
    LEFT JOIN role_capabilities base ON base.role_key=$3 AND (base.capability,base.action)=(a.capability,a.action)
    LEFT JOIN member_permissions p ON p.tenant_id=$1 AND p.member_id=$2 AND (p.capability,p.action)=(a.capability,a.action)
    ORDER BY a.capability,a.action`,[actor.tenantId,id,subject.role_key,[...configurableResources]])).rows;
  return rows.map(r=>({...r,effect:r.effect ?? 'inherit',canAllow:roleCeilings.get(r.capability+'/'+r.action)?.has(subject.role_key) ?? true}));
}
export async function setMemberPermission(db: PoolClient, actor: TeamActor, input: PermissionInput, originSessionId?:string): Promise<PermissionSelection> {
  const id=uuid(input.memberId);
  if (id === actor.memberId.toLowerCase()) throw new TeamError('FORBIDDEN','A member cannot change their own permissions.');
  const {capability,action,effect}=input;
  const scope=input.scope ?? null;
  if (!configurableResources.has(capability) || !['allow','deny','inherit'].includes(effect)
      || (effect==='allow' ? !scope || !scopes.has(scope) : scope!==null)) {
    throw new TeamError('INVALID_INPUT','Invalid operational permission, effect or scope.');
  }
  const origin=(await db.query('SELECT fsm.shared_seat_origin($1,$2) origin',[actor.tenantId,id])).rows[0].origin;
  if(origin!==actor.tenantId && (!originSessionId || !(await db.query('SELECT fsm.verify_original_seat_admin($1,$2,$3) allowed',[originSessionId,actor.sessionId,id])).rows[0].allowed)){
    throw new TeamError('FORBIDDEN','Manage this shared teammate from the workspace that originally invited them.');
  }
  return teamCommand(db,actor,'team','member.permission_changed',input.requestId,'member',id,[capability,action,effect,scope],async (actorRole) => {
    const member = await target(db,actor.tenantId,id);
    if (actorRole !== 'owner' && member.role === 'admin')
      throw new TeamError('FORBIDDEN','Only the owner can manage administrators.');
    const eligibleRoles = roleCeilings.get(capability + '/' + action);
    if (effect==='allow' && eligibleRoles && !eligibleRoles.has(member.role)) {
      throw new TeamError('INVALID_INPUT','The role ceiling excludes this operational permission.');
    }
    const catalog=await db.query('SELECT 1 FROM role_capabilities WHERE capability=$1 AND action=$2 LIMIT 1',[capability,action]);
    if (!catalog.rowCount) throw new TeamError('INVALID_INPUT','Unknown capability/action combination.');
    const old=(await db.query<{scope:string|null;effect:string}>(
      'SELECT scope,effect FROM member_permissions WHERE tenant_id=$1 AND member_id=$2 AND capability=$3 AND action=$4',
      [actor.tenantId,id,capability,action])).rows[0];
    const value={memberId:id,capability,action,effect,scope};
    if ((old?.effect ?? 'inherit')===effect && (old?.scope ?? null)===scope) return {value};
    if (effect==='inherit') {
      await db.query('DELETE FROM member_permissions WHERE tenant_id=$1 AND member_id=$2 AND capability=$3 AND action=$4',
        [actor.tenantId,id,capability,action]);
    } else {
      await db.query(
        `INSERT INTO member_permissions(tenant_id,member_id,capability,action,effect,scope,changed_by) VALUES($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT(tenant_id,member_id,capability,action) DO UPDATE SET effect=EXCLUDED.effect,scope=EXCLUDED.scope,changed_by=EXCLUDED.changed_by`,
        [actor.tenantId,id,capability,action,effect,scope,actor.memberId]);
    }
    return {value,diff:{capability,action,from:old ?? {effect:'inherit'},to:{effect,scope},...(originSessionId?{originalTenant:origin,originSessionId}:{})}};
  });
}

export async function getRegionalSettings(db: PoolClient, actor: TeamActor): Promise<RegionalSettings> {
  await requireAdmin(db,actor,'settings',false);
  return (await db.query<RegionalSettings>(`SELECT ${regionsProjection} FROM tenants WHERE id=$1`,[actor.tenantId])).rows[0]!;
}

export async function updateRegionalSettings(db: PoolClient, actor: TeamActor, input: Partial<RegionalSettings> & {requestId: string; expected?: Partial<RegionalSettings>}): Promise<RegionalSettings> {
  const fields = ['country','currency','timezone','weekStart','dateFormat','hourCycle'] as const;
  if (!fields.some(field=>input[field]!==undefined) || fields.some(field=>input[field]===null)) {
    throw new TeamError('INVALID_INPUT','Supply at least one valid regional setting.');
  }
  const fingerprint: unknown[] = fields.map(f=>input[f] ?? null);
  if (input.expected !== undefined) {
    if (!input.expected || fields.some(f => (input[f] !== undefined) !== (input.expected![f] !== undefined) || input.expected![f] === null)) {
      throw new TeamError('INVALID_INPUT','Expected values must describe the settings being changed.');
    }
    fingerprint.push(fields.map(f => input.expected![f] ?? null));
  }
  return teamCommand(db,actor,'settings','tenant.region_changed',input.requestId,'tenant',actor.tenantId,fingerprint,async () => {
    const old=(await db.query<RegionalSettings>(`SELECT ${regionsProjection} FROM tenants WHERE id=$1`,[actor.tenantId])).rows[0]!;
    // teamCommand holds the tenant row lock. Compare only the fields the operator edited.
    if (input.expected && fields.some(f => input[f] !== undefined && old[f] !== input.expected![f])) {
      throw new TeamError('CONFLICT','Another administrator changed these settings. Reload the latest values and review your edit.');
    }
    const country=input.country ?? old.country;
    const pair=(await db.query<{currency:string}>('SELECT currency FROM regional_defaults WHERE country=$1',[country])).rows[0];
    if (!pair || (input.currency!==undefined && input.currency!==pair.currency)) {
      throw new TeamError('INVALID_INPUT','Currency must match a supported country.');
    }
    const timezone=input.timezone ?? old.timezone;
    const weekStart=input.weekStart ?? old.weekStart;
    const dateFormat=input.dateFormat ?? old.dateFormat;
    const hourCycle=input.hourCycle ?? old.hourCycle;
    if (!Number.isInteger(weekStart) || weekStart<1 || weekStart>7 || ![12,24].includes(hourCycle) || !formats.has(dateFormat)) {
      throw new TeamError('INVALID_INPUT','Invalid calendar or time format.');
    }
    if (timezone!==old.timezone && !(await db.query('SELECT FROM pg_timezone_names WHERE name=$1',[timezone])).rowCount) {
      throw new TeamError('INVALID_INPUT','Unknown IANA time zone.');
    }
    const value: RegionalSettings={country,currency:pair.currency,timezone,weekStart,dateFormat,hourCycle};
    if (fields.every(k=>value[k]===old[k])) return {value};
    await db.query(`UPDATE tenants SET country=$2,currency=$3,timezone=$4,week_start=$5,date_format=$6,hour_cycle=$7 WHERE id=$1`,
      [actor.tenantId,country,pair.currency,timezone,weekStart,dateFormat,hourCycle]);
    return {value,diff:{from:old,to:value}};
  });
}
