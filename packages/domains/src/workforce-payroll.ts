import type { PoolClient } from 'pg';
import {
  access,
  bad,
  command,
  config,
  conflict,
  day,
  deny,
  id,
  lost,
  memberTarget,
  tenantTarget,
  workJob,
  type WorkContext,
} from './workforce-access.ts';
interface Period {
  id: string;
  start: string;
  end: string;
  cadence: string;
  status: string;
}
const periodColumns =
  "id,to_char(starts_on,'YYYY-MM-DD') AS start,to_char(ends_on,'YYYY-MM-DD') AS end,cadence,status";
export async function period(db: PoolClient, t: string, key: string) {
  const p = (
    await db.query<Period>(
      'SELECT ' + periodColumns + ' FROM pay_periods WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
      [t, id(key)]
    )
  ).rows[0];
  return p ?? lost('Pay period unavailable.');
}
export const dateShift = (date: string, n: number) => {
  const d = new Date(day(date) + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
export async function createPeriod(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; start: string; end?: string; cadence: string }
) {
  access(c, 'OPS086', tenantTarget(c));
  const start = day(i.start);
  let end: string;
  const d = new Date(start + 'T00:00:00Z'),
    last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
  if (i.cadence === 'weekly' || i.cadence === 'biweekly')
    end = dateShift(start, i.cadence === 'weekly' ? 6 : 13);
  else if (i.cadence === 'monthly' && d.getUTCDate() === 1) end = last;
  else if (i.cadence === 'semi_monthly' && [1, 16].includes(d.getUTCDate()))
    end = d.getUTCDate() === 1 ? dateShift(start, 14) : last;
  else if (i.cadence === 'custom') end = day(i.end);
  else return bad('Choose the first day of the selected pay cycle.');
  if (end < start || (i.end && day(i.end) !== end)) return bad('Dates do not match the pay cycle.');
  return command(db, c, 'period.create', i, async () => {
    const t = c.actor.tenantId,
      r = (
        await db.query<Period>(
          'SELECT ' +
            periodColumns +
            " FROM pay_periods WHERE tenant_id=$1 AND daterange(starts_on,ends_on,'[]') && daterange($2::date,$3::date,'[]')",
          [t, start, end]
        )
      ).rows[0];
    if (r) {
      if (r.start === start && r.end === end && r.cadence === i.cadence) return r;
      return conflict('Pay periods cannot overlap.');
    }
    return (
      await db.query<Period>(
        "INSERT INTO pay_periods(tenant_id,starts_on,ends_on,cadence,status) VALUES($1,$2,$3,$4,'open') RETURNING " +
          periodColumns,
        [t, start, end, i.cadence]
      )
    ).rows[0];
  });
}
export interface OvertimeConfig {
  commandId: string;
  effectiveOn: string;
  weekStart: number;
  dailyMinutes?: number | null;
  doubleMinutes?: number | null;
  weeklyMinutes?: number | null;
  seventhDay: boolean;
  seventhDoubleMinutes?: number | null;
}
async function overtimeAccess(db: PoolClient, c: WorkContext) {
  const active = (
    await db.query(
      `SELECT FROM connector_connections cc JOIN members m ON(m.tenant_id,m.id)=(cc.tenant_id,cc.member_id)
 WHERE cc.tenant_id=$1 AND lower(cc.provider_key)='gusto' AND cc.status='connected' AND m.state='active' LIMIT 1`,
      [c.actor.tenantId]
    )
  ).rowCount;
  return {
    ...c,
    policy: {
      ...c.policy,
      account: {
        ...c.policy.account,
        connections: active
          ? [
              ...(c.policy.account.connections ?? []),
              { provider: 'gusto', state: 'authorized' as const, authorizerActive: true },
            ]
          : c.policy.account.connections,
      },
    },
  };
}
async function advancedOvertime(db: PoolClient, c: WorkContext) {
  const ctx = await overtimeAccess(db, c),
    plan = ctx.policy.account.subscription;
  return (
    plan?.plan === 'Solo' ||
    plan?.plan === 'Crew' ||
    plan?.plan === 'Plus' ||
    (plan?.plan === 'Custom' && plan.customAgreement?.basePlan === 'Plus') ||
    !!ctx.policy.account.connections?.some(
      (x) => x.provider === 'gusto' && x.state === 'authorized' && x.authorizerActive
    )
  );
}
export async function setOvertimeRule(db: PoolClient, c: WorkContext, i: OvertimeConfig) {
  access(await overtimeAccess(db, c), 'OPS095', tenantTarget(c));
  day(i.effectiveOn);
  if (!Number.isInteger(i.weekStart) || i.weekStart < 1 || i.weekStart > 7) return bad('Use ISO weekday 1–7.');
  for (const n of [i.dailyMinutes, i.doubleMinutes, i.weeklyMinutes, i.seventhDoubleMinutes])
    if (n != null && (!Number.isInteger(n) || n <= 0 || n > 10080))
      return bad('Overtime thresholds use positive minutes.');
  if (i.dailyMinutes && i.doubleMinutes && i.doubleMinutes < i.dailyMinutes)
    return bad('Double-time threshold must follow daily overtime.');
  return command(db, c, 'overtime.rule', i, async () => {
    const t = c.actor.tenantId;
    if (
      (
        await db.query(
          "SELECT FROM pay_periods WHERE tenant_id=$1 AND ends_on>=$2 AND status IN('approved','paid') LIMIT 1",
          [t, i.effectiveOn]
        )
      ).rowCount
    )
      return conflict('Rules affecting a locked pay period cannot change.');
    const old = await db.query('SELECT id FROM overtime_rules WHERE tenant_id=$1 AND effective_on=$2', [
      t,
      i.effectiveOn,
    ]);
    if (old.rowCount) return conflict('A rule already starts that day.');
    return (
      await db.query(
        `INSERT INTO overtime_rules(tenant_id,effective_on,tzid,week_start,daily_ot_minutes,daily_double_minutes,weekly_ot_minutes,seventh_day_ot,seventh_day_double_after)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [
          t,
          i.effectiveOn,
          (await config(db, t)).timezone,
          i.weekStart,
          i.dailyMinutes ?? null,
          i.doubleMinutes ?? null,
          i.weeklyMinutes ?? null,
          i.seventhDay,
          i.seventhDoubleMinutes ?? null,
        ]
      )
    ).rows[0];
  });
}
async function classify(db: PoolClient, t: string, p: Period, persist: boolean, advanced: boolean) {
  const tz = (await config(db, t)).timezone;
  // New periods always have a baseline rule so regular hours can be partitioned before overtime is configured.
  if (persist)
    await db.query(
      `INSERT INTO overtime_rules(tenant_id,effective_on,tzid,week_start) VALUES($1,'0001-01-01',$2,1) ON CONFLICT DO NOTHING`,
      [t, tz]
    );
  const data = (
    await db.query(
      `SELECT e.id,e.member_id,r.id rule_id,coalesce(r.week_start,1) week_start,r.daily_ot_minutes,r.daily_double_minutes,r.weekly_ot_minutes,r.seventh_day_ot,r.seventh_day_double_after,
 to_char(d.local_day,'YYYY-MM-DD') local,floor(extract(epoch from e.ended_at-e.started_at))::int seconds,e.is_payable,
 e.pay_period_id,b.regular_seconds AS frozen_regular
 FROM time_entries e LEFT JOIN overtime_buckets b ON e.pay_period_id IS NOT NULL AND (b.tenant_id,b.time_entry_id)=(e.tenant_id,e.id)
 CROSS JOIN LATERAL(SELECT coalesce(b.local_day,(e.started_at AT TIME ZONE $4)::date) AS local_day)d
 LEFT JOIN LATERAL(SELECT * FROM overtime_rules WHERE tenant_id=e.tenant_id AND effective_on<=d.local_day AND ($5::boolean OR effective_on='0001-01-01')
 ORDER BY effective_on DESC LIMIT 1)r ON true WHERE e.tenant_id=$1 AND e.ended_at IS NOT NULL AND d.local_day BETWEEN $2::date-6 AND $3
 ORDER BY e.member_id,e.started_at,e.id`,
      [t, p.start, p.end, tz, advanced]
    )
  ).rows;
  type Bucket = {
    member: string;
    entry: string;
    rule: string;
    day: string;
    regular: number;
    ot: number;
    dt: number;
  };
  const buckets: Bucket[] = [];
  let worker = '',
    week = '',
    local = '',
    weekRegular = 0,
    dayPaid = 0;
  const worked = new Set<string>();
  for (const x of data) {
    const dow = new Date(x.local + 'T00:00:00Z').getUTCDay() || 7,
      weekKey = dateShift(x.local, -((dow - x.week_start + 7) % 7));
    if (worker !== x.member_id || week !== weekKey) {
      worker = x.member_id;
      week = weekKey;
      local = '';
      weekRegular = 0;
      worked.clear();
    }
    if (local !== x.local) {
      local = x.local;
      dayPaid = 0;
    }
    const seconds = x.is_payable ? x.seconds : 0,
      cap = (v: number | null) => (v == null ? Infinity : v * 60);
    const seventh = x.seventh_day_ot && local === dateShift(week, 6) && worked.size >= 6;
    const dailyCap = seventh ? 0 : cap(x.daily_ot_minutes),
      doubleCap = Math.min(cap(x.daily_double_minutes), seventh ? cap(x.seventh_day_double_after) : Infinity);
    const dt = Math.max(0, dayPaid + seconds - doubleCap) - Math.max(0, dayPaid - doubleCap);
    const reg = Math.max(
      0,
      Math.min(
        seconds - dt,
        Math.max(0, dailyCap - dayPaid),
        Math.max(0, cap(x.weekly_ot_minutes) - weekRegular)
      )
    );
    const ot = seconds - dt - reg;
    dayPaid += seconds;
    weekRegular += x.frozen_regular ?? reg;
    if (seconds > 0) worked.add(local);
    if (local >= p.start && !x.pay_period_id)
      buckets.push({ member: x.member_id, entry: x.id, rule: x.rule_id, day: local, regular: reg, ot, dt });
  }
  if (persist)
    await db.query(
      `INSERT INTO overtime_buckets(tenant_id,time_entry_id,rule_id,local_day,regular_seconds,overtime_seconds,double_seconds)
 SELECT $1,entry,rule,day,regular,ot,dt FROM jsonb_to_recordset($2) b(entry uuid,rule uuid,day date,regular integer,ot integer,dt integer)
 ON CONFLICT(tenant_id,time_entry_id,local_day) DO UPDATE SET rule_id=excluded.rule_id,regular_seconds=excluded.regular_seconds,overtime_seconds=excluded.overtime_seconds,double_seconds=excluded.double_seconds`,
      [t, JSON.stringify(buckets)]
    );
  return buckets;
}
export async function approveEntries(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; entryIds: string[] }
) {
  const t = c.actor.tenantId;
  if (!Array.isArray(i.entryIds) || !i.entryIds.length || new Set(i.entryIds).size !== i.entryIds.length)
    return bad('Select distinct entries.');
  const rows = (
    await db.query(
      'SELECT id,member_id,ended_at,paid_at,approved_at FROM time_entries WHERE tenant_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE',
      [t, i.entryIds.map(id)]
    )
  ).rows;
  if (rows.length !== i.entryIds.length) return lost('Time entry unavailable.');
  for (const e of rows) {
    const b = await memberTarget(db, c, e.member_id, e.id);
    access(b.ctx, 'OPS085', b.target);
  }
  return command(db, c, 'time.approve', i, async () => {
    if (rows.some((e) => !e.ended_at || e.paid_at))
      return conflict('Only stopped, unpaid entries can be approved.');
    const approved = await db.query(
      `UPDATE time_entries SET approved_at=now(),approved_by=$3,version=version+1 WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND approved_at IS NULL RETURNING id,version`,
      [t, i.entryIds, c.actor.memberId]
    );
    for (const x of approved.rows)
      await db.query(
        `INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id)
 VALUES($1,'workforce.time.approved','time_entry',$2,$3,jsonb_build_object('entryId',$2::uuid),$4)`,
        [t, x.id, x.version, i.commandId]
      );
    return { approved: i.entryIds.length };
  });
}
export async function allocateTip(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; paymentId: string; jobId: string; memberIds: string[]; earnedOn: string }
) {
  access(c, 'OPS087', tenantTarget(c));
  const j = await workJob(db, c, i.jobId);
  if (
    !Array.isArray(i.memberIds) ||
    !i.memberIds.length ||
    new Set(i.memberIds.map(id)).size !== i.memberIds.length
  )
    return bad('Select distinct team members.');
  const date = day(i.earnedOn),
    t = c.actor.tenantId;
  return command(db, c, 'payroll.tip', i, async () => {
    await db.query('SELECT id FROM payments WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[t,id(i.paymentId)]);
    const r = (
      await db.query(
        `SELECT fsm.net_payroll_tip(p.tenant_id,p.id) AS tip_minor,p.currency,p.client_id,to_char(p.received_at AT TIME ZONE a.timezone,'YYYY-MM-DD') received,
 EXISTS(SELECT FROM payment_attempts x WHERE (x.tenant_id,x.id)=(p.tenant_id,p.attempt_id) AND x.job_id=$3) OR
 EXISTS(SELECT FROM payment_allocations x JOIN invoice_sources s ON(s.tenant_id,s.invoice_id)=(x.tenant_id,x.invoice_id) WHERE x.tenant_id=p.tenant_id AND x.payment_id=p.id AND s.job_id=$3) tied
 FROM payments p JOIN tenants a ON a.id=p.tenant_id WHERE p.tenant_id=$1 AND p.id=$2`,
        [t, id(i.paymentId), i.jobId]
      )
    ).rows[0];
    if (
      !r ||
      !r.tied ||
      r.client_id !== j.row.client_id ||
      r.currency !== j.row.currency ||
      BigInt(r.tip_minor) <= 0n
    )
      return bad('Choose a tipped payment linked to this job.');
    if (r.received !== date) return bad('Use the payment’s local receipt date.');
    if (i.memberIds.some((m) => !j.row.active_workers.includes(m)))
      return bad('Tip recipients must be assigned to the job.');
    if (
      (
        await db.query(
          "SELECT FROM pay_periods WHERE tenant_id=$1 AND $2 BETWEEN starts_on AND ends_on AND status<>'open'",
          [t, date]
        )
      ).rowCount
    )
      return conflict('Pay period is locked.');
    if (
      (
        await db.query(
          "SELECT FROM payroll_extras WHERE tenant_id=$1 AND kind='invoice_tip' AND source_id=$2",
          [t, i.paymentId]
        )
      ).rowCount
    )
      return conflict('Tip was already allocated.');
    const members = [...i.memberIds].sort(),
      total = BigInt(r.tip_minor),
      n = BigInt(members.length);
    for (const [index, m] of members.entries())
      await db.query(
        "INSERT INTO payroll_extras(tenant_id,member_id,kind,source_id,amount_minor,currency,earned_on) VALUES($1,$2,'invoice_tip',$3,$4,$5,$6)",
        [t, m, i.paymentId, (total / n + (BigInt(index) < total % n ? 1n : 0n)).toString(), r.currency, date]
      );
    return { totalMinor: total.toString(), count: members.length };
  });
}
async function summary(db: PoolClient, t: string, p: Period, advanced = true, preview = p.status === 'open') {
  const tz = (await config(db, t)).timezone;
  const time = (
    await db.query(
      `SELECT e.member_id AS "memberId",m.display_name name,coalesce(sum(b.regular_seconds),0)::int AS "regularSeconds",
 coalesce(sum(b.overtime_seconds),0)::int AS "overtimeSeconds",coalesce(sum(b.double_seconds),0)::int AS "doubleSeconds",
 coalesce(sum(extract(epoch from e.ended_at-e.started_at)) FILTER(WHERE NOT e.is_payable),0)::int AS "breakSeconds",
 count(*) FILTER(WHERE e.approved_at IS NULL)::int AS "unapproved",count(*) FILTER(WHERE e.ended_at IS NULL)::int AS "running"
 FROM time_entries e JOIN members m ON(m.tenant_id,m.id)=(e.tenant_id,e.member_id) LEFT JOIN overtime_buckets b ON(b.tenant_id,b.time_entry_id)=(e.tenant_id,e.id)
 WHERE e.tenant_id=$1 AND (e.pay_period_id=$6 OR (
   $5::boolean AND e.pay_period_id IS NULL AND e.started_at < (($3::date+1)::timestamp AT TIME ZONE $4)
   AND (e.ended_at IS NULL OR e.started_at >= ($2::date::timestamp AT TIME ZONE $4))))
 GROUP BY e.member_id,m.display_name ORDER BY name,e.member_id`,
      [t, p.start, p.end, tz, p.status === 'open', p.id]
    )
  ).rows;
  if (preview) {
    const byMember = new Map(time.map((m) => [m.memberId, m]));
    for (const m of time) {
      m.regularSeconds = 0;
      m.overtimeSeconds = 0;
      m.doubleSeconds = 0;
    }
    for (const b of await classify(db, t, p, false, advanced)) {
      const m = byMember.get(b.member);
      if (!m) continue;
      m.regularSeconds += b.regular;
      m.overtimeSeconds += b.ot;
      m.doubleSeconds += b.dt;
    }
  }
  const extras = (
    await db.query(
      `SELECT member_id AS "memberId",kind,sum(amount_minor)::text AS "amountMinor" FROM payroll_extras WHERE tenant_id=$1 AND earned_on BETWEEN $2 AND $3 GROUP BY member_id,kind ORDER BY member_id,kind`,
      [t, p.start, p.end]
    )
  ).rows;
  return { ...p, time, extras };
}
export async function payrollSummary(db: PoolClient, c: WorkContext, periodId: string) {
  access(c, 'OPS086', tenantTarget(c), 'read', 'workforcePayroll');
  const p = await period(db, c.actor.tenantId, periodId);
  return summary(db, c.actor.tenantId, p, await advancedOvertime(db, c));
}
export async function preparePeriod(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; periodId: string }
) {
  access(c, 'OPS086', tenantTarget(c));
  const t = c.actor.tenantId;
  return command(db, c, 'period.prepare', i, async () => {
    const p = await period(db, t, i.periodId);
    if (p.status === 'paid') return conflict('The payroll period is paid.');
    if (p.status === 'approved') return summary(db, t, p);
    const advanced = await advancedOvertime(db, c);
    await classify(db, t, p, true, advanced);
    const details = await summary(db, t, p, advanced, false);
    if (details.time.some((x) => x.running || x.unapproved))
      return conflict('Stop and approve all entries in the period.');
    if (
      (
        await db.query(
          `SELECT FROM expenses WHERE tenant_id=$1 AND expense_on BETWEEN $2 AND $3 AND reimbursable AND approved_at IS NULL
           UNION ALL SELECT FROM workforce_commands WHERE tenant_id=$1 AND expense_review_state='pending'
           AND (expense_submission->>'reimbursable')::boolean AND (expense_submission->>'expenseOn')::date BETWEEN $2 AND $3 LIMIT 1`,
          [t, p.start, p.end]
        )
      ).rowCount
    )
      return conflict('Approve the reimbursements in this period.');
    if((await db.query("SELECT FROM commission_entries WHERE tenant_id=$1 AND earned_on BETWEEN $2 AND $3 AND status='pending' LIMIT 1",[t,p.start,p.end])).rowCount)
      return conflict('Approve or void the pending commissions in this period.');
    const tz = (await config(db, t)).timezone;
    await db.query(
      'UPDATE time_entries SET pay_period_id=$4 WHERE tenant_id=$1 AND pay_period_id IS NULL AND (started_at AT TIME ZONE $5)::date BETWEEN $2 AND $3',
      [t, p.start, p.end, p.id, tz]
    );
    await db.query(
      'UPDATE payroll_extras SET pay_period_id=$4 WHERE tenant_id=$1 AND earned_on BETWEEN $2 AND $3',
      [t, p.start, p.end, p.id]
    );
    await db.query(`UPDATE commission_entries e SET pay_period_id=x.pay_period_id,updated_at=now() FROM payroll_extras x
 WHERE x.tenant_id=$1 AND x.pay_period_id=$2 AND x.kind='commission' AND (e.tenant_id,e.id)=(x.tenant_id,x.source_id) AND e.status='approved'`,[t,p.id]);
    const approved = (
      await db.query<Period>(
        "UPDATE pay_periods SET status='approved',approved_by=$3 WHERE tenant_id=$1 AND id=$2 RETURNING " +
          periodColumns,
        [t, p.id, c.actor.memberId]
      )
    ).rows[0];
    return summary(db, t, approved);
  });
}
export async function confirmPaid(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; periodId: string; confirm: boolean }
) {
  access(c, 'OPS088', tenantTarget(c));
  if (i.confirm !== true) return bad('Confirm that payroll was already paid externally.');
  const t = c.actor.tenantId;
  return command(db, c, 'period.paid', i, async () => {
    const p = await period(db, t, i.periodId);
    if (p.status === 'paid') return { id: p.id, status: p.status };
    if (p.status !== 'approved') return conflict('Prepare and approve the period first.');
    await db.query(`UPDATE commission_entries SET status='paid',paid_at=now(),updated_at=now() WHERE tenant_id=$1 AND pay_period_id=$2 AND status='approved'`,[t,p.id]);
    const reimbursements = (
      await db.query(
        "SELECT source_id FROM payroll_extras WHERE tenant_id=$1 AND pay_period_id=$2 AND kind='expense_reimbursement'",
        [t, p.id]
      )
    ).rows;
    if (reimbursements.length) {
      access(c, 'OPS099', tenantTarget(c));
      await db.query(
        'UPDATE expenses SET paid_period_id=$2 WHERE tenant_id=$1 AND id=ANY($3::uuid[]) AND paid_period_id IS NULL',
        [t, p.id, reimbursements.map((x) => x.source_id)]
      );
    }
    await db.query(
      'UPDATE time_entries SET paid_at=now(),version=version+1 WHERE tenant_id=$1 AND pay_period_id=$2 AND paid_at IS NULL',
      [t, p.id]
    );
    await db.query(
      'UPDATE payroll_extras SET paid_at=now() WHERE tenant_id=$1 AND pay_period_id=$2 AND paid_at IS NULL',
      [t, p.id]
    );
    await db.query(
      "UPDATE pay_periods SET status='paid',paid_at=now(),paid_by=$3 WHERE tenant_id=$1 AND id=$2",
      [t, p.id, c.actor.memberId]
    );
    // Keep the next weekly or biweekly cycle available. A previously configured overlapping cycle takes precedence.
    if (p.cadence === 'weekly' || p.cadence === 'biweekly') {
      const start = dateShift(p.end, 1),
        end = dateShift(start, p.cadence === 'weekly' ? 6 : 13);
      await db.query(
        `INSERT INTO pay_periods(tenant_id,starts_on,ends_on,cadence,status)
   SELECT $1,$2,$3,$4,'open' WHERE NOT EXISTS(SELECT FROM pay_periods WHERE tenant_id=$1 AND daterange(starts_on,ends_on,'[]') && daterange($2,$3,'[]'))`,
        [t, start, end, p.cadence]
      );
    }
    return { id: p.id, status: 'paid' };
  });
}
