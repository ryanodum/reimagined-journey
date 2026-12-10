import type { PoolClient } from 'pg';

export function monthlyAiCreditAllowance(tier: string, env: NodeJS.ProcessEnv = process.env): number {
  const override = env.FSM_AI_MONTHLY_CREDITS?.trim();
  if (override && /^\d+$/.test(override)) {
    const value = Number(override);
    if (Number.isSafeInteger(value) && value > 0) return value;
  }
  return ['crew', 'connect', 'grow', 'plus'].includes(tier.trim().toLowerCase()) ? 200 : 50;
}

export class AiQuotaError extends Error {
  readonly code = 'QUOTA_EXCEEDED';
}

export async function assertAiCreditAvailable(
  db: PoolClient, tenantId: string, tier: string, env: NodeJS.ProcessEnv = process.env
): Promise<{ used: number; limit: number }> {
  // Paid callers hold the tenant lock through this check and their durable reservation.
  // Old queue rows have only a due date and a cumulative attempt count.
  const { rows } = await db.query<{ used: string }>(`
    WITH month AS (SELECT date_trunc('month', now(), 'UTC') AS start_at,
                          (date_trunc('month', now() AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC' AS end_at)
    SELECT (SELECT count(*) FROM ai_exchanges, month WHERE tenant_id=$1 AND created_at>=start_at AND created_at<end_at)
      + (SELECT count(*) FROM report_revisions, month WHERE tenant_id=$1 AND created_at>=start_at AND created_at<end_at)
      + (SELECT count(*) FROM audit_events a, month WHERE a.tenant_id=$1 AND a.object_type='ai_operation'
           AND a.happened_at>=start_at AND a.happened_at<end_at
           AND (a.event_type IN ('ai.credit.automatic','ai.credit.one_off')
             OR (a.event_type IN ('ai.credit.staff','ai.credit.report') AND NOT EXISTS
               (SELECT FROM audit_events done WHERE done.tenant_id=a.tenant_id
                AND done.object_type='ai_operation' AND done.object_id=a.object_id
                AND done.event_type=CASE a.event_type WHEN 'ai.credit.staff' THEN 'ai.exchange.committed'
                                                      ELSE 'ai.report.committed' END))))
      + (SELECT coalesce(sum(q.attempts),0) FROM request_ai_queue q, month WHERE q.tenant_id=$1
           AND q.state IN ('complete','failed') AND q.due_at>=start_at AND q.due_at<end_at
           AND NOT EXISTS (SELECT FROM audit_events a WHERE a.tenant_id=q.tenant_id
               AND a.object_type='ai_operation' AND a.object_id=q.id AND a.event_type='ai.credit.automatic')) AS used`, [tenantId]);
  const used = Number(rows[0].used);
  const limit = monthlyAiCreditAllowance(tier, env);
  if (!Number.isSafeInteger(used) || used < 0 || used >= limit)
    throw new AiQuotaError('The monthly AI credit allowance has been reached.');
  return { used, limit };
}

// Store metadata only. A failed or interrupted provider call can still have incurred cost.
export async function reserveAiCredit(
  db: PoolClient, tenantId: string, memberId: string, tier: string,
  kind: 'staff' | 'report' | 'one_off' | 'automatic', objectId: string, requestId: string
) {
  await assertAiCreditAvailable(db, tenantId, tier);
  const { rows } = await db.query<{ happened_at: Date }>(
    `INSERT INTO audit_events(tenant_id,actor_id,actor_type,event_type,object_type,object_id,request_id)
     VALUES($1,$2,$3,$4,'ai_operation',$5,$6) RETURNING happened_at`,
    [tenantId, memberId, kind === 'automatic' ? 'worker' : 'member', 'ai.credit.' + kind, objectId, requestId]
  );
  return rows[0].happened_at;
}

export function recordAiUsageLog(entry: {
  tenantId: string; purpose: string; model: string; inputTokens: number; outputTokens: number; totalTokens: number
}): void {
  if (process.env.NODE_ENV === 'production' || process.env.FSM_LOG_AI_USAGE === 'true')
    console.info(JSON.stringify({ event: 'ai.usage', ...entry }));
}
