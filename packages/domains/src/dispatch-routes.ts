import type { PoolClient } from 'pg';
import type { TrustedPolicyContext } from '../../policy/src/index.ts';
import { dispatchRouter, routeOrder } from './dispatch-routing.ts';
import { digest } from './intake-validation.ts';
import type { BookingPoint } from './booking-routing.ts';
import { activeMembers, executeDispatch, pruneRouteStops } from './dispatch-commands.ts';
import {
  dispatchResources,
  conflict,
  invalid,
  deny,
  dayValue,
  days,
  uuid,
  grant,
  namedDispatchGrant
} from './dispatch-read.ts';
type RouteStop = {
  visitId: string;
  itemId: string;
  position: number;
  pin: 'first' | 'last' | null;
  distanceMeters: number | null;
};
export interface DispatchRoute {
  memberId: string;
  day: string;
  stops: RouteStop[];
}
type Row = {
  memberId: string;
  day: string;
  visitId: string;
  itemId: string;
  propertyId: string | null;
  minutes: number;
  movable: boolean;
  version: number;
  lat: number | null;
  lon: number | null;
  pin: 'first' | 'last' | null;
  distanceMeters: number | null;
};
function project(rows: Row[], memberId: string, day: string): DispatchRoute {
  return {
    memberId,
    day,
    stops: rows.map((v, i) => ({
      visitId: v.visitId,
      itemId: v.itemId,
      position: i + 1,
      pin: v.pin,
      distanceMeters: v.distanceMeters
    }))
  };
}
async function routeRows(db: PoolClient, t: string, members: string[], from: string, to: string) {
  return (
    await db.query<Row>(
      `SELECT DISTINCT a.member_id AS "memberId",to_char(s.local_day,'YYYY-MM-DD') AS day,v.id AS "visitId",s.id AS "itemId",s.property_id AS "propertyId",s.version::int,s.duration_minutes minutes,
    (v.pattern_id IS NULL AND NOT EXISTS(SELECT FROM schedule_crews sc WHERE(sc.tenant_id,sc.schedule_item_id)=(s.tenant_id,s.id))
     AND NOT EXISTS(SELECT FROM schedule_assignments other WHERE(other.tenant_id,other.schedule_item_id)=(s.tenant_id,s.id) AND other.member_id<>a.member_id)) movable,
    ST_Y(p.location::geometry) lat,ST_X(p.location::geometry) lon,d.pin,d.distance_from_previous_m AS "distanceMeters",d.position
    FROM schedule_assignments a JOIN schedule_items s ON(s.tenant_id,s.id)=(a.tenant_id,a.schedule_item_id)
    JOIN visits v ON (v.tenant_id,v.schedule_item_id)=(s.tenant_id,s.id) LEFT JOIN properties p ON(p.tenant_id,p.id)=(s.tenant_id,s.property_id)
    LEFT JOIN dispatch_routes r ON(r.tenant_id,r.member_id,r.route_day)=(a.tenant_id,a.member_id,s.local_day)
    LEFT JOIN dispatch_stops d ON(d.tenant_id,d.route_id,d.visit_id)=(r.tenant_id,r.id,v.id)
    WHERE a.tenant_id=$1 AND a.member_id=ANY($2) AND s.local_day BETWEEN $3 AND $4 AND s.state='open' AND s.starts_at IS NULL
    ORDER BY "memberId",day,d.position NULLS LAST,"itemId"`,
      [t, members, from, to],
    )
  ).rows;
}
function groups(rows: Row[]) {
  const map = new Map<string, Row[]>();
  for (const row of rows) {
    const key = row.memberId + '/' + row.day;
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push(row);
  }
  return [...map.values()];
}
export async function dispatchRoutes(
  db: PoolClient,
  p: TrustedPolicyContext,
  input: { fromDay: string; toDay: string; memberId?: string | null }
) {
  days(input.fromDay, input.toDay);
  const allowed = (await dispatchResources(db, p)).members.map((m) => m.id),
    member = input.memberId ? uuid(input.memberId) : null;
  if (member && !allowed.includes(member)) deny();
  return groups(
    await routeRows(db, p.account.id, member ? [member] : allowed, input.fromDay, input.toDay)
  ).map((group) => project(group, group[0].memberId, group[0].day));
}
function allowed(p: TrustedPolicyContext, feature: string) {
  if (!['admin', 'owner'].includes(p.principal.role ?? '')) deny();
  grant(p, feature, true);
}
async function persist(db: PoolClient, t: string, rows: Row[], calculated: boolean, returnMeters = 0) {
  const { memberId, day } = rows[0];
  const r = (
    await db.query<{ id: string }>(
      `INSERT INTO dispatch_routes(tenant_id,member_id,route_day,calculated_at,driving_meters)
    VALUES($1,$2,$3,CASE WHEN $4 THEN now() END,$5) ON CONFLICT(tenant_id,member_id,route_day) DO UPDATE
    SET version=dispatch_routes.version+1,calculated_at=EXCLUDED.calculated_at,driving_meters=EXCLUDED.driving_meters RETURNING id`,
      [
        t,
        memberId,
        day,
        calculated,
        calculated ? rows.reduce((s, v) => s + (v.distanceMeters ?? 0), returnMeters) : null,
      ],
    )
  ).rows[0].id;
  await db.query('DELETE FROM dispatch_stops WHERE tenant_id=$1 AND route_id=$2 AND visit_id=ANY($3)', [
    t,
    r,
    rows.map((row) => row.visitId),
  ]);
  // Preserve positions of any existing fixed appointments and completed stops.
  const reserved = new Set(
    (
      await db.query<{ position: number }>(
        'SELECT position FROM dispatch_stops WHERE tenant_id=$1 AND route_id=$2',
        [t, r],
      )
    ).rows.map((row) => row.position),
  );
  let position = 0;
  const stops = project(rows, memberId, day).stops.map((stop) => {
    do {
      position++;
    } while (reserved.has(position));
    return { ...stop, position };
  });
  await db.query(
    `INSERT INTO dispatch_stops(tenant_id,route_id,visit_id,position,pin,distance_from_previous_m)
    SELECT $1,$2,x."visitId"::uuid,x.position,x.pin,x."distanceMeters" FROM jsonb_to_recordset($3::jsonb)
    AS x("visitId" text,position int,pin text,"distanceMeters" int)`,
    [t, r, JSON.stringify(stops)],
  );
}
export async function pinRouteEndpoint(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { commandId: string; memberId: string; day: string; visitId: string; pin: 'first' | 'last' | null }
) {
  allowed(p, 'OPS048');
  const t = p.account.id,
    day = dayValue(i.day),
    m = uuid(i.memberId),
    visit = uuid(i.visitId);
  if (i.pin !== null && !['first', 'last'].includes(i.pin))
    invalid('Choose first or last as the pinned endpoint.');
  return executeDispatch(db, p, 'dispatch.pin', i, async () => {
    await activeMembers(db, t, [m]);
    const rows = await routeRows(db, t, [m], day, day),
      stop = rows.find((s) => s.visitId === visit);
    if (!stop) invalid('Pin an assigned anytime visit from the selected route.');
    for (const row of rows) {
      if (i.pin && row.pin === i.pin) row.pin = null;
      row.distanceMeters = null;
    }
    stop.pin = i.pin;
    const order = rows.filter((r) => r.pin === null);
    const first = rows.find((r) => r.pin === 'first'),
      last = rows.find((r) => r.pin === 'last');
    if (first) order.unshift(first);
    if (last) order.push(last);
    await persist(db, t, order, false);
    return project(order, m, day);
  });
}
function checkedPoint(p: BookingPoint) {
  if (
    !Number.isFinite(p.latitude) ||
    Math.abs(p.latitude) > 90 ||
    !Number.isFinite(p.longitude) ||
    Math.abs(p.longitude) > 180
  )
    invalid('Choose valid depot coordinates.');
  return p;
}
export async function routeDepot(db: PoolClient, p: TrustedPolicyContext) {
  allowed(p, 'OPS047');
  return (
    (
      await db.query(
        `SELECT route_depot_address address,ST_Y(route_depot::geometry) latitude,
    ST_X(route_depot::geometry) longitude FROM tenants WHERE id=$1 AND route_depot IS NOT NULL`,
        [p.account.id]
      )
    ).rows[0] ?? null
  );
}
export async function setRouteDepot(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { commandId: string; address: string; point: BookingPoint },
) {
  allowed(p, 'OPS047');
  const point = checkedPoint(i.point);
  if (!i.address.trim() || i.address.length > 500) invalid('Enter a depot address.');
  return executeDispatch(db, p, 'dispatch.depot', i, async () => {
    await db.query(
      'UPDATE tenants SET route_depot=ST_SetSRID(ST_MakePoint($2,$3),4326)::geography,route_depot_address=$4 WHERE id=$1',
      [p.account.id, point.longitude, point.latitude, i.address.trim()],
    );
    return true;
  });
}
async function balanceDays(db: PoolClient, p: TrustedPolicyContext, commandId: string, rows: Row[], from: string, count: number) {
  const t = p.account.id;
  const days = Array.from({ length: count }, (_, i) =>
    new Date(Date.parse(from) + i * 86400000).toISOString().slice(0, 10),
  );
  for (const member of new Set(rows.map((r) => r.memberId))) {
    const work = rows.filter((r) => r.memberId === member);
    const loads = days.map((day) => ({ day, rows: work.filter((r) => r.day === day) }));
    // Respect explicit dispatch hours, published booking hours and blocked calendar time.
    const available = (await db.query<{day: string; slots: number[]}>(
      `WITH hours AS (
         SELECT weekday,local_start,local_end,timezone FROM dispatch_worker_hours WHERE tenant_id=$1 AND member_id=$2
         UNION ALL SELECT w.iso_weekday,w.local_start,w.local_end,f.timezone FROM booking_work_windows w
         JOIN booking_forms f ON (f.tenant_id,f.id)=(w.tenant_id,w.form_id)
         WHERE w.tenant_id=$1 AND w.member_id=$2 AND f.status='published'
         AND NOT EXISTS (SELECT FROM dispatch_worker_hours WHERE tenant_id=$1 AND member_id=$2)
       ), shifts AS (
         SELECT d, tstzrange((d+h.local_start) AT TIME ZONE h.timezone,(d+h.local_end) AT TIME ZONE h.timezone,'[)') span
         FROM unnest($3::date[]) d JOIN hours h ON extract(isodow FROM d)=h.weekday
         UNION ALL SELECT d,tstzrange(d::timestamp AT TIME ZONE timezone,(d+1)::timestamp AT TIME ZONE timezone,'[)')
         FROM tenants,unnest($3::date[]) d WHERE id=$1 AND NOT EXISTS (SELECT FROM hours)
       ), free AS (
         SELECT d,range_agg(span) - coalesce((SELECT range_agg(tstzrange(s.starts_at,s.ends_at,'[)'))
           FROM schedule_assignments a JOIN schedule_items s ON (s.tenant_id,s.id)=(a.tenant_id,a.schedule_item_id)
           WHERE a.tenant_id=$1 AND a.member_id=$2 AND s.state='open' AND s.starts_at IS NOT NULL),'{}') spans
         FROM shifts GROUP BY d
       ) SELECT d::text AS day,array_agg(floor(extract(epoch FROM upper(r)-lower(r))/60)::int ORDER BY lower(r)) slots
         FROM free,unnest(spans) r WHERE extract(epoch FROM upper(r)-lower(r))>=60 GROUP BY d`, [t,member,days],
    )).rows;
    const slots = new Map(available.map((a) => [a.day, [...a.slots]]));
    const consumeSlot = (daySlots: number[], minutes: number) => {
      let best = -1;
      for (let i = 0; i < daySlots.length; i++) {
        if (daySlots[i] >= minutes && (best < 0 || daySlots[i] < daySlots[best])) best = i;
      }
      if (best < 0) return false;
      daySlots[best] -= minutes;
      return true;
    };
    // Subtract anytime visits already assigned on each day before moving additional stops there.
    for (const load of loads) {
      const daySlots = slots.get(load.day);
      if (!daySlots) continue;
      for (const existing of [...load.rows].sort((a, b) => b.minutes - a.minutes)) {
        if (!consumeSlot(daySlots, existing.minutes) && daySlots.length) {
          let largest = 0;
          for (let i = 1; i < daySlots.length; i++) if (daySlots[i] > daySlots[largest]) largest = i;
          daySlots[largest] = Math.max(0, daySlots[largest] - existing.minutes);
        }
      }
    }
    function nextMove() {
      const ordered = loads.toSorted((a,b) => a.rows.length-b.rows.length);
      for (const light of ordered) {
        const daySlots = slots.get(light.day) ?? [];
        const maxSlot = daySlots.reduce((m, s) => (s > m ? s : m), 0);
        if (maxSlot <= 0) continue;
        for (const heavy of [...ordered].reverse()) {
          if (heavy.rows.length <= light.rows.length + 1) break;
          const stop = heavy.rows.findLast(r => r.movable && !r.pin && r.minutes <= maxSlot);
          if (stop) return {stop,heavy,light};
        }
      }
    }
    for (let move = nextMove(); move; move = nextMove()) {
      const {stop,heavy,light} = move;
      heavy.rows.splice(heavy.rows.indexOf(stop), 1);
      const changed = await db.query(
        `UPDATE schedule_items SET local_day=$3,version=version+1 WHERE tenant_id=$1 AND id=$2
        AND version=$4 AND local_day=$5 AND state='open' AND starts_at IS NULL`,
        [t, stop.itemId, light.day, stop.version, stop.day],
      );
      if (!changed.rowCount) conflict('A visit changed during optimization.');
      // Updating local_day/version above fires service_recalculate_after_schedule in the same transaction.
      await db.query(`INSERT INTO audit_events(tenant_id,actor_id,actor_type,event_type,object_type,object_id,safe_diff,request_id)
        VALUES($1,$2,'member','visit.rescheduled','visit',$3,$4,$5)`,
        [t,p.principal.memberId,stop.visitId,{fromDay:stop.day,toDay:light.day},commandId]);
      stop.version++;
      await pruneRouteStops(db, t, [stop.itemId]);
      stop.day = light.day;
      light.rows.push(stop);
      const daySlots = slots.get(light.day);
      if (daySlots) consumeSlot(daySlots, stop.minutes);
    }
  }
}
export async function optimizeAnytimeRoutes(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: {
    commandId: string;
    memberId?: string | null;
    fromDay: string;
    days: number;
    rebalanceDays?: boolean;
    startPoint?: BookingPoint;
    endPoint?: BookingPoint;
  },
) {
  allowed(p, 'OPS047');
  const from = dayValue(i.fromDay);
  if (!Number.isInteger(i.days) || i.days < 1 || i.days > 7)
    invalid('Optimize one to seven consecutive days.');
  const until = new Date(Date.parse(from) + (i.days - 1) * 86400000).toISOString().slice(0, 10);
  return executeDispatch(db, p, 'dispatch.optimize', i, async () => {
    const t = p.account.id,
      router = dispatchRouter();
    const members = i.memberId
      ? await activeMembers(db, t, [uuid(i.memberId)])
      : (await dispatchResources(db, p)).members.map((m) => m.id);
    const routes: DispatchRoute[] = [];
    const depot = (
      await db.query(
        'SELECT ST_Y(route_depot::geometry) latitude,ST_X(route_depot::geometry) longitude FROM tenants WHERE id=$1',
        [t],
      )
    ).rows[0];
    const home = depot?.latitude != null ? depot : undefined;
    const start = i.startPoint ? checkedPoint(i.startPoint) : home,
      end = i.endPoint ? checkedPoint(i.endPoint) : home;
    const candidates = await routeRows(db, t, members, from, until);
    if (i.days > 1 && i.rebalanceDays) await balanceDays(db, p, i.commandId, candidates, from, i.days);
    for (const group of groups(candidates)) {
      const points = group.map((r) => {
        if (r.lat === null || r.lon === null)
          conflict('Set a map pin for each route stop before optimizing.');
        return { latitude: r.lat, longitude: r.lon };
      });
      const first = group.findIndex((r) => r.pin === 'first'),
        last = group.findIndex((r) => r.pin === 'last');
      const startIndex = start ? points.push(start) - 1 : null,
        endIndex = end ? points.push(end) - 1 : null;
      const { meters, seconds } = await router.metrics(points);
      const stopCount = group.length;
      const order = routeOrder(
        seconds.slice(0, stopCount).map((row) => row.slice(0, stopCount)),
        first < 0 ? null : first,
        last < 0 ? null : last,
        {
          start: startIndex === null ? undefined : seconds[startIndex].slice(0, stopCount),
          end: endIndex === null ? undefined : seconds.slice(0, stopCount).map((row) => row[endIndex]),
        },
      );
      const rows = order.map((index, n) => {
        const previous = n ? order[n - 1] : startIndex;
        return { ...group[index], distanceMeters: previous === null ? 0 : meters[previous][index] };
      });
      await persist(
        db,
        t,
        rows,
        true,
        endIndex === null ? 0 : (meters[order[order.length - 1]][endIndex] ?? 0),
      );
      routes.push(project(rows, rows[0].memberId, rows[0].day));
    }
    return routes;
  });
}

