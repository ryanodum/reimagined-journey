import { redeemMembershipBenefit } from './memberships.ts';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { crmMutation } from './crm.ts';
import { insertVisit, type VisitTime } from './jobs-schedules.ts';
import {
  authorizeAssignment,
  bump,
  checkVersion,
  conflict,
  crewContext,
  date,
  invalid,
  jobEvent,
  jobTarget,
  missing,
  permit,
  str,
  uuid,
  type JobContext,
  type JobKey,
} from './jobs-access.ts';

export async function addOneOffVisit(db: PoolClient, ctx: JobContext, input: JobKey & { visit: VisitTime }) {
  const t = ctx.actor.tenantId,
    j = uuid(input.jobId);
  const target = await jobTarget(db, t, j);
  permit(ctx, target, 'OPS055');
  if (input.visit.memberIds?.length) await authorizeAssignment(db, ctx, target, input.visit.memberIds);
  return crmMutation(db, ctx.actor, 'job.visit.added', input, 'job', j, async () => {
    const job = await checkVersion(db, t, input);
    if (job.kind !== 'one_off') invalid('Choose a one-off job for a single visit.');
    await insertVisit(db, t, j, input.visit);
    await bump(db, t, j);
    return { id: j };
  });
}
export async function dispatchServiceRound(
  db: PoolClient,
  ctx: JobContext,
  input: { requestId: string; name: string; jobIds: string[]; visit: VisitTime },
) {
  const t = ctx.actor.tenantId,
    ids = [...new Set(input.jobIds.map(uuid))].sort(),
    day = date(input.visit.day ?? '');
  if (!ids.length || ids.length !== input.jobIds.length) invalid('Choose distinct eligible contracts.');
  for (const id of ids) {
    const target = await jobTarget(db, t, id);
    permit(ctx, target, 'OPS062');
    if (input.visit.memberIds?.length) await authorizeAssignment(db, ctx, target, input.visit.memberIds);
    permit(ctx, target, 'OPS059', 'read');
  }
  return crmMutation(db, ctx.actor, 'service_round.dispatched', input, 'service_round', null, async () => {
    const id = randomUUID(),
      visits: string[] = [];
    await db.query(
      'INSERT INTO service_rounds(tenant_id,id,name,service_date,created_by,operation_key) VALUES($1,$2,$3,$4,$5,$6)',
      [t, id, str(input.name), day, ctx.actor.memberId, input.requestId],
    );
    for (const j of ids) {
      const eligible = await db.query(
        `SELECT FROM jobs WHERE tenant_id=$1 AND id=$2 AND kind IN('recurring','as_needed') AND status NOT IN('closed','archived')
        AND (starts_on IS NULL OR starts_on<=$3) AND (ends_on IS NULL OR ends_on>=$3) FOR UPDATE`,
        [t, j, day],
      );
      if (!eligible.rowCount) invalid('Every round job must be an open contract covering this service date.');
      visits.push(await insertVisit(db, t, j, input.visit, id));
      await bump(db, t, j);
    }
    return { id, visitIds: visits };
  });
}
export async function setVisitInstructions(
  db: PoolClient,
  ctx: JobContext,
  input: JobKey & { visitId: string; instructions: string | null },
) {
  const t = ctx.actor.tenantId,
    j = uuid(input.jobId);
  const target = await jobTarget(db, t, j);
  permit(ctx, target, 'OPS058');
  const slot =
    (
      await db.query<{ owner_id: string | null; members: string[]; crews: string[] }>(
        `
    SELECT s.created_by owner_id,
      ARRAY(SELECT a.member_id FROM schedule_assignments a WHERE (a.tenant_id,a.schedule_item_id)=(s.tenant_id,s.id) AND a.source_crew_id IS NULL) members,
      ARRAY(SELECT c.crew_id FROM schedule_crews c WHERE (c.tenant_id,c.schedule_item_id)=(s.tenant_id,s.id)) crews
    FROM visits v JOIN schedule_items s ON (s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
    WHERE v.tenant_id=$1 AND v.job_id=$2 AND v.id=$3`,
        [t, j, uuid(input.visitId)],
      )
    ).rows[0] ?? missing();
  permit(
    ctx,
    {
      tenantId: t,
      id: input.visitId,
      ownerId: slot.owner_id ?? undefined,
      memberIds: slot.members,
      crewIds: slot.crews,
    },
    'OPS037',
    'read',
  );
  return crmMutation(
    db,
    ctx.actor,
    'visit.instructions.updated',
    input,
    'visit',
    uuid(input.visitId),
    async () => {
      await checkVersion(db, t, input);
      const visit = await db.query(
        `UPDATE visits v SET instruction_override=$4 FROM schedule_items s WHERE(v.tenant_id,v.schedule_item_id)=(s.tenant_id,s.id)
      AND v.tenant_id=$1 AND v.job_id=$2 AND v.id=$3 AND s.state='open' RETURNING v.schedule_item_id`,
        [t, j, uuid(input.visitId), input.instructions ? str(input.instructions, 20000) : null],
      );
      if (!visit.rowCount) conflict('Only open visits belonging to this job can receive instructions.');
      await db.query('UPDATE schedule_items SET version=version+1 WHERE tenant_id=$1 AND id=$2', [
        t,
        visit.rows[0].schedule_item_id,
      ]);
      await bump(db, t, j);
      return { id: j };
    },
  );
}
export interface CompleteVisitInput {
  requestId: string;
  visitId: string;
  expectedVersion: number;
  benefitId?: string; acceptWarnings?: boolean;
}
export async function completeJobVisit(db: PoolClient, initial: JobContext, input: CompleteVisitInput) {
  const ctx = await crewContext(db, initial),
    t = ctx.actor.tenantId,
    visitId = uuid(input.visitId);
  // Evaluate the specific visit, rather than giving a worker access to every sibling on the job.
  const row =
    (
      await db.query(
        `SELECT v.job_id,v.schedule_item_id,s.state,s.version::int,j.status,j.currency,j.kind,j.quote_discount_bps,a.owner_id,
    ARRAY(SELECT sa.member_id FROM schedule_assignments sa WHERE(sa.tenant_id,sa.schedule_item_id)=(s.tenant_id,s.id) AND sa.source_crew_id IS NULL) members,
    ARRAY(SELECT sc.crew_id FROM schedule_crews sc WHERE(sc.tenant_id,sc.schedule_item_id)=(s.tenant_id,s.id)) crews
    FROM visits v JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id) JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id)
    JOIN fsm.job_access a ON(a.tenant_id,a.id)=(j.tenant_id,j.id)
    WHERE v.tenant_id=$1 AND v.id=$2 FOR UPDATE OF j,v,s`,
        [t, visitId],
      )
    ).rows[0] ?? missing();
  permit(
    ctx,
    { id: visitId, tenantId: t, ownerId: row.owner_id, memberIds: row.members, crewIds: row.crews },
    'OPS055',
    'write',
    'completeServiceVisit',
  );
  return crmMutation(db, ctx.actor, 'visit.completed', input, 'visit', visitId, async () => {
    if (
      input.expectedVersion !== row.version ||
      row.state !== 'open' ||
      ['archived', 'closed'].includes(row.status)
    )
      conflict('The visit changed or is no longer open.');
    const running = await db.query(
      'SELECT 1 FROM time_entries WHERE tenant_id=$1 AND schedule_item_id=$2 AND ended_at IS NULL LIMIT 1',
      [t, row.schedule_item_id],
    );
    if (running.rowCount) conflict('Stop all running visit timers before completing this visit.');
    const { checklistCompletionWarnings } = await import('./field-records.ts');
    const warnings = await checklistCompletionWarnings(db, ctx, visitId, input.acceptWarnings === true);
    if (warnings.length && !input.acceptWarnings)
      conflict(
        'Required checklist answers are missing. Review the checklist or acknowledge completion with missing answers.',
      );
    if (row.kind !== 'one_off') {
      await db.query(
        `UPDATE job_lines SET inventory_visit_id=$3 WHERE tenant_id=$1 AND job_id=$2
        AND inventory_movement_id IS NOT NULL AND inventory_visit_id IS NULL`,
        [t, row.job_id, visitId],
      );
    }
    const amounts = (
      await db.query<{ totalMinor: string; costMinor: string }>(
        `SELECT coalesce(sum(gross-discount),0)::text AS "totalMinor",coalesce(sum(cost),0)::text AS "costMinor"
          FROM fsm.job_pricing_lines($1,$2) p JOIN job_lines l ON l.tenant_id=$1 AND l.id=p.id
          WHERE $4 OR l.inventory_movement_id IS NULL OR l.inventory_visit_id=$3`,
        [t, row.job_id, visitId, row.kind === 'one_off'],
      )
    ).rows[0];
    const billing = (
      await db.query(
        'SELECT mode,fixed_amount_minor::text fixed FROM billing_schedules WHERE tenant_id=$1 AND job_id=$2 AND stopped_at IS NULL',
        [t, row.job_id],
      )
    ).rows[0];
    const revenue =
      billing?.mode === 'periodic'
        ? '0'
        : billing?.mode === 'per_visit' && billing.fixed != null
          ? billing.fixed
          : amounts.totalMinor;
    const at = (
      await db.query(
        'UPDATE visits SET completed_at=clock_timestamp(),completed_by=$3 WHERE tenant_id=$1 AND id=$2 RETURNING completed_at',
        [t, visitId, ctx.actor.memberId],
      )
    ).rows[0].completed_at.toISOString();
    await db.query(
      "UPDATE schedule_items SET state='completed',version=version+1 WHERE tenant_id=$1 AND id=$2",
      [t, row.schedule_item_id],
    );
    await db.query(
      'INSERT INTO job_visit_earnings(tenant_id,visit_id,job_id,completed_at,currency,revenue_minor,line_cost_minor) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [t, visitId, row.job_id, at, row.currency, revenue, amounts.costMinor],
    );
    // Mark work needing an invoice after each per-visit completion, or once after the last one-off visit.
    await db.query(
      `UPDATE jobs SET version=version+1,status=CASE WHEN $3 OR (kind='one_off' AND $4 AND NOT EXISTS(
      SELECT FROM visits v JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
      WHERE(v.tenant_id,v.job_id)=(jobs.tenant_id,jobs.id) AND s.state='open')) THEN 'requires_invoicing' ELSE status END WHERE tenant_id=$1 AND id=$2`,
      [t, row.job_id, billing?.mode === 'per_visit', !billing || billing.mode === 'on_completion'],
    );
    await redeemMembershipBenefit(db,t,visitId,input.benefitId);
    await jobEvent(db, t, 'visit.completed', 'visit', visitId, row.version + 1, input.requestId, {
      visitId,
      jobId: row.job_id,
      commandId: input.requestId,
      completedAt: at,
    });
    return { visitId, jobId: row.job_id, version: row.version + 1, completedAt: at };
  });
}
