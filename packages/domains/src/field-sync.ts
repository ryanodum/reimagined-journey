import { financialViewer, financialPermission, financialPreview } from './financial-staff.ts';
import { financialInvoicePage } from './financial-pages.ts';
import { jobTarget } from './jobs-access.ts';
import { priceInvoice, priceInvoiceSnapshot } from './financial-invoices.ts';
import { projectLines } from './financial-progress.ts';
import { computeActiveMemberDiscount } from './membership-discounts.ts';
import { memberSavings } from './quote-pricing.ts';
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { authorize, authorizeNamed } from '../../policy/src/index.ts';
import type { PolicyDecision, Target, TrustedPolicyContext } from '../../policy/src/types.ts';
import type {
  DayVisit,
  FieldAck,
  FieldCommand,
  FieldSnapshot,
} from '../../contracts/src/field-offline.ts';
import {
  fail,
  fieldParent,
  fieldVisitParents,
  permitsFieldAction,
  requireVisitWorkDay,
  type Bound,
  fieldDecision,
  uuid,
  type FieldRecordContext,
} from './field-records-access.ts';
import { appendFieldNote, listDayNotes, saveChecklistAnswers } from './field-records.ts';
import { listDayChecklists } from './field-records-checklists.ts';
import { applyOfflineTimer } from './workforce.ts';
import { completeJobVisit } from './jobs-visits.ts';
import { deductJobMaterial, listStockLevels } from './inventory.ts';
import { annotateFieldPhoto, type FieldAnnotation } from './field-records-markup.ts';

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v)])
    );
  return value;
}
function stepId(id: string) {
  const hash = createHash('sha256')
    .update('field-command:' + id)
    .digest('hex');
  return (
    hash.slice(0, 8) +
    '-' +
    hash.slice(8, 12) +
    '-4' +
    hash.slice(13, 16) +
    '-8' +
    hash.slice(17, 20) +
    '-' +
    hash.slice(20, 32)
  );
}
function must(proof: PolicyDecision) {
  if (!proof.allowed)
    fail('FORBIDDEN', 'Your current permissions do not allow this field operation.');
}
function allow(
  policy: TrustedPolicyContext,
  target: Target,
  id: string,
  operation: 'read' | 'write'
) {
  return authorize(policy, { featureId: id, surface: 'api', operation, target });
}
async function device(db: PoolClient, ctx: FieldRecordContext, id: string) {
  const d = await db.query(
    'SELECT id FROM field_devices WHERE tenant_id=$1 AND member_id=$2 AND id=$3 AND revoked_at IS NULL FOR SHARE',
    [ctx.actor.tenantId, ctx.actor.memberId, uuid(id)]
  );
  if (!d.rowCount) fail('FORBIDDEN', 'Device access has ended. Sign in and refresh your schedule.');
  must(
    allow(
      ctx.policy,
      { id, tenantId: ctx.actor.tenantId, ownerId: ctx.actor.memberId },
      'OPS067',
      'read'
    )
  );
}
function writePolicy(policy: TrustedPolicyContext, version: number) {
  return {
    ...policy,
    transaction: policy.transaction ?? {},
    evidence: {
      ...policy.evidence,
      transition: { expected: String(version), current: String(version), permitted: true },
    },
  };
}
function nested(policy: TrustedPolicyContext, proof: PolicyDecision, id: string, target: Target) {
  return allow(
    {
      ...policy,
      evidence: {
        ...policy.evidence,
        requiredChecks: [{ kind: 'field_change', featureId: id, targetId: target.id }],
        nestedChecks: [{ kind: 'field_change', decision: proof }],
      },
    },
    target,
    'OPS066',
    'write'
  );
}
export async function fieldDaySnapshot(
  db: PoolClient,
  ctx: FieldRecordContext,
  input: { installKey: string; platform: 'ios' | 'android' | 'web'; locale: string; recoveryVisitIds?: string[] }
): Promise<FieldSnapshot & {upcomingVisits: DayVisit[]}> {
  const t = ctx.actor.tenantId,
    m = ctx.actor.memberId;
  const d = await db.query<{ id: string }>(
    `INSERT INTO field_devices(tenant_id,install_key,member_id,platform,locale,last_active_at)
 VALUES($1,$2,$3,$4,$5,now()) ON CONFLICT(tenant_id,install_key) DO UPDATE SET last_active_at=now(),locale=excluded.locale
 WHERE field_devices.member_id=excluded.member_id AND field_devices.platform=excluded.platform AND field_devices.revoked_at IS NULL RETURNING id`,
    [t, uuid(input.installKey), m, input.platform, input.locale]
  );
  if (!d.rowCount) fail('FORBIDDEN', 'Device registration is unavailable.');
  await device(db, ctx, d.rows[0].id);
  // Bind explicit logout to the most recent session on this installation without
  // invalidating already queued mention notifications on routine renewal.
  await db.query(`UPDATE field_push_subscriptions p SET session_id=$4 WHERE tenant_id=$1 AND device_id=$2
    AND member_id=$3 AND enabled AND session_id<>$4 AND EXISTS (SELECT FROM access_sessions a
    WHERE (a.tenant_id,a.id)=(p.tenant_id,p.session_id) AND a.revoked_at IS NULL)`,
    [t,d.rows[0].id,m,ctx.actor.sessionId]);
  const clock = (
    await db.query<{ activeShiftTimerId: string | null; timezone: string; localDay: string; asOf: string }>(
      `SELECT (SELECT e.id FROM time_entries e WHERE e.tenant_id=$1 AND e.member_id=$2
        AND e.ended_at IS NULL AND NOT EXISTS (SELECT FROM visits v WHERE (v.tenant_id,v.schedule_item_id)=(e.tenant_id,e.schedule_item_id))
        LIMIT 1) AS "activeShiftTimerId",timezone, (now() AT TIME ZONE timezone)::date::text AS "localDay",to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "asOf" FROM tenants WHERE id=$1`,
      [t, m],
    )
  ).rows[0];
  const eligible = await db.query<
    Omit<DayVisit, 'allowNotes' | 'allowTimer' | 'allowComplete' | 'checklists'> & {upcoming: boolean}
  >(
    `SELECT v.id,j.id AS "jobId",s.title,c.id AS "clientId",ST_Y(p.location::geometry) latitude,ST_X(p.location::geometry) longitude,c.display_name AS "clientName",concat_ws(', ',p.address_line,p.city,p.region,p.postal_code) AS address,
 coalesce(v.instruction_override,j.instructions,'') AS instructions,s.local_day>(now() AT TIME ZONE s.tzid)::date AS upcoming,s.version::int,s.starts_at AS "startsAt",s.ends_at AS "endsAt",s.local_day::text AS "localDay",s.tzid AS timezone,ds.position AS "routePosition",s.state='completed' AS completed,
 (SELECT te.id FROM time_entries te WHERE te.tenant_id=v.tenant_id AND te.schedule_item_id=s.id AND te.member_id=$2 AND te.ended_at IS NULL LIMIT 1) AS "activeTimerId"
 FROM visits v JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id)
 JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
 JOIN clients c ON(c.tenant_id,c.id)=(j.tenant_id,j.client_id) JOIN properties p ON(p.tenant_id,p.id)=(j.tenant_id,j.property_id)
 LEFT JOIN dispatch_routes r ON r.tenant_id=v.tenant_id AND r.route_day=s.local_day AND r.member_id=$2
 LEFT JOIN dispatch_stops ds ON ds.tenant_id=r.tenant_id AND ds.route_id=r.id AND ds.visit_id=v.id
 WHERE v.tenant_id=$1 AND (s.local_day BETWEEN (now() AT TIME ZONE s.tzid)::date AND (now() AT TIME ZONE s.tzid)::date + 2 OR
 (s.local_day<(now() AT TIME ZONE s.tzid)::date AND (v.id=ANY($3::uuid[]) OR EXISTS (
 SELECT FROM time_entries e WHERE (e.tenant_id,e.schedule_item_id)=(s.tenant_id,s.id) AND e.member_id=$2 AND e.ended_at IS NULL)))) AND s.state<>'cancelled'
 AND EXISTS(SELECT 1 FROM schedule_assignments a WHERE a.tenant_id=v.tenant_id AND a.member_id=$2 AND a.schedule_item_id=s.id)
 ORDER BY (s.local_day=(now() AT TIME ZONE s.tzid)::date) DESC,s.local_day,ds.position NULLS LAST,s.starts_at NULLS LAST,s.title,v.id`,
    [t, m, input.recoveryVisitIds ?? []],
  );
  const visits: DayVisit[] = [];
  const permitted: Bound[] = [];
  const parents = await fieldVisitParents(db, ctx, eligible.rows.map((row) => row.id));
  const upcoming = new Set<string>();
  for (const {upcoming: future, ...row} of eligible.rows) {
    if (future) upcoming.add(row.id);
    const bound = parents.get(row.id)!;
    if (!allow(bound.policy, bound.target, 'OPS065', 'read').allowed) continue;
    const policy = writePolicy(bound.policy, row.version);
    const allowNotes = permitsFieldAction({ ...bound, policy }, 'OPS068', 'write');
    const allowTimer = allow(
      {
        ...policy,
        evidence: { ...policy.evidence, payroll: { locked: false, periodTenantId: t } },
      },
      bound.target,
      'OPS082',
      'write'
    ).allowed;
    const done = authorizeNamed(policy, 'completeServiceVisit', {
      featureId: 'OPS055',
      surface: 'api',
      operation: 'write',
      target: bound.target,
    });
    permitted.push(bound);
    visits.push({
      ...row,
      allowNotes: !row.completed && allowNotes,
      allowTimer: allowTimer && (!row.completed || !!row.activeTimerId),
      activeTimerId: allowTimer ? row.activeTimerId : null,
      allowComplete: !row.completed && nested(policy, done, 'OPS055', bound.target).allowed,
      checklists: [],
      notes: [],
    });
  }
  const checklists = await listDayChecklists(db, ctx, permitted);
  const notes = await listDayNotes(db, ctx, permitted);
  const assetIds = [...notes.values()].flatMap(rows => rows.flatMap(note => note.assets.map(a => a.id)));
  const captions = new Map<string, string>();
  if (assetIds.length) {
    // Only return text already visible on the rendered images attached to authorized notes.
    const { rows } = await db.query<{id:string; caption:string}>(
      `SELECT rendered_asset_id AS id, string_agg(mark->>'text', ' · ' ORDER BY n) AS caption
       FROM media_annotations CROSS JOIN LATERAL jsonb_array_elements(drawing) WITH ORDINALITY entry(mark,n)
       WHERE tenant_id=$1 AND rendered_asset_id=ANY($2::uuid[]) AND mark->>'kind'='text'
       GROUP BY rendered_asset_id`, [t, assetIds]
    );
    for (const row of rows) captions.set(row.id, row.caption);
  }
  for (const visit of visits) {
    const itemId = parents.get(visit.id)!.itemId;
    visit.checklists = itemId ? checklists.get(itemId) ?? [] : [];
    visit.notes = (notes.get(visit.id) ?? []).map(note => ({
      ...note, assets: note.assets.map(a => captions.has(a.id) ? {...a, caption: captions.get(a.id)} : a)
    }));
  }
  return {
    tenantId: t,
    memberId: m,
    deviceId: d.rows[0].id,
    asOf: clock.asOf,
    localDay: clock.localDay,
    timezone: clock.timezone,
    activeShiftTimerId: clock.activeShiftTimerId,
    visits: visits.filter(row => !upcoming.has(row.id)),
    upcomingVisits: visits.filter(row => upcoming.has(row.id)),
    truckStock: authorizeNamed(ctx.policy, 'readInventory', {
      featureId: 'OPS001',
      surface: 'api',
      operation: 'read',
      target: { id: t, tenantId: t, collection: true },
    }).allowed
      ? (await listStockLevels(db, ctx, undefined, true)).map(
          ({ id, locationId, catalogItemId, itemName, locationName, quantityOnHand }) => ({
            id,
            locationId,
            catalogItemId,
            itemName,
            locationName,
            quantityOnHand,
          }),
        )
      : [],
  };
}
async function fieldCommandContext(
  db: PoolClient,
  ctx: FieldRecordContext,
  input: FieldCommand & {cachedLocalDay?:string}
) {
  const t = ctx.actor.tenantId,
    m = ctx.actor.memberId,
    op = uuid(input.operationId),
    visit = uuid(input.visitId),
    deviceId = uuid(input.deviceId);
  await device(db, ctx, deviceId);
  const hash = createHash('sha256')
    .update(JSON.stringify(canonical(input)))
    .digest();
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    t + '/' + deviceId + '/' + op,
  ]);
  const prior = await db.query<{ payload_hash: Buffer; result: FieldAck; appliedAt: string }>(
    `SELECT payload_hash,result,to_char(applied_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "appliedAt"
    FROM field_sync_receipts WHERE tenant_id=$1 AND device_id=$2 AND operation_id=$3`,
    [t, deviceId, op],
  );
  if (prior.rowCount) {
    if (!prior.rows[0].payload_hash.equals(hash))
      fail('CONFLICT', 'This operation ID is already bound to different work.');
    return { prior:{ ...prior.rows[0].result, appliedAt: prior.rows[0].appliedAt } };
  }
  const assigned = await db.query<{ version: number; conflict_version: number; local_day: string; state: string; active_timer: string | null }>(
    `SELECT s.version::int,coalesce(s.field_conflict_version,s.version)::int conflict_version,s.local_day::text,s.state,CASE WHEN s.state='completed' THEN
      (SELECT e.id FROM time_entries e WHERE e.tenant_id=s.tenant_id AND e.schedule_item_id=s.id
         AND e.member_id=$3 AND e.ended_at IS NULL LIMIT 1) END AS active_timer
     FROM visits v JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
 WHERE v.tenant_id=$1 AND v.id=$2 AND EXISTS (SELECT 1 FROM schedule_assignments a WHERE a.tenant_id=v.tenant_id AND a.member_id=$3 AND a.schedule_item_id=s.id) FOR UPDATE OF s`,
    [t, visit, m]
  );
  if (!assigned.rowCount || assigned.rows[0].state === 'cancelled')
    fail('CONFLICT', 'This visit is no longer assigned to your current schedule.');
  if (
    assigned.rows[0].state === 'completed' &&
    !(input.body.kind === 'timer_event' &&
      input.body.action === 'stop' &&
      input.body.timerId === assigned.rows[0].active_timer)
  )
    fail('CONFLICT', 'This visit is already completed.');
  if (!(input.body.kind === 'timer_event' && input.body.action === 'stop'))
    await requireVisitWorkDay(db, t, visit);
  const actual = assigned.rows[0].version;
  if ((input.cachedLocalDay !== undefined && input.cachedLocalDay !== assigned.rows[0].local_day) ||
      actual !== input.baseVersion && (input.baseVersion > actual || input.baseVersion < assigned.rows[0].conflict_version))
    fail(
      'CONFLICT',
      'The visit changed after it was cached. Review its current schedule before replay.'
    );
  const body = input.body,
    commandId = stepId(op);
  const bound = await fieldParent(db, ctx, { kind: 'visit', id: visit }),
    live = writePolicy(bound.policy, actual);
  const child =
    body.kind === 'timer_event'
      ? 'OPS082'
      : body.kind === 'complete_visit'
        ? 'OPS055'
        : body.kind === 'save_checklist'
          ? 'OPS075'
          : body.kind === 'deduct_stock' ? 'OPS001' : 'OPS068';
  const inherited =
    body.kind === 'timer_event'
      ? { ...live, evidence: { ...live.evidence, payroll: { locked: false, periodTenantId: t } } }
      : live;
  const proof =
    body.kind === 'complete_visit'
      ? authorizeNamed(inherited, 'completeServiceVisit', {
          featureId: child,
          surface: 'api',
          operation: 'write',
          target: bound.target,
        })
      : body.kind === 'deduct_stock'
        ? authorizeNamed(inherited, 'editInventory', { featureId: child, surface: 'api', operation: 'write', target: bound.target })
        : body.kind === 'add_note'
        ? fieldDecision({ ...bound, policy: inherited }, child)
        : allow(inherited, bound.target, child, 'write');
  must(nested(inherited, proof, child, bound.target));
  return {t,m,op,deviceId,visit,actual,bound,commandId,hash};
}

