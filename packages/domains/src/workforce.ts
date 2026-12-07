import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { fieldParent } from './field-records-access.ts';
import { authorize } from '../../policy/src/index.ts';
import {
  access,
  bad,
  command,
  config,
  conflict,
  day,
  deny,
  id,
  instant,
  localDay,
  lost,
  memberTarget,
  note,
  tenantTarget,
  workJob,
  type WorkContext,
} from './workforce-access.ts';
export type TimerSource = 'manual' | 'timer' | 'offline_timer' | 'geofence' | 'crew';
interface TimerInput {
  commandId: string;
  timerId: string;
  visitId?: string;
  assessmentId?: string;
  memberId: string;
  instant?: string;
  monotonicMs?: number;
  bootId?: string;
  action: 'start' | 'stop';
  category?: string;
  note?: string;
  breakMinutes?: number;
}
export interface OfflineTimerInput extends TimerInput {
  visitId: string;
  instant: string;
}
export interface ManualInput {
  commandId: string;
  memberId: string;
  entryId?: string;
  expectedVersion?: number;
  jobId?: string;
  visitId?: string;
  category?: string;
  startedAt: string;
  endedAt: string;
  note?: string;
}
interface Entry {
  id: string;
  member_id: string;
  job_id: string | null;
  schedule_item_id: string | null;
  category_id: string;
  label_snapshot: string;
  is_payable: boolean;
  source: TimerSource;
  started_at: Date;
  start_monotonic_ms: string | null;
  start_boot_id: string | null;
  ended_at: Date | null;
  frozen_hourly_minor: string | null;
  currency: string;
  approved_at: Date | null;
  paid_at: Date | null;
  version: string;
  note: string;
}
const range = 'SELECT * FROM time_entries WHERE tenant_id=$1 AND id=$2';
async function categories(db: PoolClient, t: string) {
  await db.query(
    `INSERT INTO time_categories(tenant_id,code,label,is_payable)
  SELECT $1,code,label,payable FROM (VALUES('visit','Visit',true),('general','General',true),('driving','Driving',true),('office','Office',true),('supplies','Supplies',true),('break','Unpaid break',false)) cat(code,label,payable)
  ON CONFLICT(tenant_id,code) DO NOTHING`,
    [t]
  );
}
export function authorizeActivityCategory(
  member: Awaited<ReturnType<typeof memberTarget>>,
  code: string,
  enabled: boolean
) {
  return access(member.ctx, code === 'break' ? 'OPS093' : 'OPS092', member.target, 'write', undefined, {
    transition: { expected: 'enabled', current: enabled ? 'enabled' : 'disabled', permitted: enabled }
  });
}
async function category(db: PoolClient, c: WorkContext, code: string, m: string) {
  const t = c.actor.tenantId;
  await categories(db, t);
  const r = (
    await db.query(
      'SELECT id,code,label,is_payable FROM time_categories WHERE tenant_id=$1 AND code=$2 AND enabled',
      [t, code]
    )
  ).rows[0];
  if (!r) return lost('Time category unavailable.');
  if (!['visit', 'general'].includes(code)) {
    const b = await memberTarget(db, c, m);
    authorizeActivityCategory(b, code, true);
  }
  return r;
}
const assignedAssessment = `FROM assessments a JOIN schedule_items s
 ON (s.tenant_id,s.id)=(a.tenant_id,a.schedule_item_id)
 WHERE a.tenant_id=$1 AND s.state='open' AND a.status NOT IN ('cancelled','declined','complete')
 AND (EXISTS(SELECT FROM schedule_assignments sa WHERE sa.tenant_id=a.tenant_id
 AND sa.schedule_item_id=s.id AND sa.member_id=$2 AND sa.source_crew_id IS NULL)
 OR EXISTS(SELECT FROM schedule_crews sc JOIN fsm.current_crew_memberships cm USING(tenant_id,crew_id)
 WHERE sc.tenant_id=a.tenant_id AND sc.schedule_item_id=s.id AND cm.member_id=$2))`;