async function masterStops(db: PoolClient, t: string, m: string) {
  return (
    await db.query<{ propertyId: string; position: number; address: string }>(
      `SELECT r.property_id AS "propertyId",r.position,concat_ws(', ',p.address_line,p.city,p.region,p.postal_code) AS address
    FROM master_route_properties r JOIN properties p ON(p.tenant_id,p.id)=(r.tenant_id,r.property_id)
    WHERE r.tenant_id=$1 AND r.member_id=$2 ORDER BY r.position`,
      [t, m]
    )
  ).rows;
}
export async function masterRoute(db: PoolClient, p: TrustedPolicyContext, memberId: string) {
  const m = uuid(memberId),
    t = p.account.id;
  if (!['owner', 'admin'].includes(p.principal.role ?? '')) deny();
  namedDispatchGrant(p, 'masterRoute', 'OPS049', false, { tenantId: t, id: m, memberIds: [m] });
  const stops = await masterStops(db, t, m);
  return { memberId: m, revision: digest(stops.map((s) => s.propertyId)).toString('hex'), stops };
}
export async function saveMasterRoute(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { commandId: string; memberId: string; expectedRevision: string; propertyIds: string[] }
) {
  const m = uuid(i.memberId),
    t = p.account.id;
  allowed(p, 'OPS049');
  if (!Array.isArray(i.propertyIds) || i.propertyIds.length > 10000)
    invalid('Supply up to 10,000 ordered properties.');
  const properties = i.propertyIds.map(uuid);
  if (new Set(properties).size !== properties.length)
    invalid('Include each property once in the master route.');
  return executeDispatch(db, p, 'dispatch.master.save', i, async () => {
    await activeMembers(db, t, [m]);
    const current = await masterRoute(db, p, m);
    if (current.revision !== i.expectedRevision)
      conflict('The master route changed. Refresh the property order.');
    const rows = await db.query(
      'SELECT id FROM properties WHERE tenant_id=$1 AND id=ANY($2) AND merged_into IS NULL',
      [t, properties]
    );
    if (rows.rowCount !== properties.length) invalid('Select current properties in this account.');
    await db.query('DELETE FROM master_route_properties WHERE tenant_id=$1 AND member_id=$2', [t, m]);
    await db.query(
      `INSERT INTO master_route_properties(tenant_id,member_id,property_id,position)
      SELECT $1,$2,x.id,x.position FROM unnest($3::uuid[]) WITH ORDINALITY AS x(id,position)`,
      [t, m, properties]
    );
    return masterRoute(db, p, m);
  });
}

