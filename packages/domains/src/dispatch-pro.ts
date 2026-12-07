import type { PoolClient } from 'pg';
import { LocalBookingRoutes } from './booking-routing.ts';
import { withCurrentCrews } from './dispatch-read.ts';
import { access, bad, command, day, id, lost, note, tenantTarget, type WorkContext } from './workforce-access.ts';

type Command = { commandId: string };
type Requirement = { skillKey: string; minProficiency?: number; requireValidCertification?: boolean };
const technician = "m.state='active' AND m.role_key IN ('crew_lead','senior_field_crew','field_crew')";
function skillKey(key: string) {
  const value = note(key, 100);
  if (!value) return bad('Enter a skill key.');
  return value;
}
function level(value: number) {
  if (!Number.isInteger(value) || value < 1 || value > 5) return bad('Proficiency must be between one and five.');
  return value;
}
function clock(value: string) {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(value)) return bad('Use a local time in HH:MM format.');
  return value.length === 5 ? value + ':00' : value;
}
function edit(c: WorkContext) {
  access(c, 'OPS001', tenantTarget(c), 'write', 'editDispatchPro');
}
function scope(c: WorkContext, operation: string) {
  return access(c, 'OPS001', { ...tenantTarget(c), collection: true }, 'read', operation).scope;
}
// Only the member and their current crew may appear in a crew-scoped result.
const visibleMember = `($2::boolean OR m.id=$3 OR EXISTS (
  SELECT FROM fsm.current_crew_memberships x WHERE x.tenant_id=m.tenant_id AND x.member_id=m.id AND x.crew_id=ANY($4::uuid[])))`;