function assessmentContext(c: WorkContext) {
  const roleKey = c.policy.principal.role;
  if (!roleKey) return deny();
  return { actor: { ...c.actor, roleKey }, policy: c.policy };
}

export async function phoneClockOptions(db: PoolClient, c: WorkContext, date: string) {
  const {tenantId, memberId} = c.actor;
  const own = await memberTarget(db, c, memberId);
  access(own.ctx, 'OPS082', own.target, 'read', 'workforceTime');
  const choices = await db.query<{code:string; label:string; enabled:boolean}>(`
    WITH defaults(code,label) AS (VALUES ('driving','Driving'),('office','Office'),('supplies','Supplies'))
    SELECT d.code,coalesce(c.label,d.label) label,coalesce(c.enabled,true) enabled FROM defaults d
    LEFT JOIN time_categories c ON c.tenant_id=$1 AND c.code=d.code UNION ALL
    SELECT code,label,enabled FROM time_categories WHERE tenant_id=$1 AND custom_slot IS NOT NULL ORDER BY label`, [tenantId]);
  const activities = choices.rows.filter((choice) => {
    if (!choice.enabled) return false;
    try { authorizeActivityCategory(own, choice.code, true); return true; }
    catch (e) { if (e instanceof Error && 'code' in e && e.code === 'FORBIDDEN') return false; throw e; }
  });
  const candidates = await db.query<{id:string;title:string}>(
    'SELECT a.id,s.title '+assignedAssessment+' AND s.local_day=$3 ORDER BY s.starts_at NULLS LAST,s.id',
    [tenantId,memberId,day(date)]);
  const assessments=[];
  for (const item of candidates.rows) {
    try { await fieldParent(db, assessmentContext(c), {kind:'assessment',id:item.id}); assessments.push(item); }
    catch (e) { if (e instanceof Error && 'code' in e && e.code === 'FORBIDDEN') continue; throw e; }
  }
  return {activities,assessments};
}

