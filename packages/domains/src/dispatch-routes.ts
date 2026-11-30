import type { PoolClient } from 'pg';
import type { TrustedPolicyContext } from '../../policy/src/index.ts';
import { dispatchRouter, routeOrder } from './dispatch-routing.ts';
import { digest } from './intake-validation.ts';
import { activeMembers, executeDispatch } from './dispatch-commands.ts';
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
      `SELECT DISTINCT a.member_id AS "memberId",to_char(s.local_day,'YYYY-MM-DD') AS day,v.id AS "visitId",s.id AS "itemId",s.property_id AS "propertyId",
    ST_Y(p.location::geometry) lat,ST_X(p.location::geometry) lon,d.pin,d.distance_from_previous_m AS "distanceMeters",d.position
    FROM schedule_assignments a JOIN schedule_items s ON(s.tenant_id,s.id)=(a.tenant_id,a.schedule_item_id)
    JOIN visits v ON (v.tenant_id,v.schedule_item_id)=(s.tenant_id,s.id) LEFT JOIN properties p ON(p.tenant_id,p.id)=(s.tenant_id,s.property_id)
    LEFT JOIN dispatch_routes r ON(r.tenant_id,r.member_id,r.route_day)=(a.tenant_id,a.member_id,s.local_day)
    LEFT JOIN dispatch_stops d ON(d.tenant_id,d.route_id,d.visit_id)=(r.tenant_id,r.id,v.id)
    WHERE a.tenant_id=$1 AND a.member_id=ANY($2) AND s.local_day BETWEEN $3 AND $4 AND s.state='open' AND s.starts_at IS NULL
    ORDER BY "memberId",day,d.position NULLS LAST,"itemId"`,
      [t, members, from, to]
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
async function persist(db: PoolClient, t: string, rows: Row[], calculated: boolean) {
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
        calculated ? rows.reduce((s, v) => s + (v.distanceMeters ?? 0), 0) : null
      ]
    )
  ).rows[0].id;
  await db.query('DELETE FROM dispatch_stops WHERE tenant_id=$1 AND route_id=$2 AND visit_id=ANY($3)', [
    t,
    r,
    rows.map((row) => row.visitId)
  ]);
  // Preserve positions of any existing fixed appointments and completed stops.
  const reserved = new Set(
    (
      await db.query<{ position: number }>(
        'SELECT position FROM dispatch_stops WHERE tenant_id=$1 AND route_id=$2',
        [t, r]
      )
    ).rows.map((row) => row.position)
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
    [t, r, JSON.stringify(stops)]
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
export async function optimizeAnytimeRoutes(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { commandId: string; memberId?: string | null; fromDay: string; days: number }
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
    for (const group of groups(await routeRows(db, t, members, from, until))) {
      const matrix = await router.distances(
        group.map((r) => {
          if (r.lat === null || r.lon === null)
            conflict('Set a map pin for each route stop before optimizing.');
          return { latitude: r.lat, longitude: r.lon };
        })
      );
      const first = group.findIndex((s) => s.pin === 'first'),
        last = group.findIndex((s) => s.pin === 'last');
      const order = routeOrder(matrix, first < 0 ? null : first, last < 0 ? null : last);
      const rows = order.map((index, i) => ({
        ...group[index],
        distanceMeters: i ? matrix[order[i - 1]][index] : 0
      }));
      await persist(db, t, rows, true);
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
   FROM properties p JOIN clients c ON(c.tenant_id,c.id)=(p.tenant_id,p.client_id) WHERE p.tenant_id=$1 AND p.merged_into IS NULL AND c.archived_at IS NULL
   AND strpos(lower(concat_ws(' ',p.address_line,p.city,p.postal_code,p.label,c.display_name)),lower($2))>0 ORDER BY lower(p.address_line),p.id LIMIT $3`,
      [p.account.id, search.trim(), limit]
    )
  ).rows;
}
