import type { PoolClient } from 'pg';
import {
  authorize,
  type Grant,
  type PolicyDecision,
  type TrustedPolicyContext
} from '../../policy/src/index.ts';
import { TeamError } from './team.ts';
import type { ReportInput } from './reporting.ts';
import { exportScope, originalRecordsStillVisible } from './report-export-scope.ts';
import { serviceMember } from './retention-core.ts';

export const scheduledReports = ['requests', 'visits', 'clients', 'invoices'] as const;
export function schedulerDenied(): never {
  throw new TeamError(
    'FORBIDDEN',
    'The report scheduler, report selection or delivery recipient is unavailable.'
  );
}
export function marketplaceAuthority(db: PoolClient, p: TrustedPolicyContext, write: boolean) {
  const decision = authorize(
    { ...p, transaction: db },
    {
      featureId: write ? 'AP-111' : 'AP-110',
      operation: write ? 'write' : 'read',
      surface: 'api',
      target: { id: p.account.id, tenantId: p.account.id }
    }
  );
  if (!decision.allowed) schedulerDenied();
  return decision;
}
export async function schedulerConnection(db: PoolClient, t: string, id?: string | null, lock = false) {
  return (
    await db.query<{ id: string }>(
      `SELECT c.id FROM connector_connections c JOIN members m ON (m.tenant_id,m.id)=(c.tenant_id,c.member_id)
    WHERE c.tenant_id=$1 AND ($2::uuid IS NULL OR c.id=$2) AND c.provider_key='report_scheduler' AND c.status='connected'
    AND m.state='active' AND c.authorization_scopes=ARRAY['reports:export','mail:team']::text[] ${lock ? 'FOR SHARE OF c' : ''}`,
      [t, id ?? null]
    )
  ).rows[0];
}
export async function scheduleScope(
  db: PoolClient,
  p: TrustedPolicyContext,
  selection: ReportInput,
  install: string,
  event?: string
) {
  if (
    !scheduledReports.includes(selection.dataset as (typeof scheduledReports)[number]) ||
    !(await schedulerConnection(db, p.account.id, install))
  )
    schedulerDenied();
  const source = await exportScope(db, p, selection),
    connector = marketplaceAuthority(db, p, false);
  const checks: {
    kind: 'connector' | 'source' | 'export';
    decision: Extract<PolicyDecision, { allowed: true }>;
  }[] = [
    { kind: 'connector', decision: connector },
    ...source.proofs.map((decision) => ({ kind: 'source' as const, decision })),
    { kind: 'export', decision: source.exportDecision }
  ];
  const target = { tenantId: p.account.id, id: install },
    base = {
      ...p,
      transaction: db,
      account: {
        ...p.account,
        connections: [{ provider: 'report_scheduler', state: 'authorized' as const, authorizerActive: true }]
      },
      evidence: {
        ...p.evidence,
        nestedChecks: checks,
        requiredChecks: checks.map((c) => ({
          kind: c.kind,
          featureId: c.decision.featureId,
          targetId: c.decision.targetId!
        }))
      }
    };
  const ticket = {
    targetId: install,
    requesterId: p.principal.id,
    expiresAt: new Date(Date.parse(p.asOf) + 60000).toISOString()
  };
  const member = authorize(
    { ...base, evidence: { ...base.evidence, exportTicket: ticket } },
    { featureId: 'AP-136', operation: 'write', surface: 'api', target }
  );
  if (!member.allowed) schedulerDenied();
  if (event) {
    const worker = 'report-scheduler',
      grants = (
        await db.query<Grant>(
          "SELECT capability resource,action,'all' scope,'allow' effect FROM principal_capabilities WHERE principal='worker' AND capability='integrations'"
        )
      ).rows;
    const execution = authorize(
      {
        ...base,
        grants,
        principal: {
          id: worker,
          kind: 'worker',
          tenantId: p.account.id,
          active: true,
          expiresAt: p.principal.expiresAt,
          featureScopes: ['AP-136'],
          targetIds: [install],
          authorizer: {
            memberId: p.principal.memberId!,
            role: p.principal.role!,
            active: true,
            grants: p.grants
          }
        },
        evidence: {
          ...base.evidence,
          exportTicket: { ...ticket, requesterId: worker },
          worker: {
            eventId: event,
            tenantId: p.account.id,
            featureId: 'AP-136',
            targetId: install,
            initiatorActive: true,
            duplicate: false
          }
        }
      },
      { featureId: 'AP-136', operation: 'write', surface: 'worker', target }
    );
    if (!execution.allowed) schedulerDenied();
  }
}
export async function scheduledDeliveryAllowed(
  db: PoolClient,
  t: string,
  exportId: string,
  selection: ReportInput,
  captured: string[] | null
) {
  const row = (
    await db.query<{
      enabled: boolean;
      owner_id: string;
      connection_id: string;
      schedule_id: string;
      external_recipient_id: string | null;
      recipient_ref: string;
    }>(
      `SELECT s.enabled,s.owner_id,s.connection_id,s.id schedule_id,r.external_recipient_id,r.recipient_ref FROM report_schedule_runs r JOIN report_schedules s
      ON (s.tenant_id,s.id)=(r.tenant_id,r.schedule_id) WHERE r.tenant_id=$1 AND r.export_id=$2`,
      [t, exportId]
    )
  ).rows[0];
  if (!row) return true;
  const sponsor = await serviceMember(db, t, row.owner_id);
  if (!row.enabled || !sponsor || !(await schedulerConnection(db, t, row.connection_id))) return false;
  if (
    row.external_recipient_id &&
    (sponsor.actor.roleKey !== 'owner' ||
      !(
        await db.query(
          'SELECT 1 FROM report_external_recipients WHERE tenant_id=$1 AND id=$2 AND authorized_by=$3 AND revoked_at IS NULL',
          [t, row.external_recipient_id, row.owner_id]
        )
      ).rowCount)
  )
    return false;
  try {
    await scheduleScope(db, sponsor.policy, selection, row.connection_id, exportId);
    return originalRecordsStillVisible(db, sponsor.policy, selection, captured);
  } catch (e) {
    if (e instanceof TeamError) return false;
    throw e;
  }
}
