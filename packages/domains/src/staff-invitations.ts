import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { requireAdmin, TeamError, type TeamActor } from './team.ts';
import { hashPassword, verifyPassword } from './identity.ts';
import { enqueueEncryptedMail } from './client-hub-mail.ts';

export type InviteInput = {
  commandId: string;
  name: string;
  email: string;
  role: string;
  locale: 'en' | 'es';
};
export type InvitePreview = {
  tenantId: string;
  memberId: string;
  name: string;
  email: string;
  workspace: string;
  role: string;
  locale: 'en' | 'es';
  existingCredential: boolean;
};
type InvitationRow = {
  member_id: string;
  credential: string | null;
  staff_name: string;
  workspace_name: string;
  email: string;
  role_key: string;
  locale: 'en' | 'es';
};
const digest = (value: string) => createHash('sha256').update(value).digest();
function badLink(): never {
  throw new TeamError('NOT_FOUND', 'This invitation is invalid, expired or already used.');
}
export async function issueStaffInvitation(db: PoolClient, actor: TeamActor, input: InviteInput) {
  await requireAdmin(db, actor, 'team', true);
  const email = input.email.trim().toLowerCase(),
    name = input.name.trim();
  if (
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    !name ||
    name.length > 160 ||
    email.length > 254 ||
    !['en', 'es'].includes(input.locale)
  )
    throw new TeamError('INVALID_INPUT', 'Enter a valid name, email and invitation language.');
  const fingerprint = digest(JSON.stringify([email, name, input.role, input.locale]));
  const prior = (
    await db.query<{ member_id: string; issued_by: string; request_hash: Buffer }>(
      'SELECT member_id,issued_by,request_hash FROM staff_invitations WHERE tenant_id=$1 AND id=$2',
      [actor.tenantId, input.commandId]
    )
  ).rows[0];
  if (prior) {
    if (prior.issued_by !== actor.memberId || !prior.request_hash.equals(fingerprint))
      throw new TeamError('CONFLICT', 'This command was already used.');
    return { invitationId: input.commandId, memberId: prior.member_id, locale: input.locale };
  }
  let member: string | null;
  try {
    member = (
      await db.query<{ id: string | null }>(
        'SELECT fsm.prepare_invited_member($1,$2,$3,$4,$5,$6,$7) AS id',
        [actor.tenantId, actor.memberId, actor.sessionId, email, name, input.role, input.locale]
      )
    ).rows[0].id;
  } catch (e) {
    if ((e as { code?: string }).code === '23514')
      throw new TeamError('CONFLICT', e instanceof Error ? e.message : 'No seats are available.');
    throw e;
  }
  if (!member) throw new TeamError('FORBIDDEN', 'This invitation role is unavailable.');
  await db.query(
    'UPDATE staff_invitations SET revoked_at=now() WHERE tenant_id=$1 AND member_id=$2 AND accepted_at IS NULL AND revoked_at IS NULL',
    [actor.tenantId, member]
  );
  const token = randomBytes(32).toString('base64url');
  await db.query(
    "INSERT INTO staff_invitations(tenant_id,id,member_id,issued_by,request_hash,token_hash,locale,recipient,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()+interval '7 days')",
    [
      actor.tenantId,
      input.commandId,
      member,
      actor.memberId,
      fingerprint,
      digest(token),
      input.locale,
      email,
    ]
  );
  const workspace = (
    await db.query<{ display_name: string }>('SELECT display_name FROM tenants WHERE id=$1', [
      actor.tenantId,
    ])
  ).rows[0].display_name;
  const production = process.env.FSM_HUB_MAIL_MODE === 'production';
  const origin = new URL(process.env.FSM_WEB_ORIGIN ?? 'http://127.0.0.1:3100');
  if (
    (production || process.env.NODE_ENV === 'production') &&
    (!production || !process.env.FSM_WEB_ORIGIN || origin.protocol !== 'https:')
  )
    throw new Error('Configure the production workspace and outbound mail service.');
  const link = origin.origin + '/join#' + actor.tenantId + '.' + token;
  const subject =
    input.locale === 'es'
      ? 'Invitación al equipo de ' + workspace
      : 'Invitation to join ' + workspace;
  const body =
    input.locale === 'es'
      ? 'Hola, ' +
        name +
        '.\n\n' +
        workspace +
        ' te invita a su equipo de Fieldwork. Abre este enlace en los próximos siete días para aceptar la invitación. Si ya tienes credenciales de Fieldwork, utiliza tu contraseña actual.\n\n' +
        link
      : 'Hello ' +
        name +
        ',\n\n' +
        workspace +
        ' invited you to its Fieldwork team. Open this link within seven days to accept. If you already use Fieldwork, enter your existing password.\n\n' +
        link;
  if (production)
    await enqueueEncryptedMail(db, actor.tenantId, { recipient: email, subject, body });
  else
    await db.query(
      'INSERT INTO fsm_hub_mail.local_staff_mailbox(tenant_id,invitation_id,recipient,subject,body_text) VALUES($1,$2,$3,$4,$5)',
      [actor.tenantId, input.commandId, email, subject, body]
    );
  await db.query(
    "INSERT INTO audit_events(tenant_id,actor_id,actor_type,event_type,object_type,object_id,safe_diff,request_id) VALUES($1,$2,'member','member.invitation_issued','member',$3,$4,$5)",
    [
      actor.tenantId,
      actor.memberId,
      member,
      { locale: input.locale, role: input.role },
      input.commandId,
    ]
  );
  await db.query('UPDATE tenants SET policy_epoch=policy_epoch+1 WHERE id=$1', [actor.tenantId]);
  return { invitationId: input.commandId, memberId: member, locale: input.locale };
}
export async function invitationRoster(db:PoolClient,actor:TeamActor){
 await requireAdmin(db,actor,'team',false);
 const capacity=await db.query<{total:number;used:number}>(`SELECT included_seats+extra_seats AS total,
 (SELECT count(*)::int FROM members WHERE tenant_id=$1 AND state IN ('active','invited')) AS used
 FROM subscriptions WHERE tenant_id=$1 AND valid_during @> statement_timestamp() AND state IN ('paid','trial')`,[actor.tenantId]);
 const invitations=await db.query<{memberId:string;email:string;expiresAt:Date;expired:boolean}>(`SELECT member_id AS "memberId", recipient AS email,
 expires_at AS "expiresAt",expires_at<=statement_timestamp() AS expired FROM staff_invitations WHERE tenant_id=$1 AND accepted_at IS NULL AND revoked_at IS NULL ORDER BY issued_at,id`,[actor.tenantId]);
 return {...capacity.rows[0],invitations:invitations.rows};
}
async function lookup(pool: Pool, tenantId: string, token: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) badLink();
  const row = (
    await pool.query<InvitationRow>('SELECT * FROM fsm.preview_staff_invitation($1,$2)', [
      tenantId,
      digest(token),
    ])
  ).rows[0];
  if (!row) badLink();
  return row;
}
export async function previewStaffInvitation(
  pool: Pool,
  tenantId: string,
  token: string
): Promise<InvitePreview> {
  const r = await lookup(pool, tenantId, token);
  return {
    tenantId,
    memberId: r.member_id,
    name: r.staff_name,
    workspace: r.workspace_name,
    email: r.email,
    role: r.role_key,
    locale: r.locale,
    existingCredential: r.credential !== null,
  };
}
export async function acceptStaffInvitation(
  pool: Pool,
  tenantId: string,
  token: string,
  password: string
) {
  const row = await lookup(pool, tenantId, token);
  let next: string | null = null;
  if (row.credential) {
    if (!(await verifyPassword(password, row.credential)))
      throw new TeamError('FORBIDDEN', 'The existing password was not accepted.');
  } else {
    try {
      next = await hashPassword(password);
    } catch {
      throw new TeamError('INVALID_INPUT', 'Choose a password of at least 15 characters.');
    }
  }
  const accessToken = 'fs1.' + tenantId.toLowerCase() + '.' + randomBytes(32).toString('base64url');
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenantId]);
    const accepted = (
      await db.query<{ expires_at: Date; member_id: string; locale: string }>(
        'SELECT * FROM fsm.accept_staff_invitation($1,$2,$3,$4,$5)',
        [tenantId, digest(token), row.credential, next, digest(accessToken)]
      )
    ).rows[0];
    if (!accepted) badLink();
    await db.query('COMMIT');
    return {
      accessToken,
      expiresAt: accepted.expires_at.toISOString(),
      tenantId,
      memberId: accepted.member_id,
      locale: accepted.locale,
    };
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