export async function replanRemainingStops(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { commandId: string; memberId: string; day: string }
) {
  const t = p.account.id,
    m = uuid(i.memberId),
    day = dayValue(i.day);
  allowed(p, 'OPS049');
  return executeDispatch(db, p, 'dispatch.master.replan', i, async () => {
    await activeMembers(db, t, [m]);
    const master = await masterStops(db, t, m),
      priorities = new Map(master.map((s) => [s.propertyId, s.position]));
    if (!priorities.size) conflict('Save a property order for this team member before replanning.');
    // Cancelled or detached appointments leave the plan; completed visits retain their saved stop positions.
    await db.query(
      `WITH removed AS(DELETE FROM dispatch_stops d USING dispatch_routes r,visits v,schedule_items s
      WHERE (d.tenant_id,d.route_id)=(r.tenant_id,r.id) AND r.tenant_id=$1 AND r.member_id=$2 AND r.route_day=$3
      AND(v.tenant_id,v.id)=(d.tenant_id,d.visit_id) AND (s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id) AND s.state<>'completed'
      AND (s.state='cancelled' OR s.local_day IS DISTINCT FROM r.route_day OR NOT EXISTS(
        SELECT FROM schedule_assignments a WHERE (a.tenant_id,a.schedule_item_id,a.member_id)=(s.tenant_id,s.id,r.member_id))) RETURNING d.route_id)
      UPDATE dispatch_routes SET version=version+1,calculated_at=NULL,driving_meters=NULL WHERE tenant_id=$1 AND id IN(SELECT route_id FROM removed)`,
      [t, m, day]
    );
    const rows = await routeRows(db, t, [m], day, day);
    const rank = (r: Row) =>
      r.pin === 'first'
        ? -1
        : r.pin === 'last'
          ? Infinity
          : ((r.propertyId ? priorities.get(r.propertyId) : null) ?? Number.MAX_SAFE_INTEGER);
    const ordered = rows.sort((a, b) => rank(a) - rank(b)).map((r) => ({ ...r, distanceMeters: null }));
    if (ordered.length) await persist(db, t, ordered, false);
    return project(ordered, m, day);
  });
}

export async function masterRouteProperties(
  db: PoolClient,
  p: TrustedPolicyContext,
  search: string,
  limit = 30
) {
  if (!['admin', 'owner'].includes(p.principal.role ?? '')) deny();
  namedDispatchGrant(p, 'masterRoute', 'OPS049', false, {
    tenantId: p.account.id,
    id: p.account.id,
    collection: true
  });
  if (
    typeof search !== 'string' ||
    search.length > 150 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    invalid('Choose a search up to 150 characters and a limit from 1 to 100.');
  return (
    await db.query<{ propertyId: string; address: string }>(
      `SELECT p.id AS "propertyId",concat_ws(', ',p.address_line,p.city,p.region,p.postal_code) AS address
   FROM properties p JOIN clients c ON(c.tenant_id,c.id)=(p.tenant_id,p.client_id) WHERE p.tenant_id=$1 AND p.merged_into IS NULL AND p.archived_at IS NULL AND c.archived_at IS NULL
   AND strpos(lower(concat_ws(' ',p.address_line,p.city,p.postal_code,p.label,c.display_name)),lower($2))>0 ORDER BY lower(p.address_line),p.id LIMIT $3`,
      [p.account.id, search.trim(), limit],
    )
  ).rows;
}
