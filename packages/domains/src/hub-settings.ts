import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { saveBrandLogo } from './brand-logo.ts';
import { HubError } from './client-hub.ts';
import { authorize, authorizeNamed, type TrustedPolicyContext } from '../../policy/src/index.ts';

interface Settings {
  revision: number;
  name: string;
  contact: string | null;
  logoId: string | null;
  showQuotes: boolean;
  showInvoices: boolean;
  showVisitTimes: boolean;
  showAssignedStaff: boolean;
  showReferrals: boolean;
  referralMessage: string | null;
}
type Edit = Omit<Settings, 'logoId' | 'revision'> & {
  expectedRevision: number;
  logoBase64?: string | null;
  removeLogo?: boolean;
};
function requireConfiguration(ctx: TrustedPolicyContext) {
  const target = { id: ctx.account.id, tenantId: ctx.account.id };
  if (!authorize(ctx, { surface: 'api', featureId: 'OPS124', operation: 'read', target }).allowed)
    throw new HubError('FORBIDDEN', 'Administrator access is required.');
}
export async function readHubSettings(db: PoolClient, ctx: TrustedPolicyContext): Promise<Settings> {
  requireConfiguration(ctx);
  const result = await db.query<Settings>(
    `SELECT coalesce(s.revision,0) revision,coalesce(s.public_business_name,t.display_name) name,
    s.public_contact contact,s.logo_asset_id AS "logoId",coalesce(s.show_quotes,true) AS "showQuotes",coalesce(s.show_invoices,true) AS "showInvoices",
    coalesce(s.show_visit_times,true) AS "showVisitTimes",coalesce(s.show_assigned_staff,true) AS "showAssignedStaff",
    coalesce(s.show_referrals,false) AS "showReferrals",s.referral_message AS "referralMessage"
    FROM tenants t LEFT JOIN portal_settings s ON s.tenant_id=t.id WHERE t.id=$1`,
    [ctx.account.id]
  );
  if (!result.rowCount) throw new HubError('NOT_FOUND', 'Workspace unavailable.');
  return result.rows[0];
}
function clean(value: unknown, max: number, required = false) {
  if (value != null && typeof value !== 'string') throw new HubError('INVALID_INPUT', 'Invalid text.');
  const clean = typeof value === 'string' ? value.trim() : '';
  if (clean.length > max || (required && !clean))
    throw new HubError('INVALID_INPUT', 'Check the business name and text length.');
  return clean || null;
}
export async function saveHubSettings(
  db: PoolClient,
  ctx: TrustedPolicyContext,
  edit: Edit
): Promise<Settings> {
  if (
    !authorizeNamed(ctx, 'saveHubSettings', {
      surface: 'api',
      featureId: 'OPS124',
      operation: 'write',
      target: { tenantId: ctx.account.id, id: ctx.account.id }
    }).allowed
  )
    throw new HubError('FORBIDDEN', 'Administrator access is required.');
  const previous = await readHubSettings(db, ctx);
  if (edit.expectedRevision !== previous.revision)
    throw new HubError('CONFLICT', 'Settings changed. Reload the latest settings before saving.');
  const flags = [
    'showQuotes',
    'showInvoices',
    'showVisitTimes',
    'showAssignedStaff',
    'showReferrals'
  ] as const;
  if (flags.some((key) => typeof edit[key] !== 'boolean') || (edit.logoBase64 && edit.removeLogo))
    throw new HubError('INVALID_INPUT', 'Invalid Client Hub preferences.');
  const member = ctx.principal.memberId;
  if (!member) throw new HubError('FORBIDDEN', 'Administrator access is required.');
  const name = clean(edit.name, 160, true)!,
    contact = clean(edit.contact, 500),
    referral = clean(edit.referralMessage, 1000);
  const logoId = edit.logoBase64
    ? await saveBrandLogo(db, ctx.account.id, member, edit.logoBase64)
    : edit.removeLogo
      ? null
      : previous.logoId;
  if (
    previous.name === name &&
    previous.contact === contact &&
    previous.referralMessage === referral &&
    previous.logoId === logoId &&
    flags.every((k) => previous[k] === edit[k])
  )
    return previous;
  const updated = await db.query<{ id: string }>(
    `INSERT INTO portal_settings(tenant_id,public_business_name,public_contact,logo_asset_id,
     show_quotes,show_invoices,show_visit_times,show_assigned_staff,show_referrals,referral_message)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(tenant_id) DO UPDATE SET public_business_name=excluded.public_business_name,
     public_contact=excluded.public_contact,logo_asset_id=excluded.logo_asset_id,show_quotes=excluded.show_quotes,
     show_invoices=excluded.show_invoices,show_visit_times=excluded.show_visit_times,show_assigned_staff=excluded.show_assigned_staff,
     show_referrals=excluded.show_referrals,referral_message=excluded.referral_message,revision=portal_settings.revision+1
     WHERE portal_settings.revision=$11 RETURNING id`,
    [ctx.account.id, name, contact, logoId, ...flags.map((k) => edit[k]), referral, edit.expectedRevision]
  );
  if (!updated.rowCount) throw new HubError('CONFLICT', 'Settings changed. Reload before saving.');
  const current = await readHubSettings(db, ctx);
  const changed = Object.keys(current).filter(
    (k) => k !== 'revision' && current[k as keyof Settings] !== previous[k as keyof Settings]
  );
  await db.query(
    `INSERT INTO audit_events(tenant_id,actor_id,actor_type,event_type,object_type,object_id,safe_diff,request_id)
    VALUES($1,$2,'member','portal.settings.changed','portal_settings',$3,$4,$5)`,
    [ctx.account.id, member, updated.rows[0].id, { changed, revision: current.revision }, randomUUID()]
  );
  return current;
}