function noteCaptions(input: FieldCommand, parent: Bound['parent'], commandId: string): FieldAnnotation[] {
  const body = input.body;
  if (body.kind !== 'add_note') return [];
  return (body.captions ?? []).map((caption) => {
    if (!body.assetIds.includes(caption.assetId))
      fail('INVALID_INPUT', 'Choose a photo attached to this note.');
    return {
      commandId: stepId(commandId + '/' + caption.assetId),
      parent,
      assetId: caption.assetId,
      expectedRevision: 0,
      purpose: 'note',
      drawing: [
        { kind: 'text', text: caption.text, points: [{ x: 0.05, y: 0.12 }], color: '#B8282F', width: 0.02 }
      ]
    };
  });
}
export async function pendingFieldCaptions(db: PoolClient, ctx: FieldRecordContext, input: FieldCommand) {
  const state = await fieldCommandContext(db, ctx, input);
  return state.prior ? [] : noteCaptions(input, state.bound.parent, state.commandId);
}
export async function replayFieldCommand(
  db: PoolClient,
  ctx: FieldRecordContext,
  input: FieldCommand,
  files?: Parameters<typeof annotateFieldPhoto>[3]
): Promise<FieldAck> {
  const state = await fieldCommandContext(db, ctx, input);
  if (state.prior) return state.prior;
  const { t, m, op, deviceId, visit, actual, bound, commandId, hash } = state,
    body = input.body;
  let id: string,
    revision: number | null = null;
  if (body.kind === 'add_note') {
    const assetIds = [...body.assetIds];
    for (const caption of noteCaptions(input, bound.parent, commandId)) {
      const index = assetIds.indexOf(caption.assetId);
      if (index < 0) fail('INVALID_INPUT', 'Choose a photo attached to this note.');
      const rendered = await annotateFieldPhoto(db, ctx, caption, files);
      assetIds[index] = rendered.renderedId;
    }
    const result = await appendFieldNote(db, ctx, {
      commandId,
      parent: { kind: 'visit', id: visit },
      body: body.body,
      assetIds
    });
    id = result.id;
    revision = result.revision;
  } else if (body.kind === 'save_checklist') {
    const within = await db.query(
      `SELECT 1 FROM checklist_instances i JOIN visits v ON v.tenant_id=i.tenant_id AND v.id=$3
  WHERE i.tenant_id=$1 AND i.id=$2 AND (i.schedule_item_id=v.schedule_item_id OR(i.schedule_item_id IS NULL AND i.job_id=v.job_id))`,
      [t, uuid(body.instanceId), visit]
    );
    if (!within.rowCount) fail('FORBIDDEN', 'Checklist is unavailable on the selected visit.');
    const r = await saveChecklistAnswers(db, ctx, {
      commandId,
      instanceId: body.instanceId,
      expectedRevision: body.expectedRevision,
      answers: body.answers,
      offline: true
    });
    id = r.id;
    revision = r.revision;
  } else if (body.kind === 'timer_event') {
    const r = await applyOfflineTimer(db, ctx, {
      commandId,
      memberId: m,
      timerId: body.timerId,
      visitId: visit,
      instant: body.instant,
      monotonicMs: body.monotonicMs,
      bootId: body.bootId,
      action: body.action,
    });
    id = r.id;
    revision = r.version;
  } else if (body.kind === 'deduct_stock') {
    const movement = await deductJobMaterial(db, ctx, {
      commandId,
      visitId: visit,
      jobId: bound.jobId!,
      locationId: body.locationId,
      catalogItemId: body.catalogItemId,
      billToJob: body.billToJob,
      quantity: body.quantity
    });
    id = movement.id;
  } else if (body.kind === 'complete_visit') {
    const r = await completeJobVisit(db, ctx, {
      requestId: commandId,
      visitId: visit,
      expectedVersion: actual,
      acceptWarnings: body.acceptWarnings
    });
    id = r.visitId;
    revision = r.version;
  } else fail('INVALID_INPUT', 'Unsupported field operation.');
  const result = { operationId: op, kind: body.kind, resourceId: id, revision,
    ...(actual !== input.baseVersion ? {rebasedFromVersion: input.baseVersion, appliedVersion: actual} : {}) };
  const receipt = await db.query<{ appliedAt: string }>(
    `INSERT INTO field_sync_receipts(tenant_id,device_id,operation_id,kind,payload_hash,result,applied_at)
     VALUES($1,$2,$3,$4,$5,$6,clock_timestamp())
     RETURNING to_char(applied_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "appliedAt"`,
    [t, deviceId, op, body.kind, hash, JSON.stringify(result)]
  );
  return { ...result, appliedAt: receipt.rows[0].appliedAt };
}

