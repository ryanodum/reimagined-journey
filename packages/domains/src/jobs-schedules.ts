import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { crmMutation } from './crm.ts';
import { notifyDispatch } from './dispatch-commands.ts';
import { minor } from './quote-pricing.ts';
import {
  bump,
  checkVersion,
  conflict,
  date,
  invalid,
  jobTarget,
  permit,
  priceAccess,
  str,
  uuid,
  type JobContext,
  type JobKey,
} from './jobs-access.ts';

type Frequency = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
export interface Cadence {
  frequency: Frequency;
  interval?: number;
  weekdays?: number[];
}
export interface VisitTime {
  day?: string | null;
  localTime?: string | null;
  tzid?: string;
  durationMinutes: number;
  memberIds?: string[];
}
export interface PatternInput extends Cadence {
  startsOn: string;
  endsOn?: string | null;
  through: string;
  localTime?: string | null;
  durationMinutes: number;
  tzid?: string;
}
export interface BillInput {
  mode: 'periodic' | 'manual' | 'per_visit' | 'on_completion';
  anchorDate: string;
  tzid?: string;
  fixedAmountMinor?: string | null;
  frequency?: Frequency;
  interval?: number;
  autocollect?: boolean;
}
const weekdays = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
export function recurrence(c: Cadence) {
  if (
    !['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(c.frequency) ||
    !Number.isSafeInteger(c.interval ?? 1) ||
    (c.interval ?? 1) < 1 ||
    (c.interval ?? 1) > 999
  )
    invalid('Invalid repeat interval.');
  const days = [...new Set(c.weekdays ?? [])].sort((a, b) => a - b);
  if (days.some((d) => !Number.isInteger(d) || d < 1 || d > 7) || (days.length && c.frequency !== 'WEEKLY'))
    invalid('Choose repeat weekdays on a weekly schedule.');
  return (
    'FREQ=' +
    c.frequency +
    ';INTERVAL=' +
    (c.interval ?? 1) +
    (days.length ? ';BYDAY=' + days.map((d) => weekdays[d - 1]).join(',') : '')
  );
}
export async function zone(db: PoolClient, t: string, requested?: string) {
  const tz =
    requested ??
    (await db.query<{ timezone: string }>('SELECT timezone FROM tenants WHERE id=$1', [t])).rows[0].timezone;
  if (!(await db.query('SELECT FROM pg_timezone_names WHERE name=$1', [tz])).rowCount)
    invalid('Unknown timezone.');
  return tz;
}
function duration(n: number) {
  if (!Number.isSafeInteger(n) || n < 1 || n > 1440)
    invalid('Enter a visit duration from one minute to 24 hours.');
  return n;
}
function localTime(value?: string | null) {
  if (value != null && !/^([01]\d|2[0-3]):[0-5]\d$/.test(value))
    invalid('Enter a local time in HH:MM format.');
  return value ?? null;
}
export async function activeMembers(db: PoolClient, t: string, ids: string[]) {
  const values = [...new Set(ids.map(uuid))].sort();
  const count = await db.query(
    "SELECT FROM members WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND state='active' ORDER BY id FOR SHARE",
    [t, values],
  );
  if (count.rowCount !== values.length) invalid('Choose active team members from this account.');
  return values;
}
export async function insertVisit(
  db: PoolClient,
  t: string,
  jobId: string,
  spec: VisitTime,
  roundId?: string,
) {
  const day = spec.day ? date(spec.day) : null,
    clock = localTime(spec.localTime),
    minutes = duration(spec.durationMinutes),
    tz = await zone(db, t, spec.tzid);
  if (clock && !day) invalid('A timed visit needs a service date.');
  const item = randomUUID(),
    visit = randomUUID();
  const source = (
    await db.query<{ kind: string; title: string; property_id: string; created_by: string | null }>(
      'SELECT kind,title,property_id,created_by FROM jobs WHERE tenant_id=$1 AND id=$2',
      [t, jobId],
    )
  ).rows[0];
  const slot =
    source.kind === 'one_off'
      ? (
          await db.query<{ n: number }>(
            `SELECT n FROM generate_series(1,20) n WHERE NOT EXISTS(SELECT FROM visits WHERE tenant_id=$1 AND job_id=$2 AND one_off_slot=n) ORDER BY n LIMIT 1`,
            [t, jobId],
          )
        ).rows[0]?.n
      : null;
  if (source.kind === 'one_off' && !slot) conflict('A one-off job can have up to twenty visits.');
  await db.query(
    `INSERT INTO schedule_items(tenant_id,id,kind,title,property_id,local_day,starts_at,ends_at,duration_minutes,tzid,state,created_by)
    SELECT $1,$2,'visit',$3,$4,$5,at,at+make_interval(mins=>$7),$7,$8,'open',$9 FROM(SELECT (($5::date+$6::time) AT TIME ZONE $8) at) v`,
    [t, item, source.title, source.property_id, day, clock, minutes, tz, source.created_by],
  );
  await db.query(
    'INSERT INTO visits(tenant_id,id,job_id,schedule_item_id,one_off_slot,service_round_id) VALUES($1,$2,$3,$4,$5,$6)',
    [t, visit, jobId, item, slot, roundId ?? null],
  );
  const members =
    spec.memberIds === undefined
      ? (
          await db.query<{ member_id: string }>(
            'SELECT member_id FROM job_team_members WHERE tenant_id=$1 AND job_id=$2 ORDER BY member_id',
            [t, jobId],
          )
        ).rows.map((r) => r.member_id)
      : await activeMembers(db, t, spec.memberIds);
  const assigned = await db.query<{ member: string }>(
    `INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id)
    SELECT $1,$2,m.id FROM members m WHERE m.tenant_id=$1 AND m.state='active' AND m.id=ANY($3::uuid[]) ORDER BY m.id
    RETURNING member_id AS member`,
    [t, item, members],
  );
  await notifyDispatch(db, t, assigned.rows.map(({member}) => ({member, visit, version: 1, kind: 'field_dispatch'})));
  return visit;
}
interface Pattern {
  id: string;
  starts_on: string;
  ends_on: string | null;
  tzid: string;
  local_time: string | null;
  duration_minutes: number;
  materialized_until: string | null;
  rrule: string;
}
function boundedHorizon(start: string, through: string) {
  if (Date.parse(date(through)) - Date.parse(start) > 1825 * 86_400_000)
    invalid('Schedule through and contract end must be within five years of the pattern start.');
}
async function materialize(db: PoolClient, pattern: Pattern, through: string) {
  boundedHorizon(pattern.starts_on, through);
  if (through < pattern.starts_on) invalid('The materialization date must follow the start date.');
  // The materializer isolates assignment conflicts for each generated occurrence.
  await db.query('SELECT fsm.apply_job_pattern($1,$2::date)', [pattern.id, through]);
}
const patternFields =
  'id,starts_on::text,ends_on::text,tzid,local_time::text,duration_minutes,materialized_until::text,rrule';
export async function configurePattern(
  db: PoolClient,
  t: string,
  jobId: string,
  p: PatternInput,
  memberId: string,
) {
  const start = date(p.startsOn),
    end = p.endsOn ? date(p.endsOn) : null,
    rule = recurrence(p),
    tz = await zone(db, t, p.tzid),
    minutes = duration(p.durationMinutes),
    time = localTime(p.localTime);
  if (end) boundedHorizon(start, end);
  boundedHorizon(start, p.through);
  if (end && end < start) invalid('Contract end date precedes its start.');
  // Keep completed occurrences and dispatch overrides. Supersede only unmodified future occurrences.
  await db.query(
    `UPDATE schedule_items s SET state='cancelled',version=s.version+1 FROM visits v JOIN visit_patterns p ON(p.tenant_id,p.id)=(v.tenant_id,v.pattern_id)
    WHERE (s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id) AND p.tenant_id=$1 AND p.job_id=$2 AND p.retired_at IS NULL AND s.state='open' AND s.version=1 AND v.occurrence_key::date>=$3`,
    [t, jobId, start],
  );
  await db.query(
    'UPDATE visit_patterns SET retired_at=now() WHERE tenant_id=$1 AND job_id=$2 AND retired_at IS NULL',
    [t, jobId],
  );
  const pRow = (
    await db.query<Pattern>(
      `INSERT INTO visit_patterns(tenant_id,job_id,tzid,starts_on,ends_on,rrule,local_time,duration_minutes,authorized_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${patternFields}`,
      [t, jobId, tz, start, end, rule, time, minutes, memberId],
    )
  ).rows[0];
  await db.query(
    'UPDATE jobs SET starts_on=least(coalesce(starts_on,$3),$3),ends_on=$4 WHERE tenant_id=$1 AND id=$2',
    [t, jobId, start, end],
  );
  await materialize(db, pRow, p.through);
}
export async function extendRecurringJob(
  db: PoolClient,
  ctx: JobContext,
  input: JobKey & { through: string; endsOn?: string },
) {
  const t = ctx.actor.tenantId,
    target = await jobTarget(db, t, uuid(input.jobId));
  permit(ctx, target, 'OPS056');
  return crmMutation(db, ctx.actor, 'job.recurrence.extended', input, 'job', input.jobId, async () => {
    const j = await checkVersion(db, t, input);
    if (j.kind !== 'recurring') invalid('Only recurring jobs have a repeat pattern.');
    const p = (
      await db.query<Pattern>(
        `SELECT ${patternFields} FROM visit_patterns WHERE tenant_id=$1 AND job_id=$2 AND retired_at IS NULL ORDER BY starts_on DESC,id LIMIT 1`,
        [t, input.jobId],
      )
    ).rows[0];
    if (!p) invalid('Configure the visit schedule first.');
    if (input.endsOn) {
      const end = date(input.endsOn);
      boundedHorizon(p.starts_on, end);
      if (end < p.starts_on || (p.ends_on && end < p.ends_on))
        invalid('An extension cannot shorten the contract.');
      await db.query(
        'UPDATE visit_patterns SET ends_on=$3,revision=revision+1 WHERE tenant_id=$1 AND id=$2',
        [t, p.id, end],
      );
      p.ends_on = end;
      await db.query('UPDATE jobs SET ends_on=$3 WHERE tenant_id=$1 AND id=$2', [t, input.jobId, end]);
    }
    if (p.ends_on && input.through > p.ends_on)
      invalid('Extend the contract end date to include these visits.');
    await materialize(db, p, input.through);
    await bump(db, t, input.jobId);
    return { id: input.jobId };
  });
}
export async function configureVisitPattern(
  db: PoolClient,
  ctx: JobContext,
  input: JobKey & { pattern: PatternInput },
) {
  const t = ctx.actor.tenantId, target=await jobTarget(db,t,uuid(input.jobId));
  permit(ctx,target,'OPS056');
  permit(ctx,target,'OPS044');
  return crmMutation(db, ctx.actor, 'job.recurrence.configured', input, 'job', input.jobId, async () => {
    const j = await checkVersion(db, t, input);
    if (j.kind !== 'recurring') invalid('Only recurring jobs have a visit pattern.');
    await configurePattern(db, t, input.jobId, input.pattern, ctx.actor.memberId);
    await bump(db, t, input.jobId);
    return { id: input.jobId };
  });
}
export async function resumeRecurringSchedule(db: PoolClient, tenant: string, job: string) {
  const { today } = (await db.query<{today:string}>(
    'SELECT (now() AT TIME ZONE timezone)::date::text today FROM tenants WHERE id=$1', [tenant]
  )).rows[0];
  await db.query(
    `UPDATE schedule_items s SET state='open',cancelled_by_job=false,version=version+1 FROM visits v
     WHERE (s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id) AND v.tenant_id=$1 AND v.job_id=$2
       AND s.cancelled_by_job AND s.state='cancelled' AND s.local_day >= $3::date`, [tenant,job,today]
  );
  const patterns = await db.query(
    `UPDATE visit_patterns SET materialized_until=greatest(materialized_until,$3::date-1)
     WHERE tenant_id=$1 AND job_id=$2 AND retired_at IS NULL AND (ends_on IS NULL OR ends_on >= $3::date)
     RETURNING id,least($3::date+60,ends_on)::text horizon`, [tenant,job,today]
  );
  for (const pattern of patterns.rows)
    await db.query('SELECT fsm.apply_job_pattern($1,$2::date)', [pattern.id,pattern.horizon]);
  await db.query(
    `UPDATE billing_schedules SET stopped_at=NULL,stopped_by_job=false,billing_error=NULL,retry_at=now(),
       next_bill_at=fsm.resume_billing_at(anchor_date,next_bill_at,rrule,tzid,now())
     WHERE tenant_id=$1 AND job_id=$2 AND stopped_by_job AND stopped_at IS NOT NULL`, [tenant,job]
  );
}

export async function configureBilling(db: PoolClient, ctx: JobContext, jobId: string, input: BillInput) {
  const t = ctx.actor.tenantId,
    target = await jobTarget(db, t, jobId);
  permit(ctx, target, 'OPS057');
  if (!priceAccess(ctx, target).price) invalid('Pricing access is required for billing schedules.');
  const tz = await zone(db, t, input.tzid),
    anchor = date(input.anchorDate);
  if (!['on_completion', 'per_visit', 'periodic', 'manual'].includes(input.mode))
    invalid('Invalid billing mode.');
  if ((input.mode === 'periodic') !== !!input.frequency) invalid('Only periodic billing uses a frequency.');
  if (input.mode === 'periodic' && input.fixedAmountMinor == null)
    invalid('Periodic billing requires a fixed amount.');
  if (input.fixedAmountMinor != null) minor(input.fixedAmountMinor);
  if (input.autocollect) {
    const mandate = (
      await db.query(
        `SELECT j.kind FROM jobs j JOIN autopay_instructions a ON(a.tenant_id,a.job_id,a.client_id)=(j.tenant_id,j.id,j.client_id)
      JOIN payment_methods m ON(m.tenant_id,m.id,m.client_id)=(a.tenant_id,a.payment_method_id,a.client_id)
      JOIN payment_gateways g ON(g.tenant_id,g.id)=(m.tenant_id,m.gateway_id)
      WHERE j.tenant_id=$1 AND j.id=$2 AND a.state='active' AND a.consent_ref IS NOT NULL AND m.disabled_at IS NULL AND g.enabled`,
        [t, jobId],
      )
    ).rows[0];
    permit(
      {
        ...ctx,
        policy: {
          ...ctx.policy,
          evidence: {
            ...ctx.policy.evidence,
            recurringJob: mandate?.kind === 'recurring',
            processor: { active: !!mandate, capabilities: [] },
            payment: { mandateActive: !!mandate, transitionAllowed: true, postedImmutable: true },
          },
        },
      },
      target,
      'FIN-054',
    );
    if (!['per_visit', 'periodic'].includes(input.mode))
      invalid('Auto-charge requires per-visit or periodic billing.');
  }
  const rule = input.frequency ? recurrence({ frequency: input.frequency, interval: input.interval }) : null;
  const previous = (
    await db.query<{ next_bill_at: Date | null; rrule: string | null; anchor: string; tzid: string }>(
      'SELECT next_bill_at,rrule,anchor_date::text anchor,tzid FROM billing_schedules WHERE tenant_id=$1 AND job_id=$2 AND stopped_at IS NULL FOR UPDATE',
      [t, jobId],
    )
  ).rows[0];
  const preserve = previous && previous.rrule === rule && previous.anchor === anchor && previous.tzid === tz;
  await db.query(
    'UPDATE billing_schedules SET stopped_at=now() WHERE tenant_id=$1 AND job_id=$2 AND stopped_at IS NULL',
    [t, jobId],
  );
  await db.query(
    `INSERT INTO billing_schedules(tenant_id,job_id,mode,fixed_amount_minor,rrule,tzid,anchor_date,next_bill_at,autocollect,authorized_by)
    VALUES($1,$2,$3,$4,$5,$6,$7,CASE WHEN $5::text IS NULL THEN NULL WHEN $9 THEN $10::timestamptz ELSE $7::date::timestamp AT TIME ZONE $6 END,$8,$11)`,
    [
      t,
      jobId,
      input.mode,
      input.fixedAmountMinor ?? null,
      rule,
      tz,
      anchor,
      input.autocollect ?? false,
      !!preserve,
      previous?.next_bill_at ?? null,
      ctx.actor.memberId,
    ],
  );
}
export async function configureBillingSchedule(
  db: PoolClient,
  ctx: JobContext,
  input: JobKey & { billing: BillInput },
) {
  const t = ctx.actor.tenantId;
  permit(ctx, await jobTarget(db, t, uuid(input.jobId)), 'OPS057');
  return crmMutation(db, ctx.actor, 'job.billing.configured', input, 'job', input.jobId, async () => {
    await checkVersion(db, t, input);
    await configureBilling(db, ctx, input.jobId, input.billing);
    await bump(db, t, input.jobId);
    return { id: input.jobId };
  });
}
