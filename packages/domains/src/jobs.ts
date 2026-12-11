import { snapshotCatalogItem } from './pricebook.ts';
import { signedMinor, bps as discountBps } from './quote-pricing.ts';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { authorize, grantedScope } from '../../policy/src/index.ts';
import { crmMutation } from './crm.ts';
import { notifyDispatch } from './dispatch-commands.ts';
import { minor, quantityUnits } from './quote-pricing.ts';
import {
  activeMembers,
  configureBilling,
  configurePattern,
  resumeRecurringSchedule,
  insertVisit,
  type BillInput,
  type PatternInput,
  type VisitTime,
} from './jobs-schedules.ts';
import {
  authorizeAssignment,
  bump,
  checkVersion,
  conflict,
  date,
  forbidden,
  invalid,
  jobEvent,
  jobTarget,
  missing,
  newJobTarget,
  permit,
  priceAccess,
  str,
  uuid,
  type JobContext,
  type JobKey,
} from './jobs-access.ts';

export interface LineInput {
  id?: string;
  catalogItemId?: string | null;
  description: string;
  quantity?: string;
  unitPriceMinor?: string; discountBps?:number; discountFixedMinor?:string;
  unitCostMinor?: string;
}
export interface Changes {
  globalDiscountBps?:number; globalDiscountFixedMinor?:string;
  title?: string;
  jobNumber?: string;
  instructions?: string;
  jobType?: string;
  arrivalWindowMinutes?: number | null;
  startsOn?: string | null;
  endsOn?: string | null;
  propertyId?: string;
  memberIds?: string[];
  lines?: LineInput[];
}
export interface CreateInput extends Changes {
  requestId: string;
  clientId: string;
  propertyId: string;
  title: string;
  kind: 'one_off' | 'recurring' | 'as_needed';
  pattern?: PatternInput;
  billing?: BillInput;
  visits?: VisitTime[];
}
const summary = `j.id,j.job_number::text number,j.title,j.kind,j.status,j.version::int,j.client_id "clientId",c.display_name "clientName",j.property_id "propertyId",
  p.address_line address,j.starts_on::text "startsOn",j.ends_on::text "endsOn",j.currency,j.quote_id "quoteId",j.request_id "requestId"`;
const joins = `FROM jobs j JOIN clients c ON(c.tenant_id,c.id)=(j.tenant_id,j.client_id) JOIN properties p ON(p.tenant_id,p.id)=(j.tenant_id,j.property_id)`;
const statusFilter = `CASE $6
  WHEN 'all' THEN true WHEN 'active' THEN j.status='active' WHEN 'action_required' THEN j.status='action_required'
  WHEN 'unscheduled' THEN j.status IN ('active','action_required') AND NOT EXISTS (SELECT FROM visits v JOIN schedule_items s ON (s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id) WHERE (v.tenant_id,v.job_id)=(j.tenant_id,j.id) AND s.state='open' AND s.local_day IS NOT NULL)
  WHEN 'closed' THEN j.status='closed' WHEN 'archived' THEN j.status='archived'
  WHEN 'requires_invoicing' THEN j.status='requires_invoicing' OR (j.status NOT IN ('closed','archived') AND (
    EXISTS(SELECT FROM billing_schedules b WHERE (b.tenant_id,b.job_id)=(j.tenant_id,j.id)
      AND b.stopped_at IS NULL AND b.next_bill_at<=statement_timestamp())
    OR EXISTS(SELECT FROM fsm.ready_billing_reminders r WHERE (r.tenant_id,r.job_id)=(j.tenant_id,j.id) AND r.kind='billing_schedule')))
  WHEN 'late' THEN j.status NOT IN ('closed','archived') AND EXISTS(SELECT FROM visits v JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
    WHERE (v.tenant_id,v.job_id)=(j.tenant_id,j.id) AND s.state='open' AND coalesce(s.ends_at,(s.local_day+1)::timestamp AT TIME ZONE s.tzid)<=statement_timestamp())
  WHEN 'ending_soon' THEN j.kind<>'one_off' AND j.status NOT IN ('closed','archived') AND j.ends_on BETWEEN (statement_timestamp() AT TIME ZONE tn.timezone)::date AND (statement_timestamp() AT TIME ZONE tn.timezone)::date+30 END`;