async function visitScope(
  db: PoolClient,
  c: WorkContext,
  input: { memberId: string; visitId?: string; jobId?: string; assessmentId?: string }
) {
  if (input.assessmentId) {
    if (input.visitId || input.jobId) return bad('Select either an assessment or a visit.');
    const assessmentId=id(input.assessmentId);
    const row=(await db.query<{slot:string;state:string}>(
      'SELECT s.id slot,s.state '+assignedAssessment+' AND a.id=$3 FOR SHARE OF a,s',
      [c.actor.tenantId,id(input.memberId),assessmentId])).rows[0];
    if (!row) return deny();
    await fieldParent(db,assessmentContext(c),{kind:'assessment',id:assessmentId});
    return {jobId:null,slot:row.slot,state:row.state};
  }
  if (!input.visitId) {
    if (input.jobId) await workJob(db, c, input.jobId);
    return { jobId: input.jobId ?? null, slot: null, state: null };
  }
  const v = (
    await db.query(
      `SELECT v.job_id,v.schedule_item_id,s.state, EXISTS(SELECT FROM schedule_assignments a WHERE a.tenant_id=v.tenant_id AND a.schedule_item_id=v.schedule_item_id AND a.member_id=$3 AND a.source_crew_id IS NULL)
 OR EXISTS(SELECT FROM schedule_crews sc JOIN fsm.current_crew_memberships cm USING(tenant_id,crew_id) WHERE sc.tenant_id=v.tenant_id AND sc.schedule_item_id=v.schedule_item_id AND cm.member_id=$3) AS assigned
 FROM visits v JOIN schedule_items s ON (s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
 WHERE v.tenant_id=$1 AND v.id=$2 FOR SHARE OF s`,
      [c.actor.tenantId, id(input.visitId), id(input.memberId)]
    )
  ).rows[0];
  if (!v || !v.assigned) return deny();
  if (input.jobId && input.jobId !== v.job_id) return bad('Visit belongs to another job.');
  await workJob(db, c, v.job_id);
  return { jobId: v.job_id as string, slot: v.schedule_item_id as string, state: v.state as string };
}
async function checkRange(
  db: PoolClient,
  t: string,
  m: string,
  start: string,
  end: string | null,
  except?: string
) {
  if (end && Date.parse(end) <= Date.parse(start)) return bad('End time must follow start time.');
  const lock = await db.query(
    'SELECT fsm.payroll_time_locked($1,$2,$3) AS locked',
    [t, start, end]
  );
  if (lock.rows[0].locked) return conflict('Time falls in a locked pay period.');
  const overlap = await db.query(
    `SELECT id FROM time_entries WHERE tenant_id=$1 AND member_id=$2 AND ($5::uuid IS NULL OR id<>$5)
 AND tstzrange(started_at,ended_at,'[)') && tstzrange($3::timestamptz,$4::timestamptz,'[)') LIMIT 1`,
    [t, m, start, end, except ?? null]
  );
  if (overlap.rowCount) return conflict('This worker already has a timer or time entry in that interval.');
}
export async function slices(db: PoolClient, start: string, end: string, tz: string) {
  return (
    await db.query<{ start: Date; end: Date; local: string }>(
      `SELECT greatest($1::timestamptz,d AT TIME ZONE $3) AS start,least($2::timestamptz,(d+interval '1 day') AT TIME ZONE $3) AS end,to_char(d,'YYYY-MM-DD') AS local
 FROM generate_series(($1::timestamptz AT TIME ZONE $3)::date::timestamp,(($2::timestamptz-interval '1 microsecond') AT TIME ZONE $3)::date::timestamp,interval '1 day') d ORDER BY d`,
      [start, end, tz]
    )
  ).rows;
}
async function rate(db: PoolClient, t: string, m: string, when: string, currency: string) {
  const r = (
    await db.query<{ hourly_minor: string }>(
      'SELECT hourly_minor FROM labor_rates WHERE tenant_id=$1 AND member_id=$2 AND effective_at<=$3 AND currency=$4 ORDER BY effective_at DESC LIMIT 1',
      [t, m, when, currency]
    )
  ).rows[0];
  return r?.hourly_minor ?? '0';
}
const result = (e: Entry, ended = e.ended_at) => ({
  id: e.id,
  startedAt: e.started_at.toISOString(),
  endedAt: ended?.toISOString() ?? null,
  version: Number(e.version),
});
async function stop(db: PoolClient, c: WorkContext, e: Entry, end: string) {
  const t = c.actor.tenantId,
    start = e.started_at.toISOString();
  await checkRange(db, t, e.member_id, start, end, e.id);
  const parts = await slices(db, start, end, (await config(db, t)).timezone),
    cost = await rate(db, t, e.member_id, end, e.currency);
  const first = (
    await db.query<Entry>(
      `UPDATE time_entries SET ended_at=$3,frozen_hourly_minor=$4,source=$5,version=version+1 WHERE tenant_id=$1 AND id=$2 RETURNING *`,
      [t, e.id, parts[0].end, cost, e.source]
    )
  ).rows[0];
  for (const piece of parts.slice(1))
    await db.query(
      `INSERT INTO time_entries(tenant_id,member_id,job_id,schedule_item_id,category_id,label_snapshot,is_payable,source,started_at,ended_at,frozen_hourly_minor,currency,note,origin_timer_id)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        t,
        e.member_id,
        e.job_id,
        e.schedule_item_id,
        e.category_id,
        e.label_snapshot,
        e.is_payable,
        e.source,
        piece.start,
        piece.end,
        cost,
        e.currency,
        e.note,
        e.id,
      ]
    );
  await db.query(
    "UPDATE workforce_notifications SET acknowledged_at=now() WHERE tenant_id=$1 AND source_id=$2 AND kind='break_end' AND acknowledged_at IS NULL",
    [t, e.id]
  );
  return result(first, new Date(end));
}
async function timer(db: PoolClient, c: WorkContext, i: TimerInput, source: TimerSource) {
  const t = c.actor.tenantId,
    m = id(i.memberId),
    key = id(i.timerId);
  let at = i.instant ? instant(i.instant) : new Date().toISOString();
  if (i.assessmentId && i.visitId) return bad('Select either an assessment or a visit.');
  if (i.assessmentId && i.category && i.category !== 'visit') return bad('Assessment time uses the visit category.');
  if (i.action !== 'start' && i.action !== 'stop') return bad('Choose start or stop.');
  if (m !== c.actor.memberId && source !== 'crew') return deny();
  const b = await memberTarget(db, c, m, key);
  const p = {
    ...b.ctx.policy,
    transaction: db,
    evidence: {
      ...b.ctx.policy.evidence,
      payroll: { periodTenantId: t, locked: false },
      transition: { expected: i.action, current: i.action, permitted: true },
    },
  };
  const direct = authorize(p, { featureId: 'OPS083', surface: 'api', operation: 'write', target: b.target });
  if (!direct.allowed) return deny();
  if (source === 'offline_timer') {
    const verified = authorize(
      {
        ...p,
        evidence: {
          ...p.evidence,
          requiredChecks: [{ kind: 'field_change', featureId: 'OPS083', targetId: key }],
          nestedChecks: [{ kind: 'field_change', decision: direct }],
        },
      },
      { featureId: 'OPS084', surface: 'api', operation: 'write', target: b.target }
    );
    if (!verified.allowed) return deny();
  }
  return command(db, c, source + '.' + i.action, i, async () => {
    if (source === 'offline_timer') {
      const age = Date.now() - Date.parse(instant(i.instant));
      if (age < -5 * 60_000 || age > 7 * 86_400_000)
        return bad('Offline timer time must be within the past seven days and at most five minutes ahead.');
    }
    const old = (await db.query<Entry>(range + ' FOR UPDATE', [t, key])).rows[0];
    if (i.action === 'stop') {
      if (!old || old.member_id !== m) return lost('Timer unavailable.');
      // A reassignment can end access to the visit while the member is clocked in.
      // Personal clock-out changes only the existing entry and returns no job data.
      if (source === 'timer' && m === c.actor.memberId) {
        if (i.visitId || i.assessmentId) {
          const table = i.assessmentId ? 'assessments' : 'visits';
          const linked = await db.query('SELECT FROM '+table+' WHERE tenant_id=$1 AND id=$2 AND schedule_item_id=$3', [
            t, id(i.visitId ?? i.assessmentId), old.schedule_item_id,
          ]);
          if (!linked.rowCount) return lost('Timer unavailable.');
        }
      } else if (old.schedule_item_id !== (await visitScope(db, c, i)).slot) {
        return lost('Timer unavailable.');
      }
      if (old.ended_at) return conflict('This timer was already stopped.');
      if (source === 'offline_timer' || old.source === 'offline_timer') {
        const sameBoot =
          source === 'offline_timer' &&
          old.start_boot_id &&
          i.bootId?.toLowerCase() === old.start_boot_id &&
          old.start_monotonic_ms != null &&
          Number.isSafeInteger(i.monotonicMs);
        const wall = Date.parse(at) - old.started_at.getTime();
        const elapsed = sameBoot ? i.monotonicMs! - Number(old.start_monotonic_ms) : 0;
        const valid = (ms: number) => ms > 0 && ms <= 86_400_000;
        const tolerance = Math.min(60_000, Math.max(1000, wall * 0.02));
        const duration = valid(elapsed) && (!valid(wall) || Math.abs(wall - elapsed) <= tolerance)
          ? elapsed : wall;
        if (!valid(duration))
          return conflict('Check the device clock. End time must follow start and the shift cannot exceed 24 hours. Contact payroll to correct the entry.');
        at = new Date(old.started_at.getTime() + duration).toISOString();
        const withinLimit = await db.query("SELECT $1::timestamptz <= clock_timestamp() + interval '5 minutes' AS ok", [at]);
        if (!withinLimit.rows[0].ok) return conflict('End time is more than five minutes ahead.');
        if (source === 'offline_timer') old.source = source;
      }
      return stop(db, c, old, at);
    }
    const target = await visitScope(db, c, i);
    if (target.state && target.state !== 'open') return conflict('A visit timer requires an open visit.');
    if (old) return conflict('Timer ID is already in use.');
    await checkRange(db, t, m, at, null);
    const cat = await category(db, c, i.category ?? (i.visitId || i.assessmentId ? 'visit' : 'general'), m),
      currency = (await config(db, t)).currency;
    if (cat.code === 'visit' && !i.visitId && !i.assessmentId) return bad('Select an assigned visit for this timer.');
    const haveClock = source === 'offline_timer' && i.bootId && Number.isSafeInteger(i.monotonicMs);
    const e = (
      await db.query<Entry>(
        `INSERT INTO time_entries(tenant_id,id,member_id,job_id,schedule_item_id,category_id,label_snapshot,is_payable,source,started_at,currency,note,start_monotonic_ms,start_boot_id)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
        [
          t,
          key,
          m,
          target.jobId,
          target.slot,
          cat.id,
          i.assessmentId ? 'Assessment' : cat.label,
          cat.is_payable,
          source,
          at,
          currency,
          note(i.note, 2000),
          haveClock ? i.monotonicMs : null,
          haveClock ? i.bootId : null,
        ]
      )
    ).rows[0];
    if (cat.code === 'break' && i.breakMinutes != null) {
      if (!Number.isInteger(i.breakMinutes) || i.breakMinutes < 1 || i.breakMinutes > 1440)
        return bad('Break reminder must be within 1–1440 minutes.');
      await db.query(
        `INSERT INTO workforce_notifications(tenant_id,member_id,kind,source_id,due_at,subject,body) VALUES($1,$2,'break_end',$3,$4::timestamptz+make_interval(mins=>$5),'Break reminder','Your planned break has ended.')`,
        [t, m, key, at, i.breakMinutes]
      );
    }
    return result(e);
  });
}
export function geofenceTimer(db: PoolClient, c: WorkContext, i: OfflineTimerInput) {
  return timer(db, c, i, 'geofence');
}
export function applyOfflineTimer(db: PoolClient, c: WorkContext, i: OfflineTimerInput) {
  return timer(db, c, i, 'offline_timer');
}
export function workTimer(db: PoolClient, c: WorkContext, i: TimerInput) {
  return timer(db, c, i, 'timer');
}
export async function saveManualTime(db: PoolClient, c: WorkContext, i: ManualInput) {
  const t = c.actor.tenantId,
    m = id(i.memberId),
    start = instant(i.startedAt),
    end = instant(i.endedAt),
    b = await memberTarget(db, c, m, i.entryId ?? m);
  access(b.ctx, 'OPS082', b.target);
  const target = await visitScope(db, c, i);
  return command(db, c, 'time.manual', i, async () => {
    const currency = (await config(db, t)).currency,
      cat = await category(db, c, i.category ?? (i.visitId ? 'visit' : 'general'), m),
      key = i.entryId ? id(i.entryId) : randomUUID();
    const old = i.entryId ? (await db.query<Entry>(range + ' FOR UPDATE', [t, key])).rows[0] : null;
    if (i.entryId && (!old || old.member_id !== m)) return lost('Time entry unavailable.');
    if (
      old &&
      (Number(old.version) !== i.expectedVersion || old.paid_at || old.approved_at || old.source !== 'manual')
    )
      return conflict('This entry is locked or has changed.');
    await checkRange(db, t, m, start, end, key);
    const parts = await slices(db, start, end, (await config(db, t)).timezone);
    if (old && parts.length > 1) return bad('Edit existing entries one local day at a time.');
    const cost = old?.frozen_hourly_minor ?? (await rate(db, t, m, end, currency));
    let saved: Entry | null = null;
    for (const [idx, piece] of parts.entries()) {
      const eid = idx ? randomUUID() : key;
      const params = [
        t,
        eid,
        m,
        target.jobId,
        target.slot,
        cat.id,
        cat.label,
        cat.is_payable,
        piece.start,
        piece.end,
        cost,
        currency,
        note(i.note, 2000),
        idx ? key : null,
      ];
      const r = old
        ? await db.query<Entry>(
            `UPDATE time_entries SET job_id=$4,schedule_item_id=$5,category_id=$6,label_snapshot=$7,is_payable=$8,started_at=$9,ended_at=$10,note=$13,version=version+1 WHERE tenant_id=$1 AND id=$2 AND member_id=$3 AND frozen_hourly_minor=$11 AND currency=$12 AND $14::uuid IS NULL RETURNING *`,
            params
          )
        : await db.query<Entry>(
            `INSERT INTO time_entries(tenant_id,id,member_id,job_id,schedule_item_id,category_id,label_snapshot,is_payable,source,started_at,ended_at,frozen_hourly_minor,currency,note,origin_timer_id)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,'manual',$9,$10,$11,$12,$13,$14) RETURNING *`,
            params
          );
      saved ??= r.rows[0];
    }
    return result(saved!, new Date(end));
  });
}
export async function deleteManualTime(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; entryId: string; memberId: string; expectedVersion: number }
) {
  const b = await memberTarget(db, c, id(i.memberId), id(i.entryId));
  access(b.ctx, 'OPS082', b.target);
  return command(db, c, 'manual.delete', i, async () => {
    const r = (await db.query<Entry>(range + ' FOR UPDATE', [c.actor.tenantId, i.entryId])).rows[0];
    if (!r || r.member_id !== i.memberId) return lost('Time entry unavailable.');
    if (r.approved_at || r.paid_at || r.source !== 'manual' || Number(r.version) !== i.expectedVersion)
      return conflict('This entry is locked or has changed.');
    await checkRange(
      db,
      c.actor.tenantId,
      r.member_id,
      r.started_at.toISOString(),
      r.ended_at!.toISOString(),
      r.id
    );
    await db.query('UPDATE time_entries SET origin_timer_id=NULL WHERE tenant_id=$1 AND origin_timer_id=$2', [
      c.actor.tenantId,
      r.id,
    ]);
    await db.query('DELETE FROM time_entries WHERE tenant_id=$1 AND id=$2', [c.actor.tenantId, r.id]);
    return { deleted: true };
  });
}
export async function setLaborRate(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; memberId: string; effectiveAt: string; hourlyMinor: string }
) {
  access(c, 'OPS102', tenantTarget(c));
  const m = id(i.memberId);
  await memberTarget(db, c, m);
  const at = instant(i.effectiveAt);
  if (!/^\d{1,18}$/.test(i.hourlyMinor)) return bad('Enter a nonnegative hourly cost in minor units.');
  return command(db, c, 'labor.rate', i, async () => {
    const cur = (await config(db, c.actor.tenantId)).currency;
    const existing = await db.query(
      'SELECT id FROM labor_rates WHERE tenant_id=$1 AND member_id=$2 AND effective_at=$3',
      [c.actor.tenantId, m, at]
    );
    if (existing.rowCount) return conflict('A rate already begins at that time.');
    return (
      await db.query(
        'INSERT INTO labor_rates(tenant_id,member_id,effective_at,hourly_minor,currency) VALUES($1,$2,$3,$4,$5) RETURNING id',
        [c.actor.tenantId, m, at, i.hourlyMinor, cur]
      )
    ).rows[0];
  });
}
export async function configureCategory(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; id?: string; label: string; enabled: boolean }
) {
  access(c, 'OPS094', tenantTarget(c));
  const label = note(i.label, 80);
  if (!label) return bad('Enter a label.');
  return command(db, c, 'time.category', i, async () => {
    const t = c.actor.tenantId;
    await categories(db, t);
    if (i.id) {
      const r = (
        await db.query(
          "UPDATE time_categories SET enabled=$3,label=$4 WHERE tenant_id=$1 AND id=$2 AND code NOT IN ('break','general','visit') RETURNING id",
          [t, id(i.id), i.enabled, label]
        )
      ).rows[0];
      return r ?? lost('Category unavailable.');
    }
    const r = (
      await db.query(
        `INSERT INTO time_categories(tenant_id,code,label,custom_slot,enabled,is_payable) SELECT $1,'custom_'||n,$2,n,$3,true FROM generate_series(1,6) n
 WHERE NOT EXISTS(SELECT FROM time_categories WHERE tenant_id=$1 AND custom_slot=n) ORDER BY n LIMIT 1 RETURNING id`,
        [t, label, i.enabled]
      )
    ).rows[0];
    return r ?? conflict('Six custom labels are already in use.');
  });
}
export async function listWorkTime(db: PoolClient, c: WorkContext, member: string, start: string, end: string) {
  const b = await memberTarget(db, c, id(member));
  access(b.ctx, 'OPS082', b.target, 'read', 'workforceTime');
  const tz = (await config(db, c.actor.tenantId)).timezone;
  return (
    await db.query(
      `SELECT e.id,e.member_id AS "memberId",e.job_id AS "jobId",(SELECT v.id FROM visits v WHERE(v.tenant_id,v.schedule_item_id)=(e.tenant_id,e.schedule_item_id)) AS "visitId",(SELECT a.id FROM assessments a WHERE(a.tenant_id,a.schedule_item_id)=(e.tenant_id,e.schedule_item_id)) AS "assessmentId",e.label_snapshot AS category,e.source,(e.source='offline_timer' AND e.approved_at IS NULL) AS "needsReview",e.is_payable AS payable,
 e.started_at AS "startedAt",e.ended_at AS "endedAt",e.approved_at AS "approvedAt",e.paid_at AS "paidAt",e.version::int AS version,e.note
 FROM time_entries e WHERE e.tenant_id=$1 AND e.member_id=$2 AND (e.started_at AT TIME ZONE $5)::date BETWEEN $3 AND $4 ORDER BY e.started_at,e.id`,
      [c.actor.tenantId, member, day(start), day(end), tz]
    )
  ).rows;
}