export async function fieldInvoicePreview(db: PoolClient, ctx: FieldRecordContext, jobId:string, day:string) {
  const actor=await financialViewer(db,ctx), t=ctx.actor.tenantId;
  const target=await jobTarget(db,t,jobId);
  financialPermission(actor,'OPS059',target,false);
  financialPermission(financialPreview(actor),'FIN-028',target,true);
  const job=(await db.query('SELECT client_id,property_id,currency,quote_id,version FROM jobs WHERE tenant_id=$1 AND id=$2',[t,jobId])).rows[0];
  const lines=await projectLines(db,t,jobId);
  const input={tenantId:t,clientId:job.client_id,jobId,propertyId:job.property_id,currency:job.currency,
    issuedOn:day,dueOn:day,sourceKey:'staff/preview',lines};
  let price=await priceInvoice(db,input);
  if (!job.quote_id) {
    const rules=await computeActiveMemberDiscount(db,t,job.client_id,lines.map((l,i)=>({...l,id:String(i)})),job.currency);
    const savings=memberSavings(price.lines.map((l,i)=>({id:String(i),gross:l.gross,eligible:!l.item.discountBps && !l.lineDiscount})),rules);
    if (savings.membershipId) price=priceInvoiceSnapshot({...input,lines:lines.map((l,i)=>savings.memberAmounts[i]
      ? {...l,discountMinor:String(savings.memberAmounts[i])} : l)},price.taxSnapshot);
  }
  return {version:job.version,subtotalMinor:String(price.subtotal),discountMinor:String(price.discount),
    taxMinor:String(price.tax),totalMinor:String(price.total)};
}

export async function fieldInvoiceLines(db:PoolClient,ctx:FieldRecordContext,invoiceId:string) {
  const viewer=await financialViewer(db,ctx);
  const page=await financialInvoicePage(db,viewer,{first:1,status:'signable'},invoiceId);
  const invoice=page.items[0];
  if (!invoice) return fail('NOT_FOUND','Invoice unavailable.');
  const {rows}=await db.query(`SELECT description,quantity::text,net_minor::text AS "netMinor"
    FROM invoice_lines WHERE tenant_id=$1 AND invoice_id=$2 ORDER BY sequence`,[ctx.actor.tenantId,invoiceId]);
  return {invoice,lines:rows,today:page.today};
}