export async function listHubStaffPortraits(db: PoolClient, ctx: TrustedPolicyContext) {
  requireConfiguration(ctx);
  return (
    await db.query<{ memberId: string; name: string; hasPhoto: boolean; revision: number }>(
      `SELECT m.id AS "memberId", m.display_name AS name,
     p.asset_id IS NOT NULL AS "hasPhoto",coalesce(p.revision,0) AS revision FROM members m LEFT JOIN portal_staff_portraits p
     ON (p.tenant_id,p.member_id)=(m.tenant_id,m.id) WHERE m.tenant_id=$1 AND m.state='active' ORDER BY m.display_name,m.id`,
      [ctx.account.id]
    )
  ).rows;
}
export async function saveHubStaffPortrait(
  db: PoolClient,
  ctx: TrustedPolicyContext,
  input: { memberId: string; expectedRevision: number; image?: string | null }
) {
  requireConfiguration(ctx);
  const member = ctx.principal.memberId;
  if (
    !member ||
    !authorizeNamed(ctx, 'saveHubSettings', {
      surface: 'api',
      featureId: 'OPS124',
      operation: 'write',
      target: { tenantId: ctx.account.id, id: ctx.account.id }
    }).allowed
  )
    throw new HubError('FORBIDDEN', 'Administrator access is required.');
  const target = (await listHubStaffPortraits(db, ctx)).find((x) => x.memberId === input.memberId);
  if (!target) throw new HubError('NOT_FOUND', 'Team member unavailable.');
  if (input.expectedRevision !== target.revision)
    throw new HubError('CONFLICT', 'The photo has changed. Reload before saving.');
  if (!input.image && !target.hasPhoto) return target;
  const asset = input.image
    ? await saveBrandLogo(db, ctx.account.id, member, input.image, 'Team portrait')
    : null;
  await db.query(
    `INSERT INTO portal_staff_portraits(tenant_id,member_id,asset_id) VALUES($1,$2,$3)
    ON CONFLICT(tenant_id,member_id) DO UPDATE SET asset_id=excluded.asset_id,revision=portal_staff_portraits.revision+1`,
    [ctx.account.id, input.memberId, asset]
  );
  await db.query(
    `INSERT INTO audit_events(tenant_id,actor_id,actor_type,event_type,object_type,object_id,safe_diff,request_id)
    VALUES($1,$2,'member','portal.portrait.changed','member',$3,$4,$5)`,
    [ctx.account.id, member, input.memberId, { hasPhoto: !!asset }, randomUUID()]
  );
  return { ...target, hasPhoto: !!asset, revision: target.revision + 1 };
}
