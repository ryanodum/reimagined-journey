import type { PoolClient } from 'pg';
import { authorize } from '../../policy/src/index.ts';
import type { QuoteContext } from './quotes-types.ts';
import { denied, invalid, missing, uuid } from './quotes-access.ts';
type Notice = {
  id: string;
  quoteId: string;
  number: string;
  kind: 'approved' | 'changes_requested';
  createdAt: Date;
  readAt: Date | null;
};
async function visible(
  db: PoolClient,
  ctx: QuoteContext,
  unreadOnly: boolean,
  limit: number,
  noticeId?: string,
) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) invalid('Invalid notice count.');
  const t = ctx.actor.tenantId,
    m = ctx.actor.memberId;
  const result = authorize(ctx.policy, {
    featureId: 'FIN-013',
    operation: 'read',
    surface: 'api',
    target: { id: t, tenantId: t, collection: true },
  });
  if (!result.allowed) denied();
  return (
    await db.query<Notice>(
      `SELECT n.id,q.id AS "quoteId",q.quote_number AS number,n.kind,n.created_at AS "createdAt",n.read_at AS "readAt"
    FROM quote_notices n JOIN quotes q ON (q.tenant_id,q.id)=(n.tenant_id,n.quote_id) JOIN clients c ON(c.tenant_id,c.id)=(q.tenant_id,q.client_id)
    WHERE n.tenant_id=$1 AND n.recipient_id=$2 AND (NOT $3 OR n.read_at IS NULL) AND ($6::uuid IS NULL OR n.id=$6) AND q.reverted_at IS NULL
    AND ($4='all' OR coalesce(q.salesperson_id,q.created_by,c.created_by)=$2 OR EXISTS(SELECT FROM jobs j JOIN visits v ON(v.tenant_id,v.job_id)=(j.tenant_id,j.id)
      WHERE j.tenant_id=q.tenant_id AND j.quote_id=q.id AND (($4 IN('assigned','crew') AND EXISTS(SELECT FROM schedule_assignments a WHERE a.tenant_id=v.tenant_id AND a.schedule_item_id=v.schedule_item_id AND a.member_id=$2))
      OR ($4='crew' AND EXISTS(SELECT FROM schedule_crews a JOIN fsm.current_crew_memberships cm ON(cm.tenant_id,cm.crew_id)=(a.tenant_id,a.crew_id)
       WHERE a.tenant_id=v.tenant_id AND a.schedule_item_id=v.schedule_item_id AND cm.member_id=$2)))))
    ORDER BY n.created_at DESC,n.id LIMIT $5`,
      [t, m, unreadOnly, result.scope, limit, noticeId ?? null],
    )
  ).rows.map((n) => ({
    ...n,
    createdAt: n.createdAt.toISOString(),
    readAt: n.readAt?.toISOString() ?? null,
  }));
}
export function quoteNotices(db: PoolClient, ctx: QuoteContext, unreadOnly = false, limit = 30) {
  return visible(db, ctx, unreadOnly, limit);
}
export async function readQuoteNotice(db: PoolClient, ctx: QuoteContext, id: string) {
  const row = (await visible(db, ctx, false, 1, uuid(id)))[0] ?? missing();
  const updated = await db.query<{ at: Date }>(
    'UPDATE quote_notices SET read_at=coalesce(read_at,now()) WHERE tenant_id=$1 AND recipient_id=$2 AND id=$3 RETURNING read_at at',
    [ctx.actor.tenantId, ctx.actor.memberId, id],
  );
  return { ...row, readAt: updated.rows[0].at.toISOString() };
}