async function memberFilter(db: PoolClient, c: WorkContext, operation: string) {
  const granted = scope(c, operation);
  const policy = granted === 'crew' ? await withCurrentCrews(db, c.policy) : c.policy;
  return [
    c.actor.tenantId,
    granted === 'all',
    c.actor.memberId,
    granted === 'crew' ? policy.principal.crewIds : [],
  ];
}
async function jobRead(db: PoolClient, c: WorkContext, job: string) {
  scope(c, 'dispatchPro');
  const policy = await withCurrentCrews(db, c.policy);
  const row = (
    await db.query('SELECT owner_id,member_ids,crew_ids FROM fsm.job_access WHERE tenant_id=$1 AND id=$2', [
      c.actor.tenantId,
      id(job),
    ])
  ).rows[0];
  if (!row) return lost('Job unavailable.');
  access(
    { ...c, policy },
    'OPS001',
    {
      id: job,
      tenantId: c.actor.tenantId,
      ownerId: row.owner_id,
      memberIds: row.member_ids,
      crewIds: row.crew_ids,
    },
    'read',
    'dispatchPro',
  );
}
export async function listMemberSkills(
  db: PoolClient,
  c: WorkContext,
  i?: { memberId?: string; expiresBy?: string },
) {
  return (
    await db.query(
      `SELECT s.id,m.id "memberId",m.display_name "memberName",s.skill_key "skillKey",s.label,s.proficiency,
    s.certification_number "certificationNumber",s.expires_on::text "expiresOn",s.verified_by "verifiedBy"
    FROM member_skills s JOIN members m ON (m.tenant_id,m.id)=(s.tenant_id,s.member_id)
    WHERE m.tenant_id=$1 AND ${visibleMember} AND ($5::uuid IS NULL OR m.id=$5) AND ($6::date IS NULL OR s.expires_on<=$6)
    ORDER BY m.display_name,s.skill_key,m.id`,
      [
        ...(await memberFilter(db, c, 'memberSkills')),
        i?.memberId && id(i.memberId),
        i?.expiresBy && day(i.expiresBy),
      ],
    )
  ).rows;
}
export async function upsertMemberSkill(
  db: PoolClient,
  c: WorkContext,
  i: Command & {
    memberId: string;
    skillKey: string;
    label: string;
    proficiency?: number;
    certificationNumber?: string;
    expiresOn?: string;
  },
) {
  edit(c);
  const label = note(i.label, 160);
  if (!label) bad('Enter a skill label.');
  return command(
    db,
    c,
    'dispatch.skill',
    i,
    async () =>
      (
        await db.query(
          `INSERT INTO member_skills
    (tenant_id,member_id,skill_key,label,proficiency,certification_number,expires_on,verified_by)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(tenant_id,member_id,skill_key) DO UPDATE SET
    label=excluded.label,proficiency=excluded.proficiency,certification_number=excluded.certification_number,
    expires_on=excluded.expires_on,verified_by=excluded.verified_by,updated_at=now() RETURNING id`,
          [
            c.actor.tenantId,
            id(i.memberId),
            skillKey(i.skillKey),
            label,
            level(i.proficiency ?? 3),
            note(i.certificationNumber, 150) || null,
            i.expiresOn && day(i.expiresOn),
            c.actor.memberId,
          ],
        )
      ).rows[0],
  );
}
export async function removeMemberSkill(db: PoolClient, c: WorkContext, i: Command & { id: string }) {
  edit(c);
  return command(
    db,
    c,
    'dispatch.removeSkill',
    i,
    async () =>
      (
        await db.query('DELETE FROM member_skills WHERE tenant_id=$1 AND id=$2 RETURNING id', [
          c.actor.tenantId,
          id(i.id),
        ])
      ).rows[0] ?? lost('Skill unavailable.'),
  );
}
export async function listJobRequiredSkills(db: PoolClient, c: WorkContext, i: { jobId: string }) {
  await jobRead(db, c, i.jobId);
  return (
    await db.query(
      `SELECT skill_key "skillKey",min_proficiency "minProficiency",require_valid_certification "requireValidCertification"
    FROM job_required_skills WHERE tenant_id=$1 AND job_id=$2 ORDER BY skill_key`,
      [c.actor.tenantId, id(i.jobId)],
    )
  ).rows;
}
export async function setJobRequiredSkills(
  db: PoolClient,
  c: WorkContext,
  i: Command & { jobId: string; skills: Requirement[] },
) {
  edit(c);
  const job = id(i.jobId),
    skills = i.skills.map((s) => ({
      key: skillKey(s.skillKey),
      min: level(s.minProficiency ?? 1),
      cert: s.requireValidCertification ?? false,
    }));
  if (new Set(skills.map((s) => s.key)).size !== skills.length) bad('Each skill can appear once per job.');
  return command(db, c, 'dispatch.requirements', i, async () => {
    if (!(await db.query('SELECT FROM jobs WHERE tenant_id=$1 AND id=$2', [c.actor.tenantId, job])).rowCount)
      return lost('Job unavailable.');
    await db.query('DELETE FROM job_required_skills WHERE tenant_id=$1 AND job_id=$2', [c.actor.tenantId, job]);
    await db.query(
      `INSERT INTO job_required_skills SELECT $1,$2,key,min,cert FROM jsonb_to_recordset($3) s(key text,min smallint,cert boolean)`,
      [c.actor.tenantId, job, JSON.stringify(skills)],
    );
    return { id: job };
  });
}
const bucketColumns = `id,business_unit_id "businessUnitId",zone_label "zoneLabel",day_of_week "dayOfWeek",window_start::text "windowStart",
  window_end::text "windowEnd",max_jobs "maxJobs",max_minutes "maxMinutes",active`;