export type ListJobsInput = { queue?: string; search?: string; limit?: number; offset?: number };
export async function listJobs(db: PoolClient, ctx: JobContext, args: ListJobsInput, counts = false) {
  const t = ctx.actor.tenantId;
  const d = permit(ctx, { id: t, tenantId: t, collection: true }, 'OPS059', 'read');
  const limit = args.limit ?? 50,
    offset = args.offset ?? 0,
    queue = args.queue ?? 'all';
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 500 ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    ![
      'all',
      'active','unscheduled',
      'action_required',
      'requires_invoicing',
      'late',
      'ending_soon',
      'closed',
      'archived',
    ].includes(queue)
  )
    invalid('Invalid jobs filter.');
  const values = [
    t,
    d.scope,
    ctx.actor.memberId,
    ctx.policy.principal.crewIds ?? [],
    args.search?.trim() ?? '',
    queue,
  ];
  const filter = `${joins} JOIN tenants tn ON tn.id=j.tenant_id JOIN fsm.job_access a ON(a.tenant_id,a.id)=(j.tenant_id,j.id)
   WHERE j.tenant_id=$1 AND ($2='all' OR a.owner_id=$3 OR ($2 IN('assigned','crew') AND $3=ANY(a.member_ids)) OR ($2='crew' AND a.crew_ids && $4::uuid[]))
   AND ($5='' OR strpos(lower(concat_ws(' ',j.job_number::text,j.title,c.display_name,p.address_line)),lower($5))>0) AND ${statusFilter}`;
  if (counts) return (await db.query('SELECT count(*)::int n ' + filter, values)).rows;
  return (
    await db.query(`SELECT ${summary} ${filter} ORDER BY j.job_number DESC,j.id LIMIT $7 OFFSET $8`, [
      ...values,
      limit,
      offset,
    ])
  ).rows;
}
export async function workCounts(db: PoolClient, ctx: JobContext) {
  const t = ctx.actor.tenantId,
    target = { id: t, tenantId: t, collection: true };
  permit(ctx, target, 'OPS054', 'read');
  // A cross-object summary is authorized independently for each resource.
  const quotes =
    grantedScope(ctx.policy.grants, 'quotes', 'read') === 'all'
      ? (await db.query('SELECT count(*)::int n FROM quotes WHERE tenant_id=$1 AND reverted_at IS NULL', [t]))
          .rows[0].n
      : null;
  const invoices =
    grantedScope(ctx.policy.grants, 'invoices', 'read') === 'all'
      ? (await db.query('SELECT count(*)::int n FROM invoices WHERE tenant_id=$1', [t])).rows[0].n
      : null;
  return { jobs: (await listJobs(db, ctx, {}, true))[0].n, quotes, invoices };
}
export async function getJob(db: PoolClient, ctx: JobContext, id: string) {
  const t = ctx.actor.tenantId,
    target = await jobTarget(db, t, uuid(id));
  permit(ctx, target, 'OPS059', 'read');
  const fields = priceAccess(ctx, target),
    base = (
      await db.query(
        `SELECT ${summary},j.quote_discount_bps "globalDiscountBps",j.discount_fixed_minor::text "globalDiscountFixedMinor",j.instructions,j.job_type "jobType",j.arrival_window_minutes "arrivalWindowMinutes",tn.timezone tzid ${joins} JOIN tenants tn ON tn.id=j.tenant_id WHERE j.tenant_id=$1 AND j.id=$2`,
        [t, id],
      )
    ).rows[0];
  const calendar = authorize(ctx.policy, {
    featureId: 'OPS037',
    operation: 'read',
    surface: 'api',
    target: { id: t, tenantId: t, collection: true },
  });
  const visits = (
    await db.query(
      `SELECT v.id,s.id "scheduleItemId",s.state,s.local_day::text AS "day",s.starts_at "startsAt",s.ends_at "endsAt",s.tzid,s.duration_minutes "durationMinutes",s.version::int,
    v.conflict_exception "conflictException",v.conflict_note "conflictNote",
    v.instruction_override "instructionOverride",coalesce(v.instruction_override,j.instructions) instructions,v.one_off_slot "oneOffSlot",v.service_round_id "roundId",
    ARRAY(SELECT DISTINCT a.member_id FROM schedule_assignments a WHERE(a.tenant_id,a.schedule_item_id)=(s.tenant_id,s.id)) "memberIds"
    FROM visits v JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id) JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
    WHERE v.tenant_id=$1 AND v.job_id=$2 AND ($3='all' OR s.created_by=$4 OR ($3 IN ('assigned','crew')
      AND EXISTS(SELECT FROM schedule_assignments a WHERE(a.tenant_id,a.schedule_item_id)=(s.tenant_id,s.id) AND a.member_id=$4 AND a.source_crew_id IS NULL))
      OR ($3='crew' AND EXISTS(SELECT FROM schedule_crews sc WHERE(sc.tenant_id,sc.schedule_item_id)=(s.tenant_id,s.id) AND sc.crew_id=ANY($5::uuid[]))))
    ORDER BY s.local_day NULLS LAST,s.starts_at NULLS LAST,v.id`,
      [
        t,
        id,
        calendar.allowed ? calendar.scope : null,
        calendar.allowed ? ctx.actor.memberId : null,
        ctx.policy.principal.crewIds ?? [],
      ],
    )
  ).rows.map((v) => ({
    ...v,
    startsAt: v.startsAt?.toISOString() ?? null,
    endsAt: v.endsAt?.toISOString() ?? null,
  }));
  const lines = (
    await db.query(
      `SELECT l.id,l.description,l.quantity::text,CASE WHEN $3 THEN l.unit_price_minor::text END "unitPriceMinor",
    CASE WHEN $3 THEN coalesce(l.quote_line_discount_bps,0) END "discountBps", CASE WHEN $3 THEN l.discount_fixed_minor::text END "discountFixedMinor", CASE WHEN $4 THEN l.unit_cost_minor::text END "unitCostMinor",l.source_quote_line_id "sourceQuoteLineId",ql.image_asset_id "imageId"
    FROM job_lines l LEFT JOIN quote_lines ql ON(ql.tenant_id,ql.id)=(l.tenant_id,l.source_quote_line_id)
    WHERE l.tenant_id=$1 AND l.job_id=$2 ORDER BY l.position`,
      [t, id, fields.price, fields.cost],
    )
  ).rows;
  const pattern =
    (
      await db.query(
        `SELECT id,rrule,tzid,starts_on::text "startsOn",ends_on::text "endsOn",local_time::text "localTime",duration_minutes "durationMinutes",materialized_until::text "through", fill_error "fillError", CASE WHEN fill_error IS NOT NULL THEN fill_retry_at::text END "retryAt"
    FROM visit_patterns WHERE tenant_id=$1 AND job_id=$2 AND retired_at IS NULL ORDER BY starts_on DESC,id LIMIT 1`,
        [t, id],
      )
    ).rows[0] ?? null;
  const bill = fields.price
    ? (
        await db.query(
          `SELECT id,mode,rrule,fixed_amount_minor::text "fixedAmountMinor",anchor_date::text "anchorDate",next_bill_at "nextBillAt",tzid,autocollect
    FROM billing_schedules WHERE tenant_id=$1 AND job_id=$2 AND stopped_at IS NULL`,
          [t, id],
        )
      ).rows[0]
    : null;
  const team = (
    await db.query<{ member_id: string }>(
      'SELECT member_id FROM job_team_members WHERE tenant_id=$1 AND job_id=$2 ORDER BY member_id',
      [t, id],
    )
  ).rows.map((r) => r.member_id);
  const edit = authorize(
    {
      ...ctx.policy,
      evidence: {
        ...ctx.policy.evidence,
        transition: { expected: String(base.version), current: String(base.version), permitted: true },
      },
    },
    { featureId: 'OPS060', operation: 'write', surface: 'api', target },
  ).allowed;
  return {
    ...base, globalDiscountBps:fields.price ? base.globalDiscountBps??0 : null, globalDiscountFixedMinor:fields.price ? base.globalDiscountFixedMinor : null,
    visits,
    lines,
    pattern,
    billing: bill ? { ...bill, nextBillAt: bill.nextBillAt?.toISOString() ?? null } : null,
    memberIds: team,
    canEdit: edit,
    canPrice: fields.price,
    canCreateInvoice: fields.price && authorize({
      ...ctx.policy,
      evidence: { ...ctx.policy.evidence, payment: {transitionAllowed:true, postedImmutable:true},
        transition: {expected:'available', current:'available', permitted:true} },
    }, {featureId:'FIN-028', operation:'write', surface:'api', target}).allowed,
    canCost: fields.cost,
    canReadMargin: authorize(ctx.policy,{featureId:'OPS101',operation:'read',surface:'api',target}).allowed,
  };
}
async function assertProperty(db: PoolClient, t: string, c: string, p: string) {
  if (
    !(
      await db.query(
        'SELECT FROM properties p JOIN clients c ON(c.tenant_id,c.id)=(p.tenant_id,p.client_id) WHERE p.tenant_id=$1 AND p.client_id=$2 AND p.id=$3 AND p.merged_into IS NULL AND p.archived_at IS NULL AND c.merged_into IS NULL AND c.archived_at IS NULL',
        [t, c, uuid(p)],
      )
    ).rowCount
  )
    invalid('Choose an active property belonging to this client.');
}
function number(n: string) {
  if (!/^[1-9]\d{0,18}$/.test(n) || BigInt(n) > 9223372036854775807n)
    invalid('Job number must be a positive whole number.');
  return n;
}
async function setTeam(db: PoolClient, ctx: JobContext, j: string, ids: string[], propagate: boolean) {
  const t = ctx.actor.tenantId;
  const members = await activeMembers(db, t, ids);
  const previous = (
    await db.query<{ id: string }>(
      'SELECT member_id id FROM job_team_members WHERE tenant_id=$1 AND job_id=$2 ORDER BY member_id',
      [t, j],
    )
  ).rows;
  if (previous.length === members.length && previous.every((m, i) => m.id === members[i])) return;
  const priorSet = new Set(previous.map((m) => m.id)),
    nextSet = new Set(members);
  const changed = [
    ...members.filter((id) => !priorSet.has(id)),
    ...previous.map((m) => m.id).filter((id) => !nextSet.has(id)),
  ];
  await authorizeAssignment(db, ctx, await jobTarget(db, t, j), changed);
  if (propagate) {
    // Change only direct job defaults on uncompleted visits. Preserve explicit dispatch assignments and named crews.
    await db.query(
      `DELETE FROM schedule_assignments a USING visits v,schedule_items s,job_team_members old
      WHERE (a.tenant_id,a.schedule_item_id)=(v.tenant_id,v.schedule_item_id) AND (v.tenant_id,v.schedule_item_id)=(s.tenant_id,s.id) AND s.state='open'
      AND (old.tenant_id,old.job_id,old.member_id)=(v.tenant_id,v.job_id,a.member_id) AND a.source_crew_id IS NULL AND v.tenant_id=$1 AND v.job_id=$2 AND NOT(a.member_id=ANY($3::uuid[]))`,
      [t, j, members],
    );
    const assigned = await db.query<{ item: string; member: string }>(
      `INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) SELECT $1,v.schedule_item_id,n FROM visits v
      JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id) CROSS JOIN unnest($3::uuid[]) n
      WHERE v.tenant_id=$1 AND v.job_id=$2 AND s.state='open' AND NOT EXISTS(SELECT FROM job_team_members m WHERE(m.tenant_id,m.job_id,m.member_id)=(v.tenant_id,v.job_id,n))
      ORDER BY v.schedule_item_id,n ON CONFLICT DO NOTHING RETURNING schedule_item_id AS item,member_id AS member`,
      [t, j, members],
    );
    const updated = await db.query<{ item: string; visit: string; version: number }>(
      `UPDATE schedule_items s SET version=version+1 FROM visits v WHERE (s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
      AND v.tenant_id=$1 AND v.job_id=$2 AND s.state='open' RETURNING s.id AS item,v.id AS visit,s.version::int`,
      [t, j],
    );
    const visits = new Map(updated.rows.map(row => [row.item, row]));
    await notifyDispatch(db, t, assigned.rows.flatMap(({item, member}) => {
      const row = visits.get(item);
      return row ? [{member, visit: row.visit, version: row.version, kind: 'field_dispatch'}] : [];
    }));
  }
  await db.query('DELETE FROM job_team_members WHERE tenant_id=$1 AND job_id=$2', [t, j]);
  await db.query(
    'INSERT INTO job_team_members(tenant_id,job_id,member_id) SELECT $1,$2,id FROM unnest($3::uuid[]) id',
    [t, j, members],
  );
}
async function setLines(db: PoolClient, ctx: JobContext, j: string, lines: LineInput[]) {
  const t = ctx.actor.tenantId,
    target = await jobTarget(db, t, j),
    fields = priceAccess(ctx, target);
  const old = (
    await db.query(
      'SELECT id,catalog_item_id,quantity::text,unit_price_minor::text price,unit_cost_minor::text cost,coalesce(quote_line_discount_bps,0) bps,discount_fixed_minor::text fixed FROM job_lines WHERE tenant_id=$1 AND job_id=$2',
      [t, j],
    )
  ).rows;
  const map = new Map(old.map((l) => [l.id, l])),
    seen = new Set<string>();
  const currency = lines.some(l=>l.catalogItemId && !l.id)
    ? (await db.query('SELECT currency FROM jobs WHERE tenant_id=$1 AND id=$2',[t,j])).rows[0].currency : '';
  const prepared = [];
  for (const l of lines) {
    const previous = l.id ? map.get(uuid(l.id)) : undefined;
    if (l.id && !previous) invalid('Choose an existing line on this job.');
    const id = previous?.id ?? randomUUID();
    if (seen.has(id)) invalid('Repeated job line.');
    seen.add(id);
    if (((l.unitPriceMinor != null || l.discountBps!=null || l.discountFixedMinor!=null) && !fields.price) || (l.unitCostMinor != null && !fields.cost)) forbidden();
    if (l.unitCostMinor != null) permit(ctx, target, 'FIN-020');
    const item = !previous && l.catalogItemId ? await snapshotCatalogItem(db,t,l.catalogItemId,currency) : null;
    const price = l.unitPriceMinor ?? previous?.price ?? item?.unitPriceMinor ?? '0',
      cost = l.unitCostMinor ?? previous?.cost ?? item?.unitCostMinor ?? '0',
      qty = l.quantity ?? previous?.quantity ?? '1';
    signedMinor(price);
    minor(cost);
    const quantity=quantityUnits(qty);
    const rate=Number(discountBps(l.discountBps ?? previous?.bps ?? 0));
    const fixed=minor(l.discountFixedMinor ?? previous?.fixed ?? '0');
    if ((rate && fixed>0n) || (BigInt(price)<=0n && (rate>0||fixed>0n)) || (fixed>0n && fixed>(BigInt(price)*quantity+500000n)/1000000n)) invalid('Choose one discount on a positive-price job line.');
    prepared.push({id,taxCode:item ? (item.taxable ? 'taxable' : 'exempt') : null,catalogItemId:l.catalogItemId===undefined?previous?.catalog_item_id:l.catalogItemId?uuid(l.catalogItemId):null,description:str(l.description,10000),qty,price,cost,rate,fixed:fixed.toString(),existed:!!previous});
  }
  // Stable IDs preserve document provenance and media links when a line is reordered.
  await db.query('DELETE FROM job_lines WHERE tenant_id=$1 AND job_id=$2 AND NOT(id=ANY($3::uuid[]))', [
    t,
    j,
    [...seen],
  ]);
  await db.query(
    'UPDATE job_lines SET position=position+(SELECT coalesce(max(position),0)+$3 FROM job_lines WHERE tenant_id=$1 AND job_id=$2) WHERE tenant_id=$1 AND job_id=$2',
    [t, j, prepared.length + 1],
  );
  for (const [pos, l] of prepared.entries()) {
    if (l.existed)
      await db.query(
        'UPDATE job_lines SET position=$4,description=$5,quantity=$6,unit_price_minor=$7,unit_cost_minor=$8,quote_line_discount_bps=$9,discount_fixed_minor=$10,catalog_item_id=$11 WHERE tenant_id=$1 AND job_id=$2 AND id=$3',
        [t, j, l.id, pos, l.description, l.qty, l.price, l.cost,l.rate,l.fixed,l.catalogItemId],
      );
    else
      await db.query(
        'INSERT INTO job_lines(tenant_id,job_id,id,position,description,quantity,unit_price_minor,unit_cost_minor,quote_line_discount_bps,discount_fixed_minor,catalog_item_id,tax_code) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
        [t, j, l.id, pos, l.description, l.qty, l.price, l.cost,l.rate,l.fixed,l.catalogItemId,l.taxCode],
      );
  }
}
async function validateJobPricing(db:PoolClient,t:string,j:string) {
  const result = (await db.query(`SELECT job.discount_fixed_minor <= coalesce(sum(greatest(p.gross-l.discount_fixed_minor-
    CASE WHEN p.gross>0 AND l.discount_fixed_minor=0 THEN round(p.gross::numeric*coalesce(l.quote_line_discount_bps,0)/10000) ELSE 0 END,0)),0)
    AND coalesce(sum(p.gross-p.discount),0)>=0 AS valid FROM jobs job LEFT JOIN fsm.job_pricing_lines($1,$2) p ON true
    LEFT JOIN job_lines l ON(l.tenant_id,l.id)=(job.tenant_id,p.id) WHERE job.tenant_id=$1 AND job.id=$2 GROUP BY job.discount_fixed_minor`,[t,j])).rows[0];
  if(!result?.valid) invalid('Job credits or discounts exceed the billable work.');
}
async function jobDiscount(db:PoolClient,ctx:JobContext,j:string,input:Changes) {
  if(input.globalDiscountBps===undefined && input.globalDiscountFixedMinor===undefined) return;
  if(!priceAccess(ctx,await jobTarget(db,ctx.actor.tenantId,j)).price) forbidden();
  const rate=Number(discountBps(input.globalDiscountBps??0)), fixed=minor(input.globalDiscountFixedMinor??'0');
  if(rate&&fixed>0n) invalid('Choose one job discount.');
  await db.query('UPDATE jobs SET quote_discount_bps=$3,discount_fixed_minor=$4 WHERE tenant_id=$1 AND id=$2',[ctx.actor.tenantId,j,rate,fixed.toString()]);
}
function dates(s?: string | null, e?: string | null) {
  if (s) date(s);
  if (e) date(e);
  if (s && e && e < s) invalid('The end date precedes the start.');
}
export function windowMinutes(n?: number | null) {
  if (n != null && (!Number.isInteger(n) || n < 15 || n > 240))
    invalid('Arrival windows range from 15 minutes to four hours.');
  return n ?? null;
}
export async function insertJob(db: PoolClient, ctx: JobContext, input: CreateInput) {
  const t = ctx.actor.tenantId,
    client = uuid(input.clientId),
    job = randomUUID();
  await assertProperty(db, t, client, input.propertyId);
  dates(input.startsOn, input.endsOn);
  if (!['one_off', 'recurring', 'as_needed'].includes(input.kind)) invalid('Unknown job kind.');
  if (input.kind !== 'recurring' && input.pattern) invalid('Only recurring jobs have visit patterns.');
  if (input.kind !== 'one_off' && input.visits?.length)
    invalid('Use a repeat pattern or dispatch a service round for these contracts.');
  if ((input.visits?.length ?? 0) > 20) invalid('One-off jobs allow twenty visits.');
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [t + '/job-number']);
  const n =
    input.jobNumber != null
      ? number(input.jobNumber)
      : (await db.query('SELECT (coalesce(max(job_number),0)+1)::text n FROM jobs WHERE tenant_id=$1', [t]))
          .rows[0].n;
  await db.query(
    `INSERT INTO jobs(tenant_id,id,client_id,property_id,created_by,job_number,title,kind,job_type,instructions,starts_on,ends_on,status,currency,arrival_window_minutes)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'active',currency,$13 FROM tenants WHERE id=$1`,
    [
      t,
      job,
      client,
      input.propertyId,
      ctx.actor.memberId,
      n,
      str(input.title),
      input.kind,
      input.jobType ? str(input.jobType, 120) : 'service',
      input.instructions ? str(input.instructions, 20000) : '',
      input.startsOn ?? null,
      input.endsOn ?? null,
      windowMinutes(input.arrivalWindowMinutes),
    ],
  );
  await jobDiscount(db,ctx,job,input);
  if (input.lines) await setLines(db, ctx, job, input.lines);
  if(input.lines||input.globalDiscountBps!==undefined||input.globalDiscountFixedMinor!==undefined) await validateJobPricing(db,t,job);
  if (input.memberIds) await setTeam(db, ctx, job, input.memberIds, false);
  if (input.pattern) {
    permit(ctx, await jobTarget(db, t, job), 'OPS056');
    await configurePattern(db, t, job, input.pattern, ctx.actor.memberId);
  }
  if (input.billing) await configureBilling(db, ctx, job, input.billing);
  if (input.visits?.length) {
    const target = await jobTarget(db, t, job);
    permit(ctx, target, 'OPS055');
    for (const v of input.visits) {
      if (v.memberIds?.length) await authorizeAssignment(db, ctx, target, v.memberIds);
      await insertVisit(db, t, job, v);
    }
  }
  await jobEvent(db, t, 'job.created', 'job', job, 1, input.requestId, {
    jobId: job,
    clientId: client,
    revision: 1,
  });
  return { id: job };
}
export async function createJob(db: PoolClient, ctx: JobContext, input: CreateInput) {
  const target=await newJobTarget(db,ctx,uuid(input.clientId));
  if(input.arrivalWindowMinutes!=null)permit(ctx,target,'OPS045');
  return crmMutation(db, ctx.actor, 'job.created', input, 'job', null, () => insertJob(db, ctx, input));
}
export async function reviseJob(db: PoolClient, ctx: JobContext, input: JobKey & Changes) {
  const t = ctx.actor.tenantId,
    j = uuid(input.jobId);
  const target=await jobTarget(db,t,j);
  permit(ctx,target,'OPS060');
  return crmMutation(db, ctx.actor, 'job.updated', input, 'job', j, async () => {
    const old = await checkVersion(db, t, input);
    if(input.arrivalWindowMinutes!==undefined && input.arrivalWindowMinutes!==old.arrival_window_minutes)permit(ctx,target,'OPS045');
    const start = input.startsOn === undefined ? old.starts_on : input.startsOn,
      end = input.endsOn === undefined ? old.ends_on : input.endsOn;
    dates(start, end);
    if (old.kind === 'recurring' && (input.startsOn !== undefined || input.endsOn !== undefined))
      invalid('Use the visit pattern or contract extension to change recurring dates.');
    if (input.propertyId) await assertProperty(db, t, old.client_id, input.propertyId);
    await db.query(
      `UPDATE jobs SET title=coalesce($3,title),instructions=coalesce($4,instructions),job_type=coalesce($5,job_type),job_number=coalesce($6,job_number),
      property_id=coalesce($7,property_id),starts_on=$8,ends_on=$9,arrival_window_minutes=CASE WHEN $10 THEN $11 ELSE arrival_window_minutes END,version=version+1 WHERE tenant_id=$1 AND id=$2`,
      [
        t,
        j,
        input.title == null ? null : str(input.title),
        input.instructions === undefined ? null : input.instructions ? str(input.instructions, 20000) : '',
        input.jobType ? str(input.jobType, 120) : null,
        input.jobNumber != null ? number(input.jobNumber) : null,
        input.propertyId ?? null,
        start,
        end,
        input.arrivalWindowMinutes !== undefined,
        windowMinutes(input.arrivalWindowMinutes),
      ],
    );
    if (input.propertyId || input.title)
      await db.query(
        `UPDATE schedule_items s SET title=coalesce($3,s.title),property_id=coalesce($4,s.property_id),version=version+1 FROM visits v
      WHERE(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id) AND v.tenant_id=$1 AND v.job_id=$2 AND s.state='open'`,
        [t, j, input.title ?? null, input.propertyId ?? null],
      );
    if (input.memberIds) await setTeam(db, ctx, j, input.memberIds, true);
    await jobDiscount(db,ctx,j,input);
    if (input.lines) await setLines(db, ctx, j, input.lines);
    if(input.lines||input.globalDiscountBps!==undefined||input.globalDiscountFixedMinor!==undefined) await validateJobPricing(db,t,j);
    return { id: j };
  });
}
export async function setJobStatus(
  db: PoolClient,
  ctx: JobContext,
  input: JobKey & { status: string; cancelOpenVisits?: boolean },
) {
  const t = ctx.actor.tenantId,
    j = uuid(input.jobId);
  permit(ctx, await jobTarget(db, t, j), 'OPS060');
  return crmMutation(db, ctx.actor, 'job.status.changed', input, 'job', j, async () => {
    const old = await checkVersion(db, t, input, false);
    const moves: Record<string, string[]> = {
      active: ['action_required', 'requires_invoicing', 'closed'],
      action_required: ['active', 'requires_invoicing', 'closed'],
      requires_invoicing: ['active', 'action_required', 'closed'],
      closed: ['active', 'archived'],
      archived: ['active'],
    };
    if (!moves[old.status]?.includes(input.status)) conflict('This job status transition is unavailable.');
    if (input.status === 'closed') {
      const remaining = await db.query(
        `SELECT s.id FROM schedule_items s JOIN visits v ON(v.tenant_id,v.schedule_item_id)=(s.tenant_id,s.id) WHERE v.tenant_id=$1 AND v.job_id=$2 AND s.state='open'`,
        [t, j],
      );
      if (remaining.rowCount && !input.cancelOpenVisits)
        conflict('Complete open visits or confirm cancelling them before closing.');
      await db.query(
        "UPDATE schedule_items SET state='cancelled',cancelled_by_job=true,version=version+1 WHERE tenant_id=$1 AND state='open' AND id=ANY($2::uuid[])",
        [t, remaining.rows.map((r) => r.id)],
      );
      await db.query(
        'UPDATE billing_schedules SET stopped_at=now(),stopped_by_job=true WHERE tenant_id=$1 AND job_id=$2 AND stopped_at IS NULL',
        [t, j],
      );
    }
    await db.query(`UPDATE jobs SET status=$3, version=version+1,
      closed_at=CASE WHEN $3='closed' THEN now() WHEN $3='archived' THEN closed_at END
      WHERE tenant_id=$1 AND id=$2`, [
      t,
      j,
      input.status,
    ]);
    if (input.status === 'active' && old.kind === 'recurring' && ['closed','archived'].includes(old.status))
      await resumeRecurringSchedule(db, t, j);
    if (input.status === 'closed')
      await jobEvent(db, t, 'job.closed', 'job', j, old.version + 1, input.requestId, {
        jobId: j,
        clientId: old.client_id,
        revision: old.version + 1,
        occurredAt: ctx.policy.asOf,
      });
    return { id: j };
  });
}
