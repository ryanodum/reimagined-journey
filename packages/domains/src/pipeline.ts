import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { IdentityPrincipal } from './identity.ts';
import { authorize } from '../../policy/src/index.ts';
import type { Target, TrustedPolicyContext } from '../../policy/src/types.ts';

export type PipelineContext = { actor: IdentityPrincipal; policy: TrustedPolicyContext };
export type SystemStage = 'request' | 'draft' | 'sent' | 'won' | 'lost';
export class PipelineError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
function invalid(message: string): never {
  throw new PipelineError('INVALID_INPUT', message);
}
function conflict(message: string): never {
  throw new PipelineError('CONFLICT', message);
}
function unavailable(): never {
  throw new PipelineError('NOT_FOUND', 'Opportunity unavailable.');
}
const idPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
function uuid(value: string) {
  if (typeof value !== 'string' || !idPattern.test(value)) invalid('Choose a valid record.');
  return value.toLowerCase();
}
function label(text: string, max: number) {
  if (typeof text !== 'string' || !text.trim() || text.trim().length > max)
    invalid('Enter between 1 and ' + max + ' characters.');
  return text.trim();
}
const denied = () => new PipelineError('FORBIDDEN', 'Sales Pipeline is unavailable for this operation.');
function decision(ctx: PipelineContext, f: string, target: Target, write = false) {
  const result = authorize(ctx.policy, {
    featureId: f,
    operation: write ? 'write' : 'read',
    surface: 'api',
    target: { ...target, fields: { amount: 'price' } },
    requestedFields: ['amount'],
  });
  if (!result.allowed) throw denied();
  return result;
}
function collection(ctx: PipelineContext) {
  return { id: ctx.actor.tenantId, tenantId: ctx.actor.tenantId, collection: true };
}
export interface Filter {
  search?: string | null;
  ownerId?: string | null;
  unassigned?: boolean | null;
  from?: string | null;
  until?: string | null;
  stageId?: string | null;
  sort?: 'activity' | 'oldest' | 'value' | null;
  offset?: number | null;
  limit?: number | null;
}
function instant(value?: string | null) {
  if (value == null) return null;
  const date = new Date(value);
  if (!Number.isFinite(+date) || !/^\d{4}-\d{2}-\d{2}(T.+(Z|[+-]\d{2}:\d{2}))?$/.test(value))
    invalid('Choose an ISO date or timestamp with a time zone.');
  if (value.length === 10 && date.toISOString().slice(0, 10) !== value)
    invalid('Choose a valid calendar date.');
  return date.toISOString();
}
export function filterValues(f: Filter) {
  const from = instant(f.from),
    until = instant(f.until);
  if (from && until && from >= until) invalid('The end date must follow the start.');
  if (f.ownerId && f.unassigned) invalid('Choose one salesperson filter.');
  if ((f.search?.length ?? 0) > 200) invalid('Search using up to 200 characters.');
  if (f.sort && !['activity', 'oldest', 'value'].includes(f.sort)) invalid('Unknown pipeline sort order.');
  return {
    text: f.search?.trim() || null,
    owner: f.ownerId ? uuid(f.ownerId) : null,
    unassigned: !!f.unassigned,
    from: f.from?.length === 10 ? f.from : from,
    until: f.until?.length === 10 ? f.until : until,
    stage: f.stageId ? uuid(f.stageId) : null,
  };
}
const where = `o.tenant_id=$1 AND NOT o.hidden AND ($2='all' OR o.salesperson_id=$3 OR ($2='crew' AND EXISTS(
 SELECT FROM fsm.current_crew_memberships m JOIN fsm.current_crew_memberships me ON (me.tenant_id,me.crew_id)=(m.tenant_id,m.crew_id)
 WHERE m.tenant_id=o.tenant_id AND m.member_id=o.salesperson_id AND me.member_id=$3)))
 AND ($4::text IS NULL OR strpos(lower(o.title),lower($4))>0 OR strpos(lower(c.display_name),lower($4))>0)
 AND ($5::uuid IS NULL OR o.salesperson_id=$5) AND (NOT $6::boolean OR o.salesperson_id IS NULL)
 AND ($7::text IS NULL OR o.created_at >= CASE WHEN length($7)=10 THEN ($7::date::timestamp AT TIME ZONE (SELECT timezone FROM tenants WHERE id=$1)) ELSE $7::timestamptz END)
 AND ($8::text IS NULL OR o.created_at < CASE WHEN length($8)=10 THEN ($8::date::timestamp AT TIME ZONE (SELECT timezone FROM tenants WHERE id=$1)) ELSE $8::timestamptz END)
 AND ($9::uuid IS NULL OR o.stage_id=$9)`;