export async function listCapacityBuckets(db: PoolClient, c: WorkContext, i?: { businessUnitId?: string }) {
  access(c, 'OPS001', tenantTarget(c), 'read', 'capacityBuckets');
  return (
    await db.query(
      `SELECT ${bucketColumns} FROM capacity_buckets WHERE tenant_id=$1 AND ($2::uuid IS NULL OR business_unit_id=$2)
    ORDER BY business_unit_id,zone_label,day_of_week,window_start`,
      [c.actor.tenantId, i?.businessUnitId && id(i.businessUnitId)],
    )
  ).rows;
}
export async function saveCapacityBucket(
  db: PoolClient,
  c: WorkContext,
  i: Command & {
    id?: string;
    businessUnitId: string;
    zoneLabel?: string;
    dayOfWeek: number;
    windowStart: string;
    windowEnd: string;
    maxJobs: number;
    maxMinutes: number;
    active?: boolean;
  },
) {
  access(c, 'OPS001', tenantTarget(c), 'write', 'configureDispatchPro');
  const start = clock(i.windowStart),
    end = clock(i.windowEnd);
  if (
    end <= start ||
    !Number.isInteger(i.dayOfWeek) ||
    i.dayOfWeek < 0 ||
    i.dayOfWeek > 6 ||
    !Number.isInteger(i.maxJobs) ||
    i.maxJobs < 1 ||
    !Number.isInteger(i.maxMinutes) ||
    i.maxMinutes < 1
  )
    bad('Choose a valid day, window and positive capacity.');
  return command(db, c, 'dispatch.bucket', i, async () => {
    const sql = i.id
      ? `UPDATE capacity_buckets SET business_unit_id=$3,zone_label=$4,day_of_week=$5,window_start=$6,window_end=$7,
      max_jobs=$8,max_minutes=$9,active=$10,updated_at=now() WHERE tenant_id=$1 AND id=$2`
      : `INSERT INTO capacity_buckets(tenant_id,id,business_unit_id,zone_label,day_of_week,window_start,window_end,max_jobs,max_minutes,active)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`;
    return (
      (
        await db.query(sql + ' RETURNING id', [
          c.actor.tenantId,
          id(i.id ?? i.commandId),
          id(i.businessUnitId),
          note(i.zoneLabel, 100) || 'default',
          i.dayOfWeek,
          start,
          end,
          i.maxJobs,
          i.maxMinutes,
          i.active ?? true,
        ])
      ).rows[0] ?? lost('Capacity bucket unavailable.')
    );
  });
}

// Both planners evaluate the same skill, roster and local working-hour rules.
// Parameters 1–4 are the scoped member filter, 5 is the target day, 6 the optional job, 7 the excluded item.
const staffing = `settings AS (SELECT timezone FROM tenants WHERE id=$1),
  techs AS (SELECT m.id,m.display_name,m.business_unit_id FROM members m WHERE m.tenant_id=$1 AND ${technician} AND ${visibleMember}),
  hours AS (
    SELECT h.member_id,h.weekday,h.local_start,h.local_end,h.timezone FROM dispatch_worker_hours h JOIN techs t ON t.id=h.member_id WHERE h.tenant_id=$1
    UNION ALL SELECT w.member_id,w.iso_weekday,w.local_start,w.local_end,f.timezone FROM booking_work_windows w JOIN techs t ON t.id=w.member_id
    JOIN booking_forms f ON (f.tenant_id,f.id)=(w.tenant_id,w.form_id) WHERE w.tenant_id=$1 AND f.status='published'
      AND NOT EXISTS(SELECT FROM dispatch_worker_hours h WHERE h.tenant_id=$1 AND h.member_id=w.member_id)
  ), bounds AS (SELECT tstzrange($5::date::timestamp AT TIME ZONE timezone,($5::date+1)::timestamp AT TIME ZONE timezone,'[)') span FROM settings),
  shifts AS (
    SELECT h.member_id,range_agg(tstzrange((dt+h.local_start) AT TIME ZONE h.timezone,(dt+h.local_end) AT TIME ZONE h.timezone,'[)')*b.span) spans
    FROM hours h CROSS JOIN bounds b CROSS JOIN generate_series(-1,1) offset_day
    CROSS JOIN LATERAL (SELECT $5::date+offset_day dt) d WHERE extract(isodow FROM dt)=h.weekday GROUP BY h.member_id
  ), assignments AS (
    SELECT DISTINCT a.member_id,s.id,s.kind,s.starts_at,s.ends_at,s.property_id,tstzrange(s.starts_at,s.ends_at,'[)') span
    FROM schedule_items s JOIN schedule_assignments a ON (a.tenant_id,a.schedule_item_id)=(s.tenant_id,s.id)
    CROSS JOIN bounds b WHERE s.tenant_id=$1 AND s.state<>'cancelled' AND s.ends_at>lower(b.span) AND s.starts_at<upper(b.span)
      AND s.id IS DISTINCT FROM $7::uuid
  ), busy AS (SELECT member_id,range_agg(span) spans FROM assignments GROUP BY member_id),
  staff AS (
    SELECT t.*,coalesce(sh.spans,'{}') working,coalesce(sh.spans,'{}')-coalesce(b.spans,'{}') free,
      EXISTS(SELECT FROM hours h WHERE h.member_id=t.id) has_roster,coalesce(b.spans,'{}') booked,
      ARRAY(SELECT reason FROM job_required_skills r LEFT JOIN member_skills s ON (s.tenant_id,s.member_id,s.skill_key)=($1,t.id,r.skill_key)
        CROSS JOIN LATERAL (SELECT CASE WHEN s.id IS NULL THEN 'Missing skill: '||r.skill_key
          WHEN s.proficiency<r.min_proficiency THEN 'Insufficient proficiency: '||r.skill_key
          WHEN r.require_valid_certification AND nullif(trim(s.certification_number),'') IS NULL THEN 'Missing certification: '||r.skill_key
          WHEN r.require_valid_certification AND s.expires_on<$5 THEN 'Expired certification: '||r.skill_key END reason) issue
        WHERE r.tenant_id=$1 AND r.job_id=$6 AND reason IS NOT NULL ORDER BY r.skill_key) reasons
    FROM techs t LEFT JOIN shifts sh ON sh.member_id=t.id LEFT JOIN busy b ON b.member_id=t.id)`;

