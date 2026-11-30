import type { PoolClient } from 'pg';
import { memberPolicyColumns, policyFromMemberRow, type LiveRow } from './member-policy.ts';
import { lost, type WorkContext } from './workforce-access.ts';
/** Evaluate the active authorizer of a recorded submission/forwarding grant with current tenant facts. */
export async function delegatedExpenseAuthority(
  db: PoolClient,
  t: string,
  member: string,
  grantId: string,
): Promise<WorkContext> {
  const live = (
    await db.query<LiveRow>(
      `SELECT statement_timestamp() "asOf",statement_timestamp()+interval '5 minutes' "expiresAt",${memberPolicyColumns} FROM tenants t JOIN members m ON m.tenant_id=t.id WHERE t.id=$1 AND m.id=$2 AND m.state='active' AND t.access_state='open'`,
      [t, member],
    )
  ).rows[0];
  if (!live) return lost('Receipt submission authority is no longer active.');
  return {
    actor: { memberId: member, tenantId: t, sessionId: grantId },
    policy: policyFromMemberRow(live, t, member, 'authenticated_service', true),
  };
}