async function crewClockContext(db: PoolClient, c: WorkContext, deviceId: string) {
  const { tenantId: t, memberId: m } = c.actor;
  if (
    !(
      await db.query(
        'SELECT FROM field_devices WHERE tenant_id=$1 AND id=$2 AND member_id=$3 AND revoked_at IS NULL FOR SHARE',
        [t, id(deviceId), m]
      )
    ).rowCount
  )
    return deny();
  const enabled =
    (await db.query('SELECT crew_clock_enabled FROM field_settings WHERE tenant_id=$1', [t])).rows[0]
      ?.crew_clock_enabled ?? true;
  const evidence = {
    ...c.policy.evidence,
    device: { online: true, mobile: true },
    settings: enabled ? (['crew_time_control'] as const) : [],
    transition: { current: 'enabled', expected: 'enabled', permitted: enabled },
  };
  const ctx = { ...c, policy: { ...c.policy, evidence } };
  const b = await memberTarget(db, ctx, m);
  const authority = access(b.ctx, 'OPS-SUP08', b.target);
  const view = access(b.ctx, 'OPS082', b.target, 'read', 'workforceTime');
  if (authority.scope !== 'all' || view.scope !== 'all') return deny();
  return ctx;
}
export async function crewClockChoices(db: PoolClient, c: WorkContext, deviceId: string, visit?: string) {
  const ctx = await crewClockContext(db, c, deviceId),
    t = c.actor.tenantId;
  let scheduleId: string | null = null;
  if (visit) {
    const v = (
      await db.query('SELECT job_id,schedule_item_id FROM visits WHERE tenant_id=$1 AND id=$2', [t, id(visit)])
    ).rows[0];
    if (!v) return lost('Visit unavailable.');
    await workJob(db, ctx, v.job_id);
    scheduleId = v.schedule_item_id;
  }
  const members = (
    await db.query(
      `SELECT m.id,m.display_name name,e.id AS "runningTimerId",e.schedule_item_id IS NOT DISTINCT FROM $2::uuid AS "timerMatches"
 FROM members m LEFT JOIN time_entries e ON(e.tenant_id,e.member_id)=(m.tenant_id,m.id) AND e.ended_at IS NULL
 WHERE m.tenant_id=$1 AND m.state='active' AND ($2::uuid IS NULL OR EXISTS(SELECT FROM schedule_assignments a WHERE(a.tenant_id,a.member_id,a.schedule_item_id)=(m.tenant_id,m.id,$2) AND a.source_crew_id IS NULL)
 OR EXISTS(SELECT FROM schedule_crews sc JOIN fsm.current_crew_memberships cm USING(tenant_id,crew_id) WHERE(sc.tenant_id,sc.schedule_item_id,cm.member_id)=(m.tenant_id,$2,m.id))) ORDER BY m.display_name,m.id`,
      [t, scheduleId]
    )
  ).rows;
  return { enabled: true, members };
}
export async function crewClock(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; deviceId: string; visitId?: string; memberIds: string[]; action: 'start' | 'stop' }
) {
  if (
    !Array.isArray(i.memberIds) ||
    !i.memberIds.length ||
    new Set(i.memberIds.map(id)).size !== i.memberIds.length ||
    !['start', 'stop'].includes(i.action)
  )
    return bad('Select distinct workers and an action.');
  const available = await crewClockChoices(db, c, i.deviceId, i.visitId),
    ctx = await crewClockContext(db, c, i.deviceId);
  const selected = i.memberIds.map(
    (key) => available.members.find((m) => m.id === key) ?? lost('Worker is unavailable on this visit.')
  );
  return command(db, c, 'crew.clock', i, async () => {
    const when = new Date().toISOString(),
      entries: { memberId: string; timerId: string }[] = [];
    for (const m of selected) {
      if (
        (i.action === 'start' && m.runningTimerId) ||
        (i.action === 'stop' && (!m.runningTimerId || !m.timerMatches))
      )
        return conflict('Selected timers changed. Refresh the crew list.');
      const key = m.runningTimerId ?? randomUUID();
      await timer(
        db,
        ctx,
        {
          commandId: randomUUID(),
          memberId: m.id,
          timerId: key,
          action: i.action,
          visitId: i.visitId,
          instant: when,
        },
        'crew'
      );
      entries.push({ memberId: m.id, timerId: key });
    }
    return { action: i.action, entries };
  });
}
export async function configureCrewControl(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; enabled: boolean }
) {
  if (!['owner', 'admin'].includes(c.policy.principal.role ?? '')) return deny();
  access(c, 'OPS094', tenantTarget(c), 'write', 'crewClockSettings');
  return command(db, c, 'crew.configure', i, async () => {
    await db.query(
      `INSERT INTO field_settings(tenant_id,location_timer_mode,geofence_radius_m,crew_clock_enabled) VALUES($1,'off',100,$2) ON CONFLICT(tenant_id) DO UPDATE SET crew_clock_enabled=excluded.crew_clock_enabled`,
      [c.actor.tenantId, i.enabled]
    );
    return { enabled: i.enabled };
  });
}