export async function evaluateCapacityAvailability(
  db: PoolClient,
  c: WorkContext,
  i: {
    businessUnitId: string;
    date: string;
    zoneLabel?: string;
    durationMinutes: number;
    jobId?: string;
  },
) {
  access(c, 'OPS001', tenantTarget(c), 'read', 'capacityBuckets');
  const unit = id(i.businessUnitId),
    duration = i.durationMinutes,
    job = i.jobId && id(i.jobId);
  if (!Number.isInteger(duration) || duration < 1 || duration > 1440)
    bad('Choose a duration of one to 1440 minutes.');
  if (
    job &&
    !(
      await db.query('SELECT FROM jobs WHERE tenant_id=$1 AND id=$2 AND business_unit_id=$3', [
        c.actor.tenantId,
        job,
        unit,
      ])
    ).rowCount
  )
    return lost('Job unavailable in this division.');
  return (
    await db.query(
      `WITH ${staffing}, windows AS (
    SELECT b.*,tstzrange(($5::date+window_start) AT TIME ZONE timezone,($5::date+window_end) AT TIME ZONE timezone,'[)') span
    FROM capacity_buckets b JOIN business_units u ON (u.tenant_id,u.id)=(b.tenant_id,b.business_unit_id) CROSS JOIN settings
    WHERE b.tenant_id=$1 AND b.business_unit_id=$8 AND b.zone_label=$9 AND b.day_of_week=extract(dow FROM $5::date) AND b.active AND u.active
  ), usage AS (
    SELECT w.*,used.jobs,used.minutes,used.unstaffed,crew.free_minutes,crew.slots
    FROM windows w CROSS JOIN LATERAL (
      SELECT count(*)::int jobs,coalesce(sum(mins),0)::int minutes,coalesce(sum(mins) FILTER(WHERE NOT covered),0)::int unstaffed FROM (
        SELECT extract(epoch FROM least(s.ends_at,upper(w.span))-greatest(s.starts_at,lower(w.span)))/60 mins,
          EXISTS(SELECT FROM assignments a WHERE a.id=s.id) covered
        FROM schedule_items s JOIN visits v ON (v.tenant_id,v.schedule_item_id)=(s.tenant_id,s.id)
        JOIN jobs j ON (j.tenant_id,j.id)=(v.tenant_id,v.job_id) WHERE s.tenant_id=$1 AND j.business_unit_id=$8 AND j.dispatch_zone_label=$9
          AND s.state<>'cancelled' AND s.starts_at<upper(w.span) AND s.ends_at>lower(w.span)
      ) visits
    ) used CROSS JOIN LATERAL (
      SELECT coalesce(sum(mins),0)::int free_minutes,coalesce(sum(floor(mins/$10)),0)::int slots FROM (
        SELECT extract(epoch FROM upper(fragment)-lower(fragment))/60 mins FROM staff t
        CROSS JOIN LATERAL unnest(t.free*tstzmultirange(w.span)) fragment WHERE t.business_unit_id=$8 AND cardinality(t.reasons)=0
      ) gaps
    ) crew
  ), remaining AS (
    SELECT *,greatest(0,least(max_minutes-minutes,free_minutes-unstaffed)) available FROM usage
  ) SELECT id "bucketId",window_start::text "windowStart",window_end::text "windowEnd",jobs "bookedJobs",minutes "bookedMinutes",
    greatest(0,least(max_jobs-jobs,slots,available/$10::int)) "availableJobs",available "availableMinutes",
    round(100*greatest(jobs::numeric/max_jobs,minutes::numeric/max_minutes),2)::float8 "utilizationPct",
    jobs<max_jobs AND available>=$10 AND slots>0 bookable FROM remaining ORDER BY window_start`,
      [
        c.actor.tenantId,
        true,
        c.actor.memberId,
        [],
        day(i.date),
        job,
        null,
        unit,
        note(i.zoneLabel, 100) || 'default',
        duration,
      ],
    )
  ).rows;
}

