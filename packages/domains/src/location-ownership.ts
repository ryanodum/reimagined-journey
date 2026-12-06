import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { TrustedPolicyContext } from '../../policy/src/types.ts';
import { grantedScope } from '../../policy/src/facts.ts';
import { verifyPassword, type IdentityPrincipal } from './identity.ts';
import { TeamError } from './team.ts';
import { enqueueEncryptedMail } from './client-hub-mail.ts';

type Transfer = { requestId: string; successorId: string };
const digest = (code: string) => createHash('sha256').update(code).digest();
const deny = (): never => {
  throw new TeamError('FORBIDDEN', 'Current owner verification is required.');
};
function currentOwner(p: TrustedPolicyContext) {
  if (
    p.account.access !== 'open' ||
    p.principal.role !== 'owner' ||
    grantedScope(p.grants, 'ownership', 'transfer') !== 'all'
  )
    deny();
}
async function requireTarget(db: PoolClient, a: IdentityPrincipal, successorId: string) {
  const target = (
    await db.query<{ name: string; workspace: string; locale: string }>(
      `
    SELECT m.display_name AS name,t.display_name AS workspace,owner.preferred_locale AS locale
    FROM members m JOIN tenants t ON t.id=m.tenant_id JOIN members owner ON owner.tenant_id=t.id AND owner.id=$4
    WHERE m.tenant_id=$1 AND m.id=$2 AND m.state='active' AND m.identity_id<>$3 AND m.role_key<>'owner'
    FOR UPDATE OF m`,
      [a.tenantId, successorId, a.identityId, a.memberId],
    )
  ).rows[0];
  if (!target) throw new TeamError('CONFLICT', 'Select a different active team member in this workspace.');
  return target;
}
// withStaffContext takes the tenant lock before resolving role and membership for both commands.
export async function beginOwnership(
  db: PoolClient,
  p: TrustedPolicyContext,
  a: IdentityPrincipal,
  identity: Pool,
  i: Transfer & { password: string },
) {
  currentOwner(p);
  const person = (
    await identity.query<{ email: string; password_hash: string }>(
      'SELECT email,password_hash FROM identities WHERE id=$1',
      [a.identityId],
    )
  ).rows[0];
  if (!person || !(await verifyPassword(i.password, person.password_hash))) deny();
  const target = await requireTarget(db, a, i.successorId);
  const prior = (
    await db.query(
      'SELECT previous_owner,next_owner,session_id,expires_at,cancelled_at FROM location_ownership_transfers WHERE tenant_id=$1 AND id=$2',
      [a.tenantId, i.requestId],
    )
  ).rows[0];
  if (prior) {
    if (
      prior.previous_owner !== a.memberId ||
      prior.next_owner !== i.successorId ||
      prior.session_id !== a.sessionId ||
      prior.cancelled_at
    )
      throw new TeamError('CONFLICT', 'Start a new ownership transfer.');
    return { expiresAt: prior.expires_at };
  }
  const recent = await db.query(
    "SELECT 1 FROM location_ownership_transfers WHERE tenant_id=$1 AND previous_owner=$2 AND issued_at>now()-interval '10 minutes' LIMIT 5",
    [a.tenantId, a.memberId],
  );
  if (recent.rowCount === 5) throw new TeamError('CONFLICT', 'Wait before requesting another transfer code.');
  await db.query(
    `UPDATE location_ownership_transfers SET cancelled_at=clock_timestamp()
    WHERE tenant_id=$1 AND previous_owner=$2 AND next_owner=$3 AND session_id=$4 AND completed_at IS NULL AND cancelled_at IS NULL`,
    [a.tenantId, a.memberId, i.successorId, a.sessionId],
  );
  const code = randomBytes(16).toString('hex').toUpperCase();
  const issued = (
    await db.query(
      `INSERT INTO location_ownership_transfers(tenant_id,id,previous_owner,next_owner,session_id,proof_hash,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '10 minutes') RETURNING expires_at`,
      [a.tenantId, i.requestId, a.memberId, i.successorId, a.sessionId, digest(code)],
    )
  ).rows[0];
  const spanish = target.locale === 'es';
  const subject = spanish
    ? 'Confirmar la transferencia de titularidad'
    : 'Confirm workspace ownership transfer';
  const body = spanish
    ? `Confirma la transferencia de titularidad de ${target.workspace} a ${target.name}. Tu función pasará a ser de administración.\n\nCódigo de verificación: ${code}\n\nEste código caduca en diez minutos. Si no solicitaste la transferencia, ponte en contacto con quien administra el espacio de trabajo.`
    : `Confirm the transfer of ownership of ${target.workspace} to ${target.name}. You will become an administrator of this workspace after confirmation.\n\nVerification code: ${code}\n\nThis code expires in ten minutes. If you did not request this transfer, contact your workspace administrator.`;
  if (process.env.FSM_HUB_MAIL_MODE === 'production')
    await enqueueEncryptedMail(db, a.tenantId, { recipient: person!.email, subject, body }, i.requestId);
  else {
    if (process.env.NODE_ENV === 'production') throw Error('Production mail delivery is required.');
    await db.query(
      'INSERT INTO fsm_hub_mail.local_ownership_mailbox(tenant_id,transfer_id,recipient,body_text) VALUES($1,$2,$3,$4)',
      [a.tenantId, i.requestId, person!.email, body],
    );
  }
  return { expiresAt: issued.expires_at };
}
export async function confirmOwnership(
  db: PoolClient,
  p: TrustedPolicyContext,
  a: IdentityPrincipal,
  i: Transfer & { code: string },
) {
  const row = (
    await db.query(
      `SELECT previous_owner,next_owner,session_id,proof_hash,completed_at,cancelled_at,expires_at>clock_timestamp() AS current
    FROM location_ownership_transfers WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
      [a.tenantId, i.requestId],
    )
  ).rows[0];
  if (
    !row ||
    row.previous_owner !== a.memberId ||
    row.next_owner !== i.successorId ||
    row.session_id !== a.sessionId ||
    !timingSafeEqual(digest(i.code.trim().toUpperCase()), row.proof_hash)
  )
    return deny();
  const result = { previousOwnerId: a.memberId, ownerId: i.successorId };
  if (row.completed_at) return result;
  currentOwner(p);
  if (row.cancelled_at || !row.current)
    throw new TeamError('CONFLICT', 'This transfer code expired. Request a new code.');
  await requireTarget(db, a, i.successorId);
  // Readers see the old or new owner. The unique active-owner index also guards every other writer.
  const previous = await db.query(
    "UPDATE members SET role_key='admin' WHERE tenant_id=$1 AND id=$2 AND state='active' AND role_key='owner'",
    [a.tenantId, a.memberId],
  );
  if (previous.rowCount !== 1) return deny();
  await db.query("UPDATE members SET role_key='owner' WHERE tenant_id=$1 AND id=$2", [
    a.tenantId,
    i.successorId,
  ]);
  await db.query(
    'UPDATE location_ownership_transfers SET completed_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2',
    [a.tenantId, i.requestId],
  );
  await db.query(
    'UPDATE location_ownership_transfers SET cancelled_at=clock_timestamp() WHERE tenant_id=$1 AND completed_at IS NULL AND cancelled_at IS NULL',
    [a.tenantId],
  );
  await db.query('UPDATE tenants SET policy_epoch=policy_epoch+1 WHERE id=$1', [a.tenantId]);
  await db.query(
    `INSERT INTO audit_events(tenant_id,actor_id,actor_type,event_type,object_type,object_id,safe_diff,request_id)
    VALUES($1,$2,'member','workspace.ownership_transferred','tenant',$1,$3::jsonb,$4)`,
    [a.tenantId, a.memberId, JSON.stringify(result), i.requestId],
  );
  return result;
}