const joins =
  ' FROM pipeline_opportunities o JOIN clients c ON (c.tenant_id,c.id)=(o.tenant_id,o.client_id) ';
const cardColumns = `o.id,o.client_id AS "clientId",c.display_name AS "clientName",o.request_id AS "requestId",o.quote_id AS "quoteId",
 (SELECT q.revision FROM quotes q WHERE q.tenant_id=o.tenant_id AND q.id=o.quote_id) AS "quoteRevision",o.title,o.stage_id AS "stageId",o.workflow_stage AS "workflowStage",o.salesperson_id AS "ownerId",o.outcome,o.loss_reason AS "lossReason",
 o.value_minor::text AS "valueMinor",o.currency,o.last_activity_at AS "lastActivityAt",o.created_at AS "createdAt",o.closed_at AS "closedAt",o.revision,
 greatest(0,floor(extract(epoch FROM(statement_timestamp()-o.last_activity_at))/86400))::int AS "ageDays"`;
export interface Card {
  id: string;
  clientId: string;
  clientName: string;
  requestId: string | null;
  quoteId: string | null;
  stageId: string;
  workflowStage: SystemStage;
  quoteRevision: number | null;
  ownerId: string | null;
  valueMinor: string | null;
  revision: number;
  outcome: string | null;
  ageDays: number;
}
function accessFilter(ctx: PipelineContext, feature: string, f: Filter) {
  const read = decision(ctx, feature, collection(ctx));
  const v = filterValues(f);
  return {
    params: [
      ctx.actor.tenantId,
      read.scope,
      ctx.actor.memberId,
      v.text,
      v.owner,
      v.unassigned,
      v.from,
      v.until,
      v.stage,
    ],
    price: read.fields.includes('amount'),
  };
}
export async function cards(db: PoolClient, ctx: PipelineContext, f: Filter = {}) {
  const feature = Object.keys(f).length ? 'AP-064' : 'AP-059';
  const { params, price } = accessFilter(ctx, feature, f),
    limit = f.limit ?? 100,
    offset = f.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isInteger(offset) || offset < 0)
    invalid('Use a page size of 1 to 200 and a nonnegative offset.');
  if (f.sort === 'value' && !price) throw denied();
  const order =
    f.sort === 'value'
      ? 'o.currency,o.value_minor DESC NULLS LAST,o.id'
      : f.sort === 'oldest'
        ? 'o.last_activity_at,o.id'
        : 'o.last_activity_at DESC,o.id';
  const { rows } = await db.query<Card>(
    'SELECT ' + cardColumns + joins + 'WHERE ' + where + ' ORDER BY ' + order + ' LIMIT $10 OFFSET $11',
    [...params, limit + 1, offset],
  );
  return {
    items: rows.slice(0, limit).map((r) => ({ ...r, valueMinor: price ? r.valueMinor : null })),
    nextOffset: rows.length > limit ? offset + limit : null,
  };
}
export async function board(db: PoolClient, ctx: PipelineContext, f: Filter = {}) {
  decision(ctx, 'AP-059', collection(ctx));
  const list = await cards(db, ctx, f);
  const t = ctx.actor.tenantId;
  const { params } = accessFilter(ctx, 'AP-059', f);
  const stages = (
    await db.query(
      `SELECT s.id,s.label,s.system_key AS "systemKey",s.position,COALESCE(totals.n,0)::int AS count
  FROM pipeline_stages s LEFT JOIN (SELECT o.stage_id,count(*) n ` +
        joins +
        ' WHERE ' +
        where +
        ` GROUP BY o.stage_id) totals ON totals.stage_id=s.id
  WHERE s.tenant_id=$1 ORDER BY s.position`,
      params,
    )
  ).rows;
  const members = (
    await db.query(
      "SELECT id,display_name AS name FROM members WHERE tenant_id=$1 AND state='active' ORDER BY display_name,id",
      [t],
    )
  ).rows;
  const configuration = (
    await db.query('SELECT revision FROM pipeline_configuration WHERE tenant_id=$1', [t])
  ).rows[0];
  const canConfigure = canWrite(ctx, 'AP-060', { id: t, tenantId: t }, configuration.revision);
  return { stages, members, configurationRevision: configuration.revision, canConfigure, ...list };
}
function canWrite(ctx: PipelineContext, f: string, target: Target, revision: number) {
  const check = {
    ...ctx,
    policy: {
      ...ctx.policy,
      evidence: {
        ...ctx.policy.evidence,
        transition: { expected: String(revision), current: String(revision), permitted: true },
      },
    },
  };
  try {
    decision(check, f, target, true);
    return true;
  } catch (e) {
    if (e instanceof PipelineError && e.code === 'FORBIDDEN') return false;
    throw e;
  }
}
export function pipelineAccess(ctx: PipelineContext) {
  try {
    decision(ctx, 'AP-059', collection(ctx));
    return true;
  } catch (e) {
    if (e instanceof PipelineError && e.code === 'FORBIDDEN') return false;
    throw e;
  }
}
async function accessible(db: PoolClient, ctx: PipelineContext, feature: string, id: string, write = false) {
  const t = ctx.actor.tenantId;
  const row = (
    await db.query<Card>(
      'SELECT ' +
        cardColumns +
        joins +
        'WHERE o.tenant_id=$1 AND o.id=$2 AND NOT o.hidden' +
        (write ? ' FOR UPDATE OF o' : ''),
      [t, uuid(id)],
    )
  ).rows[0];
  if (!row) unavailable();
  const shared = await db.query<{ crew_id: string }>(
    'SELECT DISTINCT me.crew_id FROM fsm.current_crew_memberships m JOIN fsm.current_crew_memberships me ON (m.tenant_id,m.crew_id)=(me.tenant_id,me.crew_id) WHERE m.tenant_id=$1 AND m.member_id=$2 AND me.member_id=$3',
    [t, row.ownerId, ctx.actor.memberId],
  );
  const crews = shared.rows.map((r) => r.crew_id);
  const policy = { ...ctx.policy, principal: { ...ctx.policy.principal, crewIds: crews } };
  const target = { id: row.id, tenantId: t, ownerId: row.ownerId ?? undefined, crewIds: crews };
  const allowed = decision({ ...ctx, policy }, feature, target, write);
  return {
    ...row,
    valueMinor: allowed.fields.includes('amount') ? row.valueMinor : null,
    target,
    recordContext: { ...ctx, policy },
  };
}
export async function brief(db: PoolClient, ctx: PipelineContext, id: string) {
  const card = await accessible(db, ctx, 'AP-059', id);
  const { rows: tasks } = await db.query(
    'SELECT id,owner_id AS "ownerId",title,due_at AS "dueAt",completed FROM opportunity_tasks WHERE tenant_id=$1 AND opportunity_id=$2 ORDER BY completed,due_at NULLS LAST,id',
    [ctx.actor.tenantId, card.id],
  );
  const { rows: events } = await db.query(
    'SELECT e.id,s.label AS stage,e.source,e.occurred_at AS "occurredAt" FROM pipeline_stage_events e JOIN pipeline_stages s ON(e.tenant_id,e.to_stage_id)=(s.tenant_id,s.id) WHERE e.tenant_id=$1 AND e.opportunity_id=$2 ORDER BY e.occurred_at DESC,e.id DESC LIMIT 50',
    [ctx.actor.tenantId, card.id],
  );
  const recipients = (
    await db.query(
      'SELECT id,display_name AS name FROM contacts WHERE tenant_id=$1 AND client_id=$2 ORDER BY display_name,id',
      [ctx.actor.tenantId, card.clientId],
    )
  ).rows;
  return {
    ...card,
    tasks,
    events,
    recipients,
    canAssign: canWrite(card.recordContext, 'AP-062', card.target, card.revision),
    canMove: canWrite(card.recordContext, 'AP-061', card.target, card.revision),
    canManageTasks: canWrite(card.recordContext, 'AP-063', card.target, card.revision),
  };
}
export async function outcomes(db: PoolClient, ctx: PipelineContext, f: Filter = {}) {
  const { params, price } = accessFilter(ctx, 'AP-065', f);
  const base = joins + ' WHERE ' + where + ' AND o.outcome IS NOT NULL ';
  const counts = (
    await db.query(
      "SELECT count(*) FILTER(WHERE outcome='won')::int AS won,count(*) FILTER(WHERE outcome='lost')::int AS lost" +
        base,
      params,
    )
  ).rows[0] as { won: number; lost: number };
  const totals = price
    ? (
        await db.query(
          'SELECT currency,COALESCE(sum(value_minor) FILTER(WHERE outcome=\'won\'),0)::text AS "wonMinor",COALESCE(sum(value_minor) FILTER(WHERE outcome=\'lost\'),0)::text AS "lostMinor"' +
            base +
            ' GROUP BY currency ORDER BY currency',
          params,
        )
      ).rows
    : [];
  const losses = (
    await db.query(
      "SELECT COALESCE(nullif(o.loss_reason,''),'Unspecified') AS reason,count(*)::int AS count" +
        base +
        " AND o.outcome='lost' GROUP BY 1 ORDER BY count(*) DESC,1",
      params,
    )
  ).rows;
  return {
    ...counts,
    winRateBps:
      counts.won + counts.lost ? Math.round((counts.won * 10000) / (counts.won + counts.lost)) : null,
    totals,
    losses,
  };
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v)]),
    );
  return value;
}
type MutationResult = { id: string; revision: number };
async function once(
  db: PoolClient,
  ctx: PipelineContext,
  op: string,
  input: { commandId: string },
  run: () => Promise<MutationResult>,
) {
  const t = ctx.actor.tenantId,
    k = uuid(input.commandId),
    hash = createHash('sha256')
      .update(JSON.stringify(canonical(input)))
      .digest('hex');
  const previous = (
    await db.query(
      'SELECT actor_id,operation,input_digest,result FROM pipeline_commands WHERE tenant_id=$1 AND id=$2',
      [t, k],
    )
  ).rows[0];
  if (previous) {
    if (
      previous.actor_id !== ctx.actor.memberId ||
      previous.operation !== op ||
      previous.input_digest !== hash
    )
      conflict('This command ID was already used.');
    return previous.result as MutationResult;
  }
  const result = await run();
  await db.query(
    'INSERT INTO pipeline_commands(tenant_id,id,actor_id,operation,input_digest,result) VALUES($1,$2,$3,$4,$5,$6)',
    [t, k, ctx.actor.memberId, op, hash, result],
  );
  await db.query(
    `INSERT INTO audit_events(tenant_id,actor_id,actor_type,event_type,object_type,object_id,safe_diff,request_id)
 VALUES($1,$2,'member',$3,'pipeline',$4,$5,$6)`,
    [t, ctx.actor.memberId, op, result.id, { revision: result.revision }, k],
  );
  return result;
}
async function member(db: PoolClient, t: string, id: string | null) {
  if (
    id != null &&
    !(await db.query("SELECT FROM members WHERE tenant_id=$1 AND id=$2 AND state='active'", [t, uuid(id)]))
      .rowCount
  )
    invalid('Choose an active workspace member.');
}
export interface Configure {
  commandId: string;
  expectedRevision: number;
  stages: { id?: string | null; label: string }[];
}
export async function configure(db: PoolClient, ctx: PipelineContext, input: Configure) {
  const t = ctx.actor.tenantId;
  decision(ctx, 'AP-060', { id: t, tenantId: t }, true);
  return once(db, ctx, 'pipeline.stages.configured', input, async () => {
    const conf = (
      await db.query('SELECT revision FROM pipeline_configuration WHERE tenant_id=$1 FOR UPDATE', [t])
    ).rows[0];
    if (conf.revision !== input.expectedRevision)
      conflict('The stage list changed. Reopen it before saving.');
    if (input.stages.length > 25) invalid('Use at most 25 custom stages.');
    const old = (
      await db.query<{ id: string; custom_slot: number }>(
        "SELECT id,custom_slot FROM pipeline_stages WHERE tenant_id=$1 AND kind='custom'",
        [t],
      )
    ).rows;
    const ids = new Set(input.stages.filter((s) => s.id).map((s) => uuid(s.id!)));
    const labels = input.stages.map((s) => label(s.label, 80));
    if (
      ids.size !== old.length ||
      old.some((s) => !ids.has(s.id)) ||
      new Set(labels.map((s) => s.toLowerCase())).size !== labels.length ||
      ids.size !== input.stages.filter((s) => s.id).length
    )
      invalid('Include every existing custom stage once and use distinct names.');
    const reserved = (
      await db.query<{ label: string }>(
        "SELECT label FROM pipeline_stages WHERE tenant_id=$1 AND kind='system'",
        [t],
      )
    ).rows;
    if (labels.some((s) => reserved.some((r) => s.toLowerCase() === r.label.toLowerCase())))
      invalid('Use a name distinct from the fixed stages.');
    await db.query("UPDATE pipeline_stages SET position=position+100 WHERE tenant_id=$1 AND kind='custom'", [
      t,
    ]);
    let slot = old.reduce((m, s) => Math.max(m, s.custom_slot), 0);
    for (const [i, s] of input.stages.entries()) {
      if (s.id)
        await db.query(
          "UPDATE pipeline_stages SET label=$3,position=$4,version=version+1 WHERE tenant_id=$1 AND id=$2 AND kind='custom'",
          [t, uuid(s.id), labels[i], 10 + i],
        );
      else
        await db.query(
          "INSERT INTO pipeline_stages(tenant_id,kind,label,position,custom_slot) VALUES($1,'custom',$2,$3,$4)",
          [t, labels[i], 10 + i, ++slot],
        );
    }
    return (
      await db.query(
        'UPDATE pipeline_configuration SET revision=revision+1 WHERE tenant_id=$1 RETURNING tenant_id AS id,revision',
        [t],
      )
    ).rows[0];
  });
}
interface Base {
  commandId: string;
  opportunityId: string;
  expectedRevision: number;
}
async function writeCard(
  db: PoolClient,
  ctx: PipelineContext,
  feature: string,
  op: string,
  input: Base,
  change: (card: Card) => Promise<void>,
) {
  const card = await accessible(db, ctx, feature, input.opportunityId, true),
    t = ctx.actor.tenantId;
  return once(db, ctx, op, input, async () => {
    if (card.revision !== input.expectedRevision)
      conflict('The opportunity changed. Reopen it before saving.');
    await change(card);
    return (
      await db.query('SELECT id,revision FROM pipeline_opportunities WHERE tenant_id=$1 AND id=$2', [
        t,
        card.id,
      ])
    ).rows[0];
  });
}
export function assign(db: PoolClient, ctx: PipelineContext, input: Base & { ownerId?: string | null }) {
  const t = ctx.actor.tenantId;
  return writeCard(db, ctx, 'AP-062', 'pipeline.owner.changed', input, async (c) => {
    await member(db, t, input.ownerId ?? null);
    await db.query(
      'UPDATE pipeline_opportunities SET salesperson_id=$3,owner_overridden=true,revision=revision+1,last_activity_at=statement_timestamp() WHERE tenant_id=$1 AND id=$2',
      [t, c.id, input.ownerId ?? null],
    );
  });
}
export interface TaskInput extends Base {
  taskId?: string | null;
  ownerId?: string | null;
  title: string;
  dueAt?: string | null;
  completed: boolean;
  remove?: boolean | null;
}
export function task(db: PoolClient, ctx: PipelineContext, input: TaskInput) {
  const t = ctx.actor.tenantId;
  return writeCard(db, ctx, 'AP-063', 'pipeline.task.changed', input, async (c) => {
    const taskId = input.taskId ? uuid(input.taskId) : null;
    if (
      taskId &&
      !(
        await db.query('SELECT FROM opportunity_tasks WHERE tenant_id=$1 AND opportunity_id=$2 AND id=$3', [
          t,
          c.id,
          taskId,
        ])
      ).rowCount
    )
      unavailable();
    if (input.remove) {
      if (!taskId) invalid('Choose a task to remove.');
      await db.query('DELETE FROM opportunity_tasks WHERE tenant_id=$1 AND opportunity_id=$2 AND id=$3', [
        t,
        c.id,
        taskId,
      ]);
    } else {
      await member(db, t, input.ownerId ?? null);
      const free = (
        await db.query<{ slot: number }>(
          `SELECT n::int AS slot FROM generate_series(1,5) n WHERE NOT EXISTS(
        SELECT FROM opportunity_tasks WHERE tenant_id=$1 AND opportunity_id=$2 AND completed=$3 AND slot=n AND id IS DISTINCT FROM $4::uuid) ORDER BY n LIMIT 1`,
          [t, c.id, input.completed, taskId],
        )
      ).rows[0];
      if (!free) conflict('An opportunity supports five open and five completed tasks.');
      const args = [
        t,
        c.id,
        taskId,
        label(input.title, 200),
        input.ownerId ?? null,
        instant(input.dueAt),
        input.completed,
        free.slot,
      ];
      await db.query(
        `INSERT INTO opportunity_tasks(tenant_id,opportunity_id,id,title,owner_id,due_at,completed,slot)
       VALUES($1,$2,COALESCE($3::uuid,gen_random_uuid()),$4,$5,$6,$7,$8)
       ON CONFLICT(tenant_id,id) DO UPDATE SET title=excluded.title,owner_id=excluded.owner_id,due_at=excluded.due_at,
       completed=excluded.completed,slot=excluded.slot`,
        args,
      );
    }
    await db.query(
      'UPDATE pipeline_opportunities SET revision=revision+1,last_activity_at=statement_timestamp() WHERE tenant_id=$1 AND id=$2',
      [t, c.id],
    );
  });
}
export interface MoveInput extends Base {
  stageId: string;
  quoteRevision?: number | null;
  contactId?: string | null;
  channel?: 'email' | 'sms' | null;
  lossReason?: string | null;
  customerApprovalConfirmed?: boolean | null;
}
export type Workflow = (
  db: PoolClient,
  ctx: PipelineContext,
  card: Card,
  to: SystemStage,
  input: MoveInput,
) => Promise<void>;
export function move(db: PoolClient, ctx: PipelineContext, input: MoveInput, workflow: Workflow) {
  const t = ctx.actor.tenantId;
  return writeCard(db, ctx, 'AP-061', 'pipeline.opportunity.moved', input, async (c) => {
    const dest = (
      await db.query<{ system_key: SystemStage | null }>(
        'SELECT system_key FROM pipeline_stages WHERE tenant_id=$1 AND id=$2',
        [t, uuid(input.stageId)],
      )
    ).rows[0];
    if (!dest) unavailable();
    if (c.stageId === input.stageId) return;
    if (c.outcome) conflict('Closed opportunities require a source-document workflow to reopen.');
    if (dest.system_key && dest.system_key !== c.workflowStage) {
      const order: Record<SystemStage, number> = { request: 0, draft: 1, sent: 2, won: 3, lost: 3 };
      if (order[dest.system_key] <= order[c.workflowStage])
        conflict('The source workflow cannot move backward.');
      await workflow(db, ctx, c, dest.system_key, input);
      if (
        !(
          await db.query('SELECT FROM pipeline_opportunities WHERE tenant_id=$1 AND id=$2 AND stage_id=$3', [
            t,
            c.id,
            input.stageId,
          ])
        ).rowCount
      )
        conflict('The requested business workflow did not reach this stage.');
      return;
    }
    const newRow = await db.query(
      'UPDATE pipeline_opportunities SET stage_id=$3,revision=revision+1,last_activity_at=statement_timestamp() WHERE tenant_id=$1 AND id=$2 RETURNING revision',
      [t, c.id, input.stageId],
    );
    await db.query(
      "INSERT INTO pipeline_stage_events(tenant_id,opportunity_id,from_stage_id,to_stage_id,source,event_key) VALUES($1,$2,$3,$4,'drag',$5)",
      [t, c.id, c.stageId, input.stageId, c.id + ':' + newRow.rows[0].revision],
    );
  });
}