type Point = { latitude: number; longitude: number };
type Candidate = {
  id: string;
  display_name: string;
  matched: boolean;
  reasons: string[];
  issued: number;
  won: number;
  ticket: string | null;
  prior: Point | null;
  destination: Point | null;
  working: number;
  remaining: number;
  has_slot: boolean;
  conflict: boolean;
};
const points = (n: number) => Math.round(n * 100) / 100;

export async function recommendDispatchAssignments(
  db: PoolClient,
  c: WorkContext,
  i: {
    jobId: string;
    visitId?: string;
    targetDay: string;
    windowStart?: string;
    windowEnd?: string;
  },
) {
  const t = c.actor.tenantId,
    job = id(i.jobId),
    date = day(i.targetDay);
  await jobRead(db, c, job);
  const visit =
    i.visitId &&
    (
      await db.query(
        `SELECT s.id,s.duration_minutes,
    to_char(s.starts_at AT TIME ZONE a.timezone,'HH24:MI:SS') local_start
    FROM visits v JOIN schedule_items s ON (s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
    JOIN tenants a ON a.id=v.tenant_id WHERE v.tenant_id=$1 AND v.job_id=$2 AND v.id=$3 AND s.state<>'cancelled'`,
        [t, job, id(i.visitId)],
      )
    ).rows[0];
  if (i.visitId && !visit) return lost('Visit unavailable for this job.');
  const start = i.windowStart ? clock(i.windowStart) : (visit?.local_start ?? null);
  const end = i.windowEnd ? clock(i.windowEnd) : null;
  if (end && (!start || end <= start)) bad('Choose an end after the window start.');
  const filter = await memberFilter(db, c, 'dispatchPro');
  const rows = (
    await db.query<Candidate>(
      `WITH ${staffing}, target AS (
    SELECT j.business_unit_id,j.currency,
      CASE WHEN p.location IS NOT NULL THEN json_build_object('latitude',ST_Y(p.location::geometry),'longitude',ST_X(p.location::geometry)) END destination,
      ($5::date+$8::time) AT TIME ZONE timezone lo,($5::date+$9::time) AT TIME ZONE timezone hi
    FROM jobs j JOIN properties p ON (p.tenant_id,p.id)=(j.tenant_id,j.property_id) CROSS JOIN settings WHERE j.tenant_id=$1 AND j.id=$6
  ), history AS (
    SELECT q.salesperson_id,count(*)::int issued,count(*) FILTER(WHERE q.status IN ('approved','converted') AND
      coalesce(q.approved_at,q.converted_at,q.issued_at)<upper(b.span))::int won,
      round(avg(rev.grand_total_minor) FILTER(WHERE q.status IN ('approved','converted') AND
      coalesce(q.approved_at,q.converted_at,q.issued_at)<upper(b.span)))::text ticket
    FROM quotes q CROSS JOIN target g CROSS JOIN bounds b
    LEFT JOIN LATERAL (SELECT r.grand_total_minor FROM quote_revisions r WHERE r.tenant_id=q.tenant_id AND r.quote_id=q.id
      AND r.created_at<upper(b.span) ORDER BY r.revision DESC LIMIT 1) rev ON true
    WHERE q.tenant_id=$1 AND q.currency=g.currency AND q.issued_at<upper(b.span) AND q.reverted_at IS NULL GROUP BY q.salesperson_id
  ), billed AS (
    SELECT seller,round(avg(net))::text ticket FROM (
      SELECT i.id,coalesce(i.salesperson_id,j.salesperson_id) seller,sum(l.net_minor) net
      FROM invoices i JOIN invoice_lines l ON (l.tenant_id,l.invoice_id)=(i.tenant_id,i.id)
      LEFT JOIN jobs j ON (j.tenant_id,j.id)=(l.tenant_id,l.job_id)
      JOIN journal_entries e ON e.tenant_id=i.tenant_id AND e.id=i.issue_entry_id CROSS JOIN target g
      WHERE i.tenant_id=$1 AND e.posted AND i.currency=g.currency AND e.effective_on<=$5
        AND NOT EXISTS(SELECT FROM journal_entries rev WHERE rev.tenant_id=$1 AND rev.reversal_of=e.id AND rev.posted AND rev.effective_on<=$5)
      GROUP BY i.id,coalesce(i.salesperson_id,j.salesperson_id)
    ) documents GROUP BY seller
  ) SELECT s.id,s.display_name,s.reasons,s.business_unit_id=g.business_unit_id matched,g.destination,coalesce(billed.ticket,h.ticket) ticket,
    coalesce(h.issued,0) issued,coalesce(h.won,0) won,prev.point prior,slot.lo IS NOT NULL has_slot,
    EXISTS(SELECT FROM assignments a WHERE a.member_id=s.id AND g.lo IS NOT NULL AND
      a.span && tstzrange(g.lo,coalesce(g.hi,g.lo+make_interval(mins=>$10)),'[)')) conflict,
    coalesce((SELECT sum(extract(epoch FROM upper(f)-lower(f))/60) FROM unnest(s.working) f),0)::int working,
    coalesce((SELECT sum(extract(epoch FROM upper(f)-lower(f))/60) FROM unnest(s.free) f),0)::int remaining
    FROM staff s CROSS JOIN target g LEFT JOIN history h ON h.salesperson_id=s.id LEFT JOIN billed ON billed.seller=s.id
    LEFT JOIN LATERAL (SELECT coalesce(g.lo,lower(f)) lo FROM unnest(CASE WHEN s.has_roster THEN s.free
      ELSE (SELECT tstzmultirange(span) FROM bounds)-s.booked END) f
      WHERE f @> tstzrange(coalesce(g.lo,lower(f)),coalesce(g.hi,coalesce(g.lo,lower(f))+make_interval(mins=>$10)),'[)')
      ORDER BY lower(f) LIMIT 1) slot ON true
    LEFT JOIN LATERAL (SELECT CASE WHEN p.location IS NOT NULL THEN json_build_object(
      'latitude',ST_Y(p.location::geometry),'longitude',ST_X(p.location::geometry)) END point
      FROM assignments a LEFT JOIN properties p ON p.tenant_id=$1 AND p.id=a.property_id
      WHERE a.member_id=s.id AND a.kind='visit' AND a.ends_at<=coalesce(g.lo,slot.lo)
      ORDER BY a.ends_at DESC,a.id LIMIT 1) prev ON true`,
      [...filter, date, job, visit?.id ?? null, start, end, visit?.duration_minutes ?? 60],
    )
  ).rows;
  const maxTicket = rows.reduce((best, r) => Math.max(best, Number(r.ticket)), 0);
  const routes = new LocalBookingRoutes();
  const results = await Promise.all(
    rows.map(async (r) => {
      const reasons = [...r.reasons];
      if (r.conflict) reasons.push('Conflicting scheduled appointment');
      else if (!r.has_slot) reasons.push('Outside available working hours');
      const drive = r.prior && r.destination ? await routes.seconds(r.prior, r.destination) : null;
      const breakdown = {
        businessUnit: r.matched ? 25 : 0,
        closingRate: r.issued ? points((25 * r.won) / r.issued) : 0,
        averageTicket: maxTicket ? points((15 * Number(r.ticket)) / maxTicket) : 0,
        proximity: drive == null ? 0 : points(20 * Math.max(0, 1 - drive / 3600)),
        workload: r.working ? points((15 * r.remaining) / r.working) : 0,
      };
      return {
        memberId: r.id,
        memberName: r.display_name,
        eligible: !reasons.length,
        reasons,
        breakdown,
        score: reasons.length ? null : points(Object.values(breakdown).reduce((a, b) => a + b, 0)),
        driveMinutes: drive == null ? null : Math.ceil(drive / 60),
        closingRatePct: r.issued ? points((100 * r.won) / r.issued) : null,
        averageTicketMinor: filter[1] ? r.ticket : null,
        remainingMinutes: r.remaining,
      };
    }),
  );
  return results.sort(
    (a, b) =>
      Number(b.eligible) - Number(a.eligible) ||
      (b.score ?? 0) - (a.score ?? 0) ||
      a.memberId.localeCompare(b.memberId),
  );
}

