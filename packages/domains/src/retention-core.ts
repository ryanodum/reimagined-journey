import type { PoolClient } from 'pg';
import {
  authorize,
  type Grant,
  type Evidence,
  type Target,
  type TrustedPolicyContext
} from '../../policy/src/index.ts';
import { fieldParent, fail, type FieldScopeContext } from './field-records-access.ts';
import { memberPolicyColumns, policyFromMemberRow, type LiveRow } from './member-policy.ts';
export type RetentionContext = FieldScopeContext;
export const retentionClock = 'fsm.retention_now()';
export async function retentionNow(db: PoolClient) {
  return (await db.query<{ asof: Date }>(`SELECT ${retentionClock} asof`)).rows[0].asof;
}
export async function serviceMember(db: PoolClient, t: string, member: string | null) {
  if (!member) return null;
  const row = (
    await db.query<LiveRow>(
      `SELECT statement_timestamp() AS "asOf",statement_timestamp()+interval '5 minutes' AS "expiresAt",${memberPolicyColumns} FROM tenants t JOIN members m ON m.tenant_id=t.id WHERE t.id=$1 AND m.id=$2 AND m.state='active'`,
      [t, member]
    )
  ).rows[0];
  if (!row || row.access !== 'open') return null;
  return {
    actor: { tenantId: t, memberId: member, roleKey: row.role },
    policy: { ...policyFromMemberRow(row, t, member, 'authenticated_service', true), transaction: db }
  };
}
export function retentionGuard(
  c: RetentionContext,
  featureId: string,
  operation: 'read' | 'write',
  target?: Target,
  evidence?: Evidence
) {
  const t = c.actor.tenantId,
    result = authorize(
      { ...c.policy, evidence: { ...c.policy.evidence, ...evidence } },
      { featureId, operation, surface: 'api', target: target ?? { id: t, tenantId: t } }
    );
  if (!result.allowed) fail('FORBIDDEN', 'Retention access is unavailable for this member or plan.');
  return result;
}
export async function workerPermission(
  db: PoolClient,
  c: RetentionContext,
  featureId: string,
  operation: 'read' | 'write',
  target: Target,
  eventId: string,
  evidence: Evidence = {}
) {
  retentionGuard(c, featureId, operation, target, evidence);
  const grants = (
    await db.query<Grant>(
      "SELECT capability resource,action,'all' scope,'allow' effect FROM principal_capabilities WHERE principal='worker' AND capability IN('ledger','marketing','automations')"
    )
  ).rows;
  const policy: TrustedPolicyContext = {
    ...c.policy,
    transaction: db,
    grants,
    principal: {
      id: 'retention-worker',
      kind: 'worker',
      tenantId: c.actor.tenantId,
      active: true,
      expiresAt: c.policy.principal.expiresAt,
      featureScopes: [featureId],
      targetIds: [target.id],
      authorizer: { memberId: c.actor.memberId, role: c.actor.roleKey, active: true, grants: c.policy.grants }
    },
    evidence: {
      ...c.policy.evidence,
      ...evidence,
      worker: {
        eventId,
        featureId,
        targetId: target.id,
        tenantId: c.actor.tenantId,
        initiatorActive: true,
        duplicate: false
      }
    }
  };
  const result = authorize(policy, { featureId, operation, surface: 'worker', target });
  if (!result.allowed) fail('FORBIDDEN', 'Retention worker is not authorized.');
  return result;
}
export async function authorizedClient(db: PoolClient, c: RetentionContext, clientId: string) {
  return fieldParent(db, c, { kind: 'client', id: clientId });
}
