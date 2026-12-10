import type { PoolClient } from 'pg';
import type { TrustedPolicyContext } from '../../policy/src/index.ts';
import { digest } from './intake-validation.ts';
import {
  dayValue,
  ids,
  uuid,
  deny,
  invalid,
  conflict,
  missing,
  grant,
  target,
  dispatchItem,
  dispatchItemsById,
  dispatchResources,
  withCurrentCrews,
  type DispatchItem
} from './dispatch-read.ts';

export async function executeDispatch<T>(
  db: PoolClient,
  p: TrustedPolicyContext,
  op: string,
  input: { commandId: string },
  work: () => Promise<T>
): Promise<T> {
  const key = uuid(input.commandId),
    hash = digest([op, input]),
    tenant = p.account.id,
    actor = p.principal.memberId;
  const before = await db.query(
    'SELECT member_id,input_digest,result FROM dispatch_commands WHERE tenant_id=$1 AND id=$2',
    [tenant, key]
  );
  if (before.rowCount) {
    const row = before.rows[0];
    if (row.member_id !== actor || !hash.equals(row.input_digest))
      conflict('This command ID was already used.');
    return row.result;
  }
  await db.query('SET CONSTRAINTS worker_reservations_no_overlap DEFERRED');
  const result = await work();
  try {
    await db.query('SET CONSTRAINTS worker_reservations_no_overlap IMMEDIATE');
  } catch (e) {
    if ((e as { code?: string }).code === '23P01') conflict('A team member has overlapping scheduled work.');
    throw e;
  }
  await db.query(
    'INSERT INTO dispatch_commands(tenant_id,id,member_id,operation,input_digest,result) VALUES($1,$2,$3,$4,$5,$6)',
    [tenant, key, actor, op, hash, JSON.stringify(result)]
  );
  await db.query(
    `INSERT INTO audit_events(tenant_id,actor_id,actor_type,event_type,object_type,object_id,safe_diff,request_id)
    VALUES($1,$2,'member',$3,'dispatch',$4,'{}'::jsonb,$4)`,
    [tenant, actor, op, key]
  );
  return result;
}
export async function activeMembers(db: PoolClient, t: string, raw: string[]): Promise<string[]> {
  const list = ids(raw),
    rows = await db.query(
      "SELECT id FROM members WHERE tenant_id=$1 AND state='active' AND id=ANY($2) ORDER BY id FOR SHARE",
      [t, list]
    );
  if (rows.rowCount !== list.length) invalid('Select active team members in this workspace.');
  return list;
}
async function activeCrews(db: PoolClient, t: string, raw: string[]) {
  const list = ids(raw),
    rows = await db.query(
      'SELECT id FROM crews WHERE tenant_id=$1 AND retired_at IS NULL AND id=ANY($2) ORDER BY id FOR SHARE',
      [t, list]
    );
  if (rows.rowCount !== list.length) invalid('Select active crews in this workspace.');
  return list;
}
function duration(value: number) {
  if (!Number.isInteger(value) || value < 1 || value > 10080)
    invalid('Duration must be between one minute and seven days.');
  return value;
}
async function timing(
  db: PoolClient,
  zone: string,
  day: string | null,
  instant: string | null,
  minutes: number
) {
  if (day !== null) dayValue(day);
  duration(minutes);
  if (instant === null) return { day, startsAt: null, endsAt: null };
  if (
    typeof instant !== 'string' ||
    !/T\d\d:\d\d.*(?:Z|[+-]\d\d:\d\d)$/.test(instant) ||
    !Number.isFinite(Date.parse(instant))
  )
    invalid('Supply a start time with its UTC offset.');
  const date = new Date(instant);
  const { rows } = await db.query<{ day: string }>(
    "SELECT to_char($1::timestamptz AT TIME ZONE $2,'YYYY-MM-DD') AS day",
    [date, zone]
  );
  if (day !== rows[0].day) invalid('The start time must fall on the selected day in the item timezone.');
  return {
    day,
    startsAt: date.toISOString(),
    endsAt: new Date(date.valueOf() + minutes * 60000).toISOString()
  };
}
async function replaceWorkers(db: PoolClient, t: string, item: string, workers: string[]) {
  await activeMembers(db, t, workers);
  await db.query(
    'DELETE FROM schedule_assignments WHERE tenant_id=$1 AND schedule_item_id=$2 AND source_crew_id IS NULL AND NOT(member_id=ANY($3))',
    [t, item, workers]
  );
  await db.query(
    'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) SELECT $1,$2,v FROM unnest($3::uuid[]) v ON CONFLICT DO NOTHING',
    [t, item, workers]
  );
}
async function replaceCrews(db: PoolClient, t: string, item: string, crews: string[]) {
  await activeCrews(db, t, crews);
  await db.query(
    'DELETE FROM schedule_assignments WHERE tenant_id=$1 AND schedule_item_id=$2 AND source_crew_id IS NOT NULL',
    [t, item]
  );
  await db.query(
    'DELETE FROM schedule_crews WHERE tenant_id=$1 AND schedule_item_id=$2 AND NOT(crew_id=ANY($3))',
    [t, item, crews]
  );
  await db.query(
    'INSERT INTO schedule_crews(tenant_id,schedule_item_id,crew_id) SELECT $1,$2,v FROM unnest($3::uuid[]) v ON CONFLICT DO NOTHING',
    [t, item, crews]
  );
  await db.query(
    `INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id,source_crew_id)
    SELECT $1,$2,c.member_id,c.crew_id FROM fsm.current_crew_memberships c JOIN members m ON(m.tenant_id,m.id)=(c.tenant_id,c.member_id)
    WHERE c.tenant_id=$1 AND c.crew_id=ANY($3) AND m.state='active' ON CONFLICT DO NOTHING`,
    [t, item, crews]
  );
}
export type Change = {
  itemId: string;
  expectedVersion: number;
  day?: string | null;
  startsAt?: string | null;
  durationMinutes?: number | null;
  memberIds?: string[] | null;
  crewIds?: string[] | null;
  overrideSkillCheck?: boolean;
};
type WithCommand = { commandId: string };
async function change(db: PoolClient, p: TrustedPolicyContext, c: Change) {
  const t = p.account.id,
    item = await dispatchItem(db, p, c.itemId),
    record = target(p, item);
  if (!Number.isInteger(c.expectedVersion) || item.version !== c.expectedVersion)
    conflict('The schedule changed. Refresh before editing.');
  if (item.state !== 'open') conflict('This work is closed.');
  const changingTime = c.day !== undefined || c.startsAt !== undefined || c.durationMinutes !== undefined;
  if (!changingTime && c.memberIds == null && c.crewIds == null)
    invalid('Choose a time or assignment to change.');
  if (changingTime) grant(p, 'OPS038', true, record);
  if (c.memberIds != null) {
    const authorization = grant(p, 'OPS043', true, record);
    if (authorization.scope !== 'all') {
      const allowed =
        authorization.scope === 'crew'
          ? new Set(
              (
                await db.query<{ member_id: string }>(
                  'SELECT member_id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND crew_id=ANY($2)',
                  [t, p.principal.crewIds ?? []]
                )
              ).rows.map((m) => m.member_id)
            )
          : new Set<string>();
      allowed.add(p.principal.memberId!);
      // Unrelated assignees can remain on the item, but a scoped editor cannot add or remove anyone outside their roster.
      const next = new Set(ids(c.memberIds)),
        previous = new Set(item.directMemberIds);
      if (
        [...new Set([...next, ...previous])].some((m) => next.has(m) !== previous.has(m) && !allowed.has(m))
      )
        deny();
    }
  }
  if (c.crewIds != null) {
    grant(p, 'OPS050', true, record);
    if (item.kind !== 'visit') invalid('A named crew can be assigned to visits.');
  }
  if (c.memberIds != null) {
    const members = ids(c.memberIds);
    const projected = { ...item, memberIds: members };
    if (!decideNewScope(p, projected)) deny();
    await replaceWorkers(db, t, item.id, members);
  }
  if (c.crewIds != null) await replaceCrews(db, t, item.id, ids(c.crewIds));
  if (item.jobId && (c.memberIds != null || c.crewIds != null)) {
    const override = c.overrideSkillCheck === true;
    if (override && !['owner', 'admin', 'manager'].includes(p.principal.role ?? '')) deny();
    if (!override) {
      const missing = await db.query(
        `SELECT DISTINCT m.display_name,r.skill_key FROM schedule_assignments a
        JOIN members m ON(m.tenant_id,m.id)=(a.tenant_id,a.member_id)
        JOIN job_required_skills r ON r.tenant_id=a.tenant_id AND r.job_id=$3
        LEFT JOIN member_skills k ON(k.tenant_id,k.member_id,k.skill_key)=(a.tenant_id,a.member_id,r.skill_key)
        WHERE a.tenant_id=$1 AND a.schedule_item_id=$2 AND (k.id IS NULL OR k.proficiency<r.min_proficiency
        OR (r.require_valid_certification AND (nullif(trim(k.certification_number),'') IS NULL OR k.expires_on<coalesce($4::date,current_date))))`,
        [t, item.id, item.jobId, c.day ?? item.day],
      );
      if (missing.rowCount)
        conflict(
          'Missing required skills: ' +
            missing.rows.map((r) => r.display_name + ' (' + r.skill_key + ')').join(', ') +
            '. A dispatcher can override the skill check.',
        );
    }
  }
  let start = c.startsAt === undefined ? item.startsAt : c.startsAt;
  const day = c.day === undefined ? item.day : c.day,
    minutes = c.durationMinutes ?? item.durationMinutes;
  if (c.day !== undefined && c.startsAt === undefined && c.day !== item.day && start) {
    if (!day) start = null;
    else
      start = (
        await db.query<{ v: Date }>(
          `SELECT ($1::date+($2::timestamptz AT TIME ZONE $3)::time) AT TIME ZONE $3 AS v`,
          [dayValue(day), start, item.timezone]
        )
      ).rows[0].v.toISOString();
  }
  const times = await timing(db, item.timezone, day, start, minutes);
  await db.query(
    `UPDATE schedule_items SET local_day=$3,starts_at=$4,ends_at=$5,duration_minutes=$6,version=version+1 WHERE tenant_id=$1 AND id=$2`,
    [t, item.id, times.day, times.startsAt, times.endsAt, minutes]
  );
  await pruneRouteStops(db, t, [item.id]);
  return dispatchItem(db, p, item.id);
}
function decideNewScope(p: TrustedPolicyContext, row: DispatchItem) {
  try {
    grant(p, 'OPS043', true, target(p, row));
    return true;
  } catch {
    return false;
  }
}
export async function pruneRouteStops(db: PoolClient, t: string, itemIds: string[], oncePerItem=false) {
  await db.query(
    `WITH removed AS (DELETE FROM dispatch_stops d USING dispatch_routes r, visits v,schedule_items s
    WHERE d.tenant_id=$1 AND (d.tenant_id,d.route_id)=(r.tenant_id,r.id) AND (d.tenant_id,d.visit_id)=(v.tenant_id,v.id)
      AND (v.tenant_id,v.schedule_item_id)=(s.tenant_id,s.id) AND s.id=ANY($2) AND
      (s.state<>'open' OR s.local_day IS DISTINCT FROM r.route_day OR NOT EXISTS
       (SELECT FROM schedule_assignments a WHERE (a.tenant_id,a.schedule_item_id,a.member_id)=(s.tenant_id,s.id,r.member_id))) RETURNING d.route_id,v.schedule_item_id),
    changes AS (SELECT route_id, count(DISTINCT schedule_item_id) AS items FROM removed GROUP BY route_id)
    UPDATE dispatch_routes r SET calculated_at=NULL,driving_meters=NULL,
      version=r.version+CASE WHEN $3 THEN changes.items ELSE 1 END FROM changes
    WHERE r.tenant_id=$1 AND r.id=changes.route_id`,
    [t, itemIds, oncePerItem]
  );
}
type PushEvent = {member:string;kind:'field_dispatch'|'field_reschedule';visit:string;version:number};
function dispatchEvents(before: DispatchItem[], after: DispatchItem[]): PushEvent[] {
  return after.flatMap((row,i) => {
    const old = before[i];
    const visit = row.visitId;
    if (!visit || row.state !== 'open') return [];
    const moved = row.day !== old.day || row.startsAt !== old.startsAt || row.durationMinutes !== old.durationMinutes;
    return row.memberIds.flatMap(member => {
      const kind = !old.memberIds.includes(member) ? 'field_dispatch' : moved ? 'field_reschedule' : null;
      return kind ? [{member,kind,visit,version:row.version}] : [];
    });
  });
}
export async function notifyDispatch(db: PoolClient, tenant: string, events: PushEvent[]) {
  if (!events.length) return;
  await db.query('SELECT fsm.enqueue_dispatch_events($1,$2)', [tenant,JSON.stringify(events)]);
}
export async function changeSchedule(
  db: PoolClient,
  p: TrustedPolicyContext,
  feature: 'OPS038' | 'OPS042' | 'OPS043' | 'OPS050',
  input: WithCommand & { changes: Change[] }
) {
  if (!Array.isArray(input.changes) || !input.changes.length || input.changes.length > 1000)
    invalid('Choose between 1 and 1,000 distinct work items.');
  const itemIds=input.changes.map(c=>uuid(c.itemId));
  if (new Set(itemIds).size!==itemIds.length) invalid('Choose between 1 and 1,000 distinct work items.');
  const bound = await withCurrentCrews(db, p);
  grant(bound, feature, true);
  // Replayed receipts are available only after checking current access to every item.
  const before=await dispatchItemsById(db,bound,itemIds);
  for (const row of before) grant(bound,feature,true,target(bound,row));
  return executeDispatch(db, bound, feature, input, async () => {
    // Anytime moves need no per-worker reassignment or local-time conversion.
    // Validate the complete set first. The row triggers and deferred reservation check
    // still run and the version predicate catches a concurrent field update.
    const anytime = input.changes.length>1 && input.changes.every((c,i)=>
      c.memberIds==null && c.crewIds==null && c.startsAt==null && before[i].startsAt===null);
    if (anytime) {
      const days:(string|null)[]=[],minutes:number[]=[];
      for (const [i,c] of input.changes.entries()) {
        const row=before[i];
        if (row.version!==c.expectedVersion) conflict('The schedule changed. Refresh before editing.');
        if (row.state!=='open') conflict('This work is closed.');
        if (c.day===undefined && c.startsAt===undefined && c.durationMinutes===undefined)
          invalid('Choose a time or assignment to change.');
        grant(bound,'OPS038',true,target(bound,row));
        const day=c.day===undefined?row.day:c.day;
        days.push(day===null?null:dayValue(day));
        minutes.push(duration(c.durationMinutes??row.durationMinutes));
      }
      const changed=await db.query(`UPDATE schedule_items s SET local_day=u.day,starts_at=NULL,ends_at=NULL,
        duration_minutes=u.minutes,version=s.version+1
        FROM unnest($2::uuid[],$3::bigint[],$4::date[],$5::int[]) AS u(id,revision,day,minutes)
        WHERE s.tenant_id=$1 AND s.id=u.id AND s.version=u.revision AND s.state='open'`,
        [p.account.id,itemIds,before.map(r=>r.version),days,minutes]);
      if (changed.rowCount!==itemIds.length) conflict('The schedule changed. Refresh before editing.');
      await pruneRouteStops(db,p.account.id,itemIds,true);
      const after = await dispatchItemsById(db,bound,itemIds);
      await notifyDispatch(db,p.account.id,dispatchEvents(before,after));
      return after;
    }
    const rows: DispatchItem[] = [];
    for (const c of input.changes) rows.push(await change(db, bound, c));
    await notifyDispatch(db,p.account.id,dispatchEvents(before,rows));
    return rows;
  });
}
export type Create = WithCommand & {
  kind: string;
  title: string;
  day: string | null;
  startsAt?: string | null;
  durationMinutes: number;
  timezone: string;
  propertyId?: string | null;
  memberIds?: string[] | null;
};
export async function createCalendarItem(db: PoolClient, p: TrustedPolicyContext, i: Create) {
  if (!['task', 'event', 'reminder'].includes(i.kind) || !i.title?.trim() || i.title.length > 300)
    invalid('Choose a calendar item type and title.');
  const members = ids(i.memberIds ?? []);
  const bound = await withCurrentCrews(db, p);
  const to = { id: uuid(i.commandId), ownerId: p.principal.memberId!, memberIds: members, crewIds: [] };
  const scope = grant(bound, 'OPS038', true, target(bound, to)).scope;
  if (scope !== 'all' && members.some((id) => id !== p.principal.memberId)) deny();
  if (members.length) grant(bound, 'OPS043', true, target(bound, to));
  return executeDispatch(db, p, 'calendar.create', i, async () => {
    const t = p.account.id;
    if (!(await db.query('SELECT FROM pg_timezone_names WHERE name=$1', [i.timezone])).rowCount)
      invalid('Select a valid timezone.');
    if (
      i.propertyId &&
      !(
        await db.query('SELECT FROM properties WHERE tenant_id=$1 AND id=$2 AND merged_into IS NULL', [
          t,
          uuid(i.propertyId)
        ])
      ).rowCount
    )
      missing();
    const times = await timing(db, i.timezone, i.day ?? null, i.startsAt ?? null, i.durationMinutes);
    const row = await db.query<{ id: string }>(
      `INSERT INTO schedule_items(tenant_id,kind,title,property_id,local_day,starts_at,ends_at,duration_minutes,tzid,state,created_by)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'open',$10) RETURNING id`,
      [
        t,
        i.kind,
        i.title.trim(),
        i.propertyId ?? null,
        times.day,
        times.startsAt,
        times.endsAt,
        i.durationMinutes,
        i.timezone,
        p.principal.memberId
      ]
    );
    await replaceWorkers(db, t, row.rows[0].id, members);
    return dispatchItem(db, p, row.rows[0].id);
  });
}
export async function saveDispatchCrew(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: WithCommand & { name: string; crewId?: string | null }
) {
  grant(p, 'OPS050', true);
  const t = p.account.id,
    name = i.name?.trim();
  if (!name || name.length > 100) invalid('Use a crew name of up to 100 characters.');
  return executeDispatch(db, p, 'crew.save', i, async () => {
    const row = i.crewId
      ? await db.query<{ id: string }>(
          'UPDATE crews SET name=$3 WHERE tenant_id=$1 AND id=$2 AND retired_at IS NULL RETURNING id',
          [t, uuid(i.crewId), name]
        )
      : await db.query<{ id: string }>('INSERT INTO crews(tenant_id,name) VALUES($1,$2) RETURNING id', [
          t,
          name
        ]);
    if (!row.rowCount) missing();
    return (await dispatchResources(db, p)).crews.find((c) => c.id === row.rows[0].id)!;
  });
}
export async function moveCrewMember(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: WithCommand & { memberId: string; crewId?: string | null }
) {
  grant(p, 'OPS051', true);
  const t = p.account.id,
    member = uuid(i.memberId),
    next = i.crewId ? uuid(i.crewId) : null;
  return executeDispatch(db, p, 'crew.moveMember', i, async () => {
    await activeMembers(db, t, [member]);
    if (next) await activeCrews(db, t, [next]);
    const current =
      (
        await db.query<{ crew_id: string }>(
          'SELECT crew_id FROM crew_memberships WHERE tenant_id=$1 AND member_id=$2 AND left_at IS NULL FOR UPDATE',
          [t, member]
        )
      ).rows[0]?.crew_id ?? null;
    if (current === next) return dispatchResources(db, p);
    const now = (await db.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now;
    if (current)
      await db.query(
        'UPDATE crew_memberships SET left_at=$3 WHERE tenant_id=$1 AND member_id=$2 AND left_at IS NULL',
        [t, member, now]
      );
    if (next)
      await db.query(
        'INSERT INTO crew_memberships(tenant_id,crew_id,member_id,joined_at) VALUES($1,$2,$3,$4)',
        [t, next, member, now]
      );
    const rows = await db.query<{ id:string; crew_id:string; visit:string; version:number; assigned:boolean }>(
      `SELECT s.id,c.crew_id,v.id visit,(s.version+1)::int version,EXISTS (
          SELECT FROM schedule_assignments a WHERE (a.tenant_id,a.schedule_item_id,a.member_id)=(s.tenant_id,s.id,$4)
        ) assigned FROM schedule_items s JOIN visits v ON (v.tenant_id,v.schedule_item_id)=(s.tenant_id,s.id)
        JOIN schedule_crews c ON(c.tenant_id,c.schedule_item_id)=(s.tenant_id,s.id)
      WHERE s.tenant_id=$1 AND s.state='open' AND s.kind='visit' AND c.crew_id=ANY($2::uuid[])
      AND (s.local_day IS NULL OR CASE WHEN s.starts_at IS NOT NULL THEN s.starts_at>=$3 ELSE s.local_day>=($3::timestamptz AT TIME ZONE s.tzid)::date END)
      ORDER BY s.id,c.crew_id FOR UPDATE OF s`,
      [t, [current, next].filter(Boolean), now, member]
    );
    const events: PushEvent[] = [];
    for (const row of rows.rows) {
      if (row.crew_id === current)
        await db.query(
          'DELETE FROM schedule_assignments WHERE tenant_id=$1 AND schedule_item_id=$2 AND member_id=$3 AND source_crew_id=$4',
          [t, row.id, member, current]
        );
      else
        await db.query(
          'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id,source_crew_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
          [t, row.id, member, next]
        );
      if (row.crew_id === next && !row.assigned)
        events.push({member,kind:'field_dispatch',visit:row.visit,version:row.version});
    }
    await db.query('UPDATE schedule_items SET version=version+1 WHERE tenant_id=$1 AND id=ANY($2)', [
      t,
      rows.rows.map((r) => r.id)
    ]);
    await pruneRouteStops(
      db,
      t,
      rows.rows.map((row) => row.id)
    );
    await notifyDispatch(db,t,events);
    return dispatchResources(db, p);
  });
}