export async function dispatchProChoices(db: PoolClient, c: WorkContext) {
  const filter = await memberFilter(db, c, 'dispatchPro');
  const members = (
    await db.query(
      `SELECT id,display_name name FROM members m WHERE tenant_id=$1 AND ${technician} AND ${visibleMember}
    ORDER BY display_name,id`,
      filter,
    )
  ).rows;
  const jobs = (
    await db.query(
      `SELECT j.id,j.title name FROM jobs j JOIN fsm.job_access a ON (a.tenant_id,a.id)=(j.tenant_id,j.id)
    WHERE j.tenant_id=$1 AND j.status IN ('active','action_required') AND
      ($2 OR a.owner_id=$3 OR ($5 AND $3=ANY(a.member_ids)) OR a.crew_ids && $4::uuid[]) ORDER BY j.title,j.id`,
      [...filter, scope(c, 'dispatchPro') !== 'own'],
    )
  ).rows;
  const visits = (
    await db.query(
      `SELECT v.id,v.job_id AS "jobId",s.id AS "itemId",s.version::int,s.local_day::text AS "day",s.title,
    ARRAY(SELECT a.member_id FROM schedule_assignments a WHERE (a.tenant_id,a.schedule_item_id)=(s.tenant_id,s.id) AND a.source_crew_id IS NULL) AS "directMemberIds"
    FROM visits v JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
    WHERE v.tenant_id=$1 AND v.job_id=ANY($2::uuid[]) AND s.state='open' ORDER BY s.local_day,s.starts_at,v.id`,
      [c.actor.tenantId, jobs.map((j) => j.id)],
    )
  ).rows;
  return { members, jobs, visits };
}
