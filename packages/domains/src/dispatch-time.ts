import type { PoolClient } from 'pg';
import type { TrustedPolicyContext } from '../../policy/src/index.ts';
import { configuredBookingRoutes, type BookingPoint } from './booking-routing.ts';
import { activeMembers, executeDispatch } from './dispatch-commands.ts';
import {
  dayValue,
  dispatchResources,
  dispatchItem,
  namedDispatchGrant,
  ids,
  uuid,
  invalid,
  deny,
  missing,
  grant,
  DispatchError
} from './dispatch-read.ts';
type Window = { weekday: number; start: string; end: string };
function clock(value: string) {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) invalid('Use a local time in HH:mm format.');
  return value;
}
export async function setDispatchHours(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { commandId: string; memberId: string; timezone: string; windows: Window[] }
) {
  namedDispatchGrant(p, 'setDispatchHours', 'OPS124', true, { tenantId: p.account.id, id: uuid(i.memberId) });
  if (!['admin', 'owner'].includes(p.principal.role ?? '')) deny();
  const t = p.account.id,
    m = uuid(i.memberId);
  if (!Array.isArray(i.windows) || i.windows.length > 56)
    invalid('Supply up to eight work windows per weekday.');
  for (const w of i.windows)
    if (!Number.isInteger(w.weekday) || w.weekday < 1 || w.weekday > 7 || clock(w.end) <= clock(w.start))
      invalid('Supply a valid weekly work window.');
  const sorted = [...i.windows].sort((a, b) => a.weekday - b.weekday || a.start.localeCompare(b.start));
  if (sorted.some((w, n) => n > 0 && sorted[n - 1].weekday === w.weekday && sorted[n - 1].end > w.start))
    invalid('Working windows cannot overlap.');
  return executeDispatch(db, p, 'dispatch.hours', i, async () => {
    await activeMembers(db, t, [m]);
    if (!(await db.query('SELECT FROM pg_timezone_names WHERE name=$1', [i.timezone])).rowCount)
      invalid('Select a valid timezone.');
    await db.query('DELETE FROM dispatch_worker_hours WHERE tenant_id=$1 AND member_id=$2', [t, m]);
    for (const w of sorted)
      await db.query(
        'INSERT INTO dispatch_worker_hours(tenant_id,member_id,weekday,local_start,local_end,timezone) VALUES($1,$2,$3,$4,$5,$6)',
        [t, m, w.weekday, w.start, w.end, i.timezone]
      );
    return true;
  });
}
export interface FindInput {
  date: string;
  memberIds: string[];
  propertyId: string;
  durationMinutes: number;
  earliest?: string | null;
  latest?: string | null;
  excludeItemId?: string | null;
}
type Block = {
  member: string;
  start: Date;
  end: Date;
  lat: number | null;
  lon: number | null;
  property: string | null;
};
export async function findTeamTime(db: PoolClient, p: TrustedPolicyContext, i: FindInput) {
  grant(p, 'OPS046', false);
  const t = p.account.id,
    members = ids(i.memberIds),
    date = dayValue(i.date);
  if (
    !members.length ||
    !Number.isInteger(i.durationMinutes) ||
    i.durationMinutes < 1 ||
    i.durationMinutes > 1440
  )
    invalid('Select workers and a duration of one minute to 24 hours.');
  const earliest = clock(i.earliest ?? '00:00'),
    latest = clock(i.latest ?? '23:59');
  if (earliest >= latest) invalid('The end of the search must follow its start.');
  const visible = (await dispatchResources(db, p)).members.map((m) => m.id);
  if (members.some((id) => !visible.includes(id))) deny();
  const property = await db.query<BookingPoint>(
    `SELECT ST_Y(location::geometry) latitude,ST_X(location::geometry) longitude FROM properties
    WHERE tenant_id=$1 AND id=$2 AND merged_into IS NULL AND location IS NOT NULL`,
    [t, uuid(i.propertyId)]
  );
  if (!property.rowCount) missing();
  const destination = property.rows[0];
  const exclude = i.excludeItemId ? uuid(i.excludeItemId) : null;
  if (exclude) {
    const item = await dispatchItem(db, p, exclude);
    if (!item.canEdit) deny();
  }
  const { rows: candidates } = await db.query<{ start: Date; end: Date }>(
    `WITH hours AS (
    SELECT w.member_id,w.weekday,w.local_start,w.local_end,w.timezone FROM dispatch_worker_hours w WHERE w.tenant_id=$1 AND w.member_id=ANY($2)
    UNION ALL SELECT w.member_id,w.iso_weekday,w.local_start,w.local_end,f.timezone FROM booking_work_windows w
      JOIN booking_forms f ON(f.tenant_id,f.id)=(w.tenant_id,w.form_id) WHERE w.tenant_id=$1 AND w.member_id=ANY($2) AND f.status='published'
      AND NOT EXISTS(SELECT FROM dispatch_worker_hours h WHERE h.tenant_id=w.tenant_id AND h.member_id=w.member_id)
   ), ticks AS(SELECT s AS start,s+make_interval(mins=>$6) AS "end" FROM tenants t CROSS JOIN LATERAL
    generate_series(($3::date+$4::time) AT TIME ZONE t.timezone,($3::date+$5::time) AT TIME ZONE t.timezone,interval '15 minutes') s
    WHERE t.id=$1 AND s>=statement_timestamp() AND s+make_interval(mins=>$6)<=($3::date+$5::time) AT TIME ZONE t.timezone)
    SELECT start,"end" FROM ticks WHERE NOT EXISTS (SELECT FROM unnest($2::uuid[]) m WHERE NOT EXISTS(
      SELECT FROM hours h WHERE h.member_id=m AND extract(isodow FROM start AT TIME ZONE h.timezone)=h.weekday
        AND (start AT TIME ZONE h.timezone)::date=("end" AT TIME ZONE h.timezone)::date
        AND (start AT TIME ZONE h.timezone)::time>=h.local_start AND ("end" AT TIME ZONE h.timezone)::time<=h.local_end))
      AND NOT EXISTS(SELECT FROM worker_reservations r WHERE r.tenant_id=$1 AND r.member_id=ANY($2) AND r.schedule_item_id IS DISTINCT FROM $7
        AND r.reserved && tstzrange(start,"end",'[)')) ORDER BY start`,
    [t, members, date, earliest, latest, i.durationMinutes, exclude]
  );
  if (!candidates.length) return [];
  const { rows: blocks } = await db.query<Block>(
    `SELECT r.member_id AS member,lower(r.reserved) AS start,upper(r.reserved) AS "end",i.property_id AS property,
    ST_Y(loc.location::geometry) AS lat,ST_X(loc.location::geometry) AS lon FROM worker_reservations r JOIN schedule_items i ON(i.tenant_id,i.id)=(r.tenant_id,r.schedule_item_id)
    LEFT JOIN properties loc ON(loc.tenant_id,loc.id)=(i.tenant_id,i.property_id) WHERE r.tenant_id=$1 AND r.member_id=ANY($2) AND r.schedule_item_id IS DISTINCT FROM $3
    AND r.reserved && tstzrange($4::timestamptz-interval '2 days',$5::timestamptz+interval '2 days','[)') ORDER BY lower(r.reserved)`,
    [t, members, exclude, candidates[0].start, candidates.at(-1)!.end]
  );
  const cache = new Map<string, number | null>(),
    router = configuredBookingRoutes();
  async function travel(block: Block | undefined, incoming: boolean) {
    if (!block?.property) return 0;
    if (block.lat === null || block.lon === null) return null;
    const key = (incoming ? 'from/' : 'to/') + block.property;
    if (cache.has(key)) return cache.get(key)!;
    const neighbor = { latitude: block.lat, longitude: block.lon };
    try {
      const seconds = await router.seconds(
        incoming ? neighbor : destination,
        incoming ? destination : neighbor
      );
      cache.set(key, seconds);
      return seconds;
    } catch {
      throw new DispatchError('UNAVAILABLE', 'Driving time estimates could not be verified.');
    }
  }
  const suggestions: { startsAt: string; endsAt: string; travelSeconds: number }[] = [];
  for (const slot of candidates) {
    let total = 0,
      feasible = true;
    for (const m of members) {
      const own = blocks.filter((b) => b.member === m);
      const prev = own.findLast((b) => b.end <= slot.start),
        next = own.find((b) => b.start >= slot.end);
      const incoming = await travel(prev, true),
        outgoing = await travel(next, false);
      if (
        incoming === null ||
        outgoing === null ||
        (prev && +prev.end + incoming * 1000 > +slot.start) ||
        (next && +slot.end + outgoing * 1000 > +next.start)
      ) {
        feasible = false;
        break;
      }
      total += incoming + outgoing;
    }
    if (feasible)
      suggestions.push({
        startsAt: slot.start.toISOString(),
        endsAt: slot.end.toISOString(),
        travelSeconds: total
      });
  }
  return suggestions.sort(
    (a, b) => a.travelSeconds - b.travelSeconds || a.startsAt.localeCompare(b.startsAt)
  );
}
