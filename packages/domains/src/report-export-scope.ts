import type { PoolClient } from 'pg';
import { authorize, type TrustedPolicyContext } from '../../policy/src/index.ts';
import { buildScopedReportSource, reportCatalog, type ReportInput } from './reporting.ts';
import { TeamError } from './team.ts';
export async function exportScope(db: PoolClient, p: TrustedPolicyContext, input: ReportInput) {
  const grant = (await reportCatalog(db, p)).find((d) => d.key === input.dataset);
  if (!grant?.canExport) throw new TeamError('FORBIDDEN', 'This dataset is unavailable for CSV delivery.');
  const source = await buildScopedReportSource(db, p, input),
    target = { tenantId: p.account.id, id: input.dataset };
  const evidence = {
    ...p.evidence,
    exportTicket: {
      targetId: target.id,
      requesterId: p.principal.id,
      expiresAt: new Date(Date.parse(p.asOf) + 60000).toISOString()
    },
    requiredChecks: [
      ...source.proofs.map((d) => ({
        kind: 'source' as const,
        featureId: d.featureId,
        targetId: d.targetId!
      })),
      { kind: 'export' as const, featureId: source.report.featureId, targetId: source.report.targetId! }
    ],
    nestedChecks: [
      ...source.proofs.map((d) => ({ kind: 'source' as const, decision: d })),
      { kind: 'export' as const, decision: source.report }
    ]
  };
  const exportDecision = authorize(
    { ...p, transaction: db, evidence },
    { featureId: 'OPS106', operation: 'write', surface: 'api', target }
  );
  if (!exportDecision.allowed)
    throw new TeamError('FORBIDDEN', 'You need permission to export all selected sources.');
  return { ...source, exportDecision };
}
/** Restricted exports carry provenance even when the requested CSV hides its ID column. */
export async function originalRecordsStillVisible(
  db: PoolClient,
  p: TrustedPolicyContext,
  selection: ReportInput,
  captured: string[] | null
) {
  const current = await exportScope(db, p, selection);
  if (!current.recordScoped) return true;
  if (captured === null) return false;
  const eligible = await buildScopedReportSource(db, p, { dataset: selection.dataset, columns: ['id'] });
  const result = await db.query<{ allowed: boolean }>(
    `SELECT NOT EXISTS (SELECT unnest($8::uuid[]) EXCEPT SELECT id::uuid FROM (${eligible.sql}) visible) AS allowed`,
    [...eligible.values, captured]
  );
  return result.rows[0].allowed;
}
