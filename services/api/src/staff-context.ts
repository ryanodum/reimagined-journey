import { partnerCredentialContext } from '../../../packages/domains/src/partner-credential-context.ts';
import type { FastifyRequest } from 'fastify';
import { GraphQLError } from 'graphql';
import type { Pool, PoolClient } from 'pg';
import type { TrustedPolicyContext } from '../../../packages/policy/src/types.ts';
import type { IdentityPrincipal } from '../../../packages/domains/src/identity.ts';
import { lockBulkImport } from '../../../packages/domains/src/crm-files.ts';
import { lockInvoiceImportSlot } from '../../../packages/domains/src/financial-ledger.ts';
import { TeamError } from '../../../packages/domains/src/team.ts';

export interface ApiContext {
  appPool: Pool;
  staffRequest?: FastifyRequest;
  actor: IdentityPrincipal;
  transport: TrustedPolicyContext['transport'];
  extendCommandTimeout?: () => void;
}
export {memberPolicyColumns,policyFromMemberRow,type LiveRow} from '../../../packages/domains/src/member-policy.ts';
import {memberPolicyColumns,policyFromMemberRow,type LiveRow} from '../../../packages/domains/src/member-policy.ts';

export class InactiveStaffSession extends GraphQLError {
  constructor() {
    super('The session is no longer active.', { extensions: { code: 'FORBIDDEN' } });
  }
}
type PolicyLock = boolean | 'field-snapshot' | 'invoice-batch' | 'crm-command' | 'command-intake' | 'pricebook_import' | 'jobs_import';
async function liveConfiguration(db: PoolClient, actor: IdentityPrincipal, write: PolicyLock): Promise<LiveRow> {
  // Serialize a command with policy changes before loading the snapshot used for its decision.
  if (write === 'jobs_import' || write === 'pricebook_import') await lockBulkImport(db, actor.tenantId, write);
  if (write === true) await db.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [actor.tenantId]);
  // Device registrations update different rows; snapshot readers can run together
  // while still serializing with policy changes and other staff write commands.
  if (write === 'field-snapshot') await db.query('SELECT id FROM tenants WHERE id=$1 FOR SHARE', [actor.tenantId]);
  if (write === 'invoice-batch') {
    // A waiting batch must not hold the authorization locks needed by a revocation.
    await lockInvoiceImportSlot(db, actor.tenantId);
    await db.query('SELECT id FROM tenants WHERE id=$1 FOR KEY SHARE', [actor.tenantId]);
  }
  if (write === 'crm-command') await db.query('SELECT id FROM tenants WHERE id=$1 FOR NO KEY UPDATE', [actor.tenantId]);
  // Intake only records an intent. Its executor must take the domain lock and authorize again.
  const result = await db.query<LiveRow & { expired: boolean }>(
    `
    SELECT sess.expires_at <= clock_timestamp() AS expired, statement_timestamp() AS "asOf", sess.expires_at AS "expiresAt", ${memberPolicyColumns}
    FROM tenants t JOIN members m ON m.tenant_id=t.id JOIN access_sessions sess ON (sess.tenant_id,sess.member_id)=(t.id,m.id)
    WHERE t.id=$1 AND m.id=$2 AND sess.id=$3 AND m.state='active' AND sess.revoked_at IS NULL
      ${write === 'pricebook_import' || write === 'jobs_import' ? 'FOR SHARE OF m,sess' : write === 'invoice-batch' ? 'FOR SHARE OF sess' : ''}`,
    [actor.tenantId, actor.memberId, actor.sessionId],
  );
  if (!result.rowCount) throw new InactiveStaffSession();
  if (result.rows[0].expired)
    throw new GraphQLError('Your session has expired. Sign in again.', {
      extensions: { code: 'SESSION_EXPIRED' },
    });
  return result.rows[0];
}

export async function currentPolicy(
  db: PoolClient,
  ctx: ApiContext,
  write: PolicyLock,
): Promise<TrustedPolicyContext> {
  const live = await liveConfiguration(db, ctx.actor, write);
  return policyFromMemberRow(live, ctx.actor.tenantId, ctx.actor.memberId, ctx.transport, write !== false);
}

export async function withStaffContext<T>(
  ctx: ApiContext,
  mode: PolicyLock | 'read-snapshot',
  work: (db: PoolClient, policy: TrustedPolicyContext) => Promise<T>,
): Promise<T> {
  const db = await ctx.appPool.connect();
  let discard = false;
  try {
    await db.query(mode === 'read-snapshot' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true),set_config('fsm.audit_session',$2,true)", [ctx.actor.tenantId,ctx.actor.sessionId]);
    const policy = await currentPolicy(db, ctx, mode === 'read-snapshot' ? false : mode);
    const data = await partnerCredentialContext.run(ctx.appPool, () => work(db, policy));
    await db.query('COMMIT');
    return data;
  } catch (err) {
    try {
      await db.query('ROLLBACK');
    } catch {
      discard = true;
    }
    if (err instanceof TeamError) throw new GraphQLError(err.message, { extensions: { code: err.code } });
    throw err;
  } finally {
    db.release(discard);
  }
}
