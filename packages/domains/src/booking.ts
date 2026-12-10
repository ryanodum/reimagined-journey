import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { configuredBookingRoutes } from './booking-routing.ts';
import { notifyDispatch } from './dispatch-commands.ts';
import type { BookingPoint, BookingRoutes } from './booking-routing.ts';

export class BookingError extends Error {
  code: 'INVALID_INPUT' | 'FORBIDDEN' | 'NOT_FOUND' | 'CONFLICT' | 'OUTSIDE_AREA' | 'NO_AVAILABILITY';
  constructor(code: BookingError['code'], message: string) {
    super(message);
    this.code = code;
  }
}
function invalid(message: string): never {
  throw new BookingError('INVALID_INPUT', message);
}
const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function id(value: unknown): string {
  if (typeof value !== 'string' || !uuidRe.test(value)) invalid('Invalid identifier');
  return value.toLowerCase();
}
function validatePoint(p: BookingPoint) {
  if (
    !Number.isFinite(p.latitude) ||
    Math.abs(p.latitude) > 90 ||
    !Number.isFinite(p.longitude) ||
    Math.abs(p.longitude) > 180
  )
    invalid('Valid location coordinates are required');
}
function day(value: string): string {
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString().slice(0, 10) !== value
  )
    invalid('Invalid local calendar day');
  return value;
}
function instant(value: string): string {
  if (
    typeof value !== 'string' ||
    !/T\d{2}:\d{2}.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    invalid('Use a timestamp with an explicit UTC offset');
  return new Date(value).toISOString();
}
async function command<T>(
  db: PoolClient,
  tenant: string,
  key: string,
  input: unknown[],
  apply: () => Promise<T>
): Promise<T> {
  const digest = createHash('sha256').update(JSON.stringify(input)).digest();
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [tenant + '/' + id(key)]);
  const previous = (
    await db.query<{ input_digest: Buffer; result: T }>(
      'SELECT input_digest,result FROM booking_commands WHERE tenant_id=$1 AND id=$2',
      [tenant, key]
    )
  ).rows[0];
  if (previous) {
    if (!previous.input_digest.equals(digest))
      throw new BookingError('CONFLICT', 'Booking command ID reused with different inputs');
    return previous.result;
  }
  const result = await apply();
  await db.query('INSERT INTO booking_commands(tenant_id,id,input_digest,result) VALUES($1,$2,$3,$4)', [
    tenant,
    key,
    digest,
    JSON.stringify(result)
  ]);
  return result;
}
interface Form {
  id: string;
  booking_type: 'request' | 'assessment' | 'service';
  approval_required: boolean;
  areaOk: boolean;
  timezone: string;
  assessment_duration_minutes: number;
  version: number;
}
type BookingAddress = BookingPoint & { postalCode?: string | null };
async function formAt(db: PoolClient, tenant: string, formId: string, p: BookingAddress): Promise<Form> {
  validatePoint(p);
  const form = (
    await db.query<Form>(
      `SELECT id,booking_type,approval_required,timezone,assessment_duration_minutes,version,
    ((service_area IS NULL OR ST_Covers(service_area,ST_SetSRID(ST_MakePoint($3,$4),4326)))
      AND (coalesce(cardinality(allowed_postal_codes),0)=0 OR coalesce($5::text=ANY(allowed_postal_codes),false))) AS "areaOk"
    FROM booking_forms WHERE tenant_id=$1 AND tenant_id=fsm.tenant_id() AND id=$2 AND status='published'`,
      [tenant, id(formId), p.longitude, p.latitude, p.postalCode?.trim().toUpperCase() ?? null]
    )
  ).rows[0];
  if (!form) throw new BookingError('NOT_FOUND', 'Booking form unavailable');
  return form;
}
export async function bookingAreaEligibility(
  db: PoolClient,
  tenant: string,
  input: BookingAddress & { formId: string }
): Promise<boolean> {
  return (await formAt(db, tenant, input.formId, input)).areaOk;
}
export interface ServiceChoice {
  serviceId: string;
  quantity: number;
}
export interface SlotInput extends BookingAddress {
  formId: string;
  fromDay: string;
  days: number;
  firstAvailableDay?: boolean;
  services: ServiceChoice[];
  memberId?: string;
}
export interface BookingSlot {
  startsAt: string;
  endsAt: string;
  memberId: string;
  travelSeconds: number | null;
}
interface Candidate {
  starts: Date;
  ends: Date;
  member: string;
  beforePoint: BookingPoint | null;
  afterPoint: BookingPoint | null;
  beforeGap: number | null;
  afterGap: number | null;
}
const liveFormServiceSource = `booking_form_services link
 JOIN services s ON (s.tenant_id,s.id)=(link.tenant_id,link.service_id) AND s.published
 JOIN catalog_items item ON (item.tenant_id,item.id)=(s.tenant_id,s.catalog_item_id) AND item.archived_at IS NULL`;

// Publish-time prices, quantities and ordering remain authoritative while a service is offered.
export const visibleFormServiceSnapshot = `coalesce((SELECT jsonb_agg(snap.line ORDER BY snap.position)
 FROM ${liveFormServiceSource}
 JOIN jsonb_array_elements(v.definition->'services') WITH ORDINALITY snap(line,position) ON snap.line->>'id'=s.id::text
 WHERE link.tenant_id=f.tenant_id AND link.form_id=f.id),'[]'::jsonb)`;

export async function lockSelectedFormServices(db: PoolClient, tenant: string, formId: string, selected: string[]) {
  if (!selected.length) return;
  const rows = await db.query(`SELECT s.id FROM ${liveFormServiceSource}
    WHERE link.tenant_id=$1 AND link.form_id=$2 AND s.id=ANY($3::uuid[])
    ORDER BY s.id FOR SHARE OF s,item`, [tenant, formId, selected]);
  if (rows.rowCount !== selected.length) invalid('A selected service is no longer available. Choose another service.');
}

async function serviceDuration(
  db: PoolClient,
  tenant: string,
  form: Form,
  choices: ServiceChoice[]
): Promise<number> {
  if (!Array.isArray(choices) || choices.length > 100) invalid('Select up to 100 services');
  if (!choices.length) {
    if (form.booking_type === 'service') invalid('Choose a service');
    return form.assessment_duration_minutes;
  }
  const ids = choices.map((s) => id(s.serviceId));
  if (new Set(ids).size !== ids.length) invalid('Duplicate service');
  const rows = await db.query<{ id: string; duration_minutes: number; quantity_allowed: boolean }>(
    `SELECT s.id,coalesce((snap.line->>'durationMinutes')::int,s.duration_minutes) AS duration_minutes,
      coalesce((snap.line->>'quantityAllowed')::boolean,s.quantity_allowed) AS quantity_allowed
    FROM ${liveFormServiceSource}
    JOIN booking_forms b ON (b.tenant_id,b.id)=(link.tenant_id,link.form_id)
    JOIN booking_form_versions v ON (v.tenant_id,v.form_id,v.version)=(b.tenant_id,b.id,b.version)
    LEFT JOIN LATERAL(SELECT x AS line FROM jsonb_array_elements(v.definition->'services') x WHERE x->>'id'=s.id::text LIMIT 1) snap ON true
    WHERE link.tenant_id=$1 AND link.form_id=$2 AND s.id=ANY($3::uuid[])`,
    [tenant, form.id, ids]
  );
  if (rows.rows.length !== ids.length) invalid('A selected service is unavailable');
  let total = 0;
  for (const [index, choice] of choices.entries()) {
    const svc = rows.rows.find((row) => row.id === ids[index])!;
    if (
      !Number.isSafeInteger(choice.quantity) ||
      choice.quantity < 1 ||
      choice.quantity > 2147483647 ||
      (!svc.quantity_allowed && choice.quantity !== 1)
    )
      invalid('Invalid service quantity');
    total += choice.quantity * svc.duration_minutes;
  }
  return form.booking_type === 'assessment' ? form.assessment_duration_minutes : total;
}

const candidateSql = `
WITH form AS (
  SELECT timezone, slot_interval_minutes, lead_minutes,
    coalesce(nullif(current_setting('fsm.booking_as_of',true),'')::timestamptz, statement_timestamp()) AS as_of
  FROM booking_forms WHERE tenant_id=$1 AND id=$2 AND status='published'
),
work AS MATERIALIZED (
  SELECT ($3::date + offset_day) AS d, w.member_id, w.local_start, w.local_end,
    bool_and(extract(second FROM w.local_start)=0 AND extract(second FROM w.local_end)=0)
      OVER (PARTITION BY offset_day,w.member_id) AS whole_minutes
  FROM generate_series(0,$4::int-1) offset_day
  JOIN booking_work_windows w ON w.tenant_id=$1 AND w.form_id=$2
    AND w.iso_weekday=extract(isodow FROM ($3::date + offset_day))
  JOIN members m ON (m.tenant_id,m.id)=(w.tenant_id,w.member_id)
  WHERE m.state='active' AND ($6::uuid IS NULL OR m.id=$6)
),
days AS (
  SELECT d, d::timestamp AT TIME ZONE f.timezone AS midnight,
    (d+1)::timestamp AT TIME ZONE f.timezone AS next_midnight
  FROM (SELECT DISTINCT d FROM work) dates CROSS JOIN form f
),
ticks AS MATERIALIZED (
  SELECT days.d, days.midnight, tick, (tick AT TIME ZONE f.timezone)::time AS local_time
  FROM days CROSS JOIN form f
  CROSS JOIN LATERAL generate_series(midnight,next_midnight-interval '1 minute',interval '1 minute') tick
),
clocks AS (
  -- Every real minute must correspond to the same elapsed wall minute. Folds,
  -- gaps and midnight transitions keep the original minute-based calculation.
  SELECT d, midnight, count(*)=1440 AND
    bool_and(local_time = time '00:00' + (tick-midnight)) AS regular
  FROM ticks GROUP BY d,midnight
),
work_ranges AS MATERIALIZED (
  SELECT w.member_id,w.d,tstzrange(c.midnight+(w.local_start-time '00:00'),
    c.midnight+(w.local_end-time '00:00'),'[)') AS span
  FROM work w JOIN clocks c USING(d) WHERE c.regular AND w.whole_minutes
),
working_time AS (
  SELECT member_id,d,range_agg(span) AS coverage FROM work_ranges GROUP BY member_id,d
),
on_grid AS (
  SELECT DISTINCT w.member_id,w.d,tick FROM work_ranges w CROSS JOIN form f
  CROSS JOIN LATERAL generate_series(lower(span),upper(span)-interval '1 minute',
    make_interval(mins=>f.slot_interval_minutes)) tick
  WHERE $7::timestamptz IS NULL OR tick=$7
),
available_minutes AS (
  SELECT w.d,w.member_id,t.tick,bool_or(mod(extract(epoch FROM (t.local_time-w.local_start))::bigint,
    f.slot_interval_minutes*60::bigint)=0) AS on_grid
  FROM work w JOIN clocks c USING(d) JOIN ticks t ON t.d=w.d CROSS JOIN form f
  WHERE NOT (c.regular AND w.whole_minutes) AND t.local_time>=w.local_start AND t.local_time<w.local_end
  GROUP BY w.d,w.member_id,t.tick
),
islands AS (
  SELECT *,tick-row_number() OVER (PARTITION BY d,member_id ORDER BY tick)*interval '1 minute' AS island
  FROM available_minutes
),
windows AS (
  SELECT *,max(tick) OVER (PARTITION BY d,member_id,island)+interval '1 minute' AS last_end FROM islands
),
available AS (
  -- Adjacent/overlapping shifts may cover a single visit. Each original window
  -- retains its own slot grid, and duplicate starts are returned only once.
  SELECT g.member_id,g.d,g.tick FROM on_grid g JOIN working_time w USING(member_id,d)
  WHERE coverage @> tstzrange(g.tick,g.tick+make_interval(mins=>$5),'[)')
  UNION ALL
  SELECT member_id,d,tick FROM windows WHERE on_grid AND tick+make_interval(mins=>$5)<=last_end
),
reserved_time AS MATERIALIZED (
  -- A reservation on an adjacent dispatch day can still overlap a candidate.
  -- Select by actual instants, independently of the local-day route grouping.
  SELECT r.member_id,range_agg(r.reserved) AS occupied
  FROM worker_reservations r
  JOIN (SELECT DISTINCT member_id FROM work) m USING(member_id)
  CROSS JOIN (SELECT tstzrange(min(midnight),max(next_midnight),'[)') AS horizon
              FROM days HAVING count(*)>0) h
  WHERE r.tenant_id=$1 AND r.reserved && h.horizon
  GROUP BY r.member_id
),
slots AS (
  SELECT w.member_id AS member,w.tick AS starts,w.tick+make_interval(mins=>$5) AS ends,w.d
  FROM available w CROSS JOIN form f LEFT JOIN reserved_time busy ON busy.member_id=w.member_id
  WHERE w.tick>=f.as_of+make_interval(mins=>f.lead_minutes) AND ($7::timestamptz IS NULL OR w.tick=$7)
    AND (busy.occupied IS NULL OR NOT busy.occupied && tstzrange(w.tick,w.tick+make_interval(mins=>$5),'[)'))
),
stops AS (
  SELECT i.local_day AS d,r.member_id,lower(r.reserved) AS starts,upper(r.reserved) AS ends,
    CASE WHEN p.location IS NOT NULL THEN
      json_build_object('latitude',ST_Y(p.location::geometry),'longitude',ST_X(p.location::geometry)) END AS point
  FROM schedule_items i
  -- Each dated item is looked up once, regardless of how many workers are offered.
  -- The correlated lookup uses the reservation index by tenant/item. Its boundary
  -- avoids scanning historical reservations when a small form has sparse openings.
  JOIN LATERAL (
    SELECT member_id,reserved FROM worker_reservations r
    WHERE (r.tenant_id,r.schedule_item_id)=(i.tenant_id,i.id)
      AND ($6::uuid IS NULL OR r.member_id=$6)
      AND r.member_id=ANY(ARRAY(SELECT DISTINCT member_id FROM work))
    OFFSET 0
  ) r ON true
  LEFT JOIN properties p ON (p.tenant_id,p.id)=(i.tenant_id,i.property_id)
  WHERE i.tenant_id=$1 AND i.local_day >= $3::date AND i.local_day < $3::date+$4::int
    AND i.local_day IN (SELECT d FROM days)
),
ordered_stops AS (
  SELECT *,row_number() OVER route AS position,
    lead(starts) OVER route AS next_start, lead(point) OVER route AS next_point
  FROM stops WINDOW route AS (PARTITION BY d,member_id ORDER BY starts)
),
gaps AS (
  -- The reservation exclusion constraint makes these gaps disjoint per worker.
  -- A day without stops produces null neighbors through the final left join.
  SELECT d,member_id,ends AS before_end,point AS before_point,next_start AS after_start,next_point AS after_point
  FROM ordered_stops
  UNION ALL
  SELECT d,member_id,NULL,NULL,starts,point FROM ordered_stops WHERE position=1
)
SELECT s.starts,s.ends,s.member,g.before_point AS "beforePoint",g.after_point AS "afterPoint",
  extract(epoch FROM s.starts-g.before_end)::float8 AS "beforeGap",
  extract(epoch FROM g.after_start-s.ends)::float8 AS "afterGap"
FROM slots s LEFT JOIN gaps g ON (g.d,g.member_id)=(s.d,s.member)
  AND (g.before_end IS NULL OR g.before_end<=s.starts) AND (g.after_start IS NULL OR g.after_start>=s.ends)
ORDER BY s.starts,s.member`;

async function candidates(
  db: PoolClient,
  tenant: string,
  form: Form,
  p: BookingPoint,
  localDay: string,
  days: number,
  minutes: number,
  member: string | undefined,
  exact: string | null,
  routes: BookingRoutes
): Promise<BookingSlot[]> {
  if (!form.areaOk)
    throw new BookingError('OUTSIDE_AREA', 'This address is outside the service area; contact the business');
  if (!Number.isInteger(days) || days < 1 || days > 31) invalid('Search one to 31 local days per page');
  if (minutes > 2147483647) return [];
  const { rows } = await db.query<Candidate>(candidateSql, [
    tenant,
    form.id,
    day(localDay),
    days,
    minutes,
    member ? id(member) : null,
    exact
  ]);
  const legs = new Map<string, { from: BookingPoint; to: BookingPoint }>();
  const key = (a: BookingPoint, b: BookingPoint) =>
    [a.latitude, a.longitude, b.latitude, b.longitude].join(',');
  for (const row of rows) {
    if (row.beforePoint) legs.set(key(row.beforePoint, p), { from: row.beforePoint, to: p });
    if (row.afterPoint) legs.set(key(p, row.afterPoint), { from: p, to: row.afterPoint });
  }
  const distances = new Map<string, number | null>();
  const pending = [...legs];
  for (let i = 0; i < pending.length; i += 8) {
    await Promise.all(
      pending.slice(i, i + 8).map(async ([k, { from, to }]) => {
        const seconds = await routes.seconds(from, to);
        if (seconds !== null && (!Number.isFinite(seconds) || seconds < 0))
          throw new Error('Invalid driving duration from provider');
        distances.set(k, seconds);
      })
    );
  }
  const options: BookingSlot[] = [];
  for (const row of rows) {
    const before = row.beforePoint ? distances.get(key(row.beforePoint, p)) : undefined;
    const after = row.afterPoint ? distances.get(key(p, row.afterPoint)) : undefined;
    if (
      before === null ||
      after === null ||
      (before ?? 0) > (row.beforeGap ?? Infinity) ||
      (after ?? 0) > (row.afterGap ?? Infinity)
    )
      continue;
    options.push({
      startsAt: row.starts.toISOString(),
      endsAt: row.ends.toISOString(),
      memberId: row.member,
      travelSeconds: before === undefined && after === undefined ? null : (before ?? 0) + (after ?? 0)
    });
  }
  return options.sort(
    (a, b) =>
      (a.travelSeconds ?? Infinity) - (b.travelSeconds ?? Infinity) ||
      a.startsAt.localeCompare(b.startsAt) ||
      a.memberId.localeCompare(b.memberId)
  );
}
/** Customers choose an appointment time. Only the transaction that books it assigns a worker. */
export async function customerBookingSlots(db: PoolClient, tenant: string, input: SlotInput) {
  const candidates = await bookingSlots(db, tenant, { ...input, memberId: undefined });
  const seen = new Set<string>();
  return candidates.flatMap(({ startsAt, endsAt, travelSeconds }) => {
    if (seen.has(startsAt)) return [];
    seen.add(startsAt);
    return [{ startsAt, endsAt, travelSeconds }];
  });
}

export async function bookingSlots(
  db: PoolClient,
  tenant: string,
  input: SlotInput,
  routes: BookingRoutes = configuredBookingRoutes()
): Promise<BookingSlot[]> {
  const form = await formAt(db, tenant, input.formId, input);
  const duration = await serviceDuration(db, tenant, form, input.services);
  if (input.firstAvailableDay) {
    if (!Number.isInteger(input.days) || input.days < 1 || input.days > 31)
      invalid('Search one to 31 local days per page');
    const cursor = new Date(day(input.fromDay) + 'T00:00:00Z');
    const localDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: form.timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    });
    for (let offset = 0; offset < input.days;) {
      // A fallible/live provider must still see all the legs in each original batch.
      const batch = routes.infallibleCoordinateEstimate && offset === 0 ? 1 : 7 - (offset % 7);
      const days = Math.min(batch, input.days - offset);
      const options = await candidates(
        db,
        tenant,
        form,
        input,
        cursor.toISOString().slice(0, 10),
        days,
        duration,
        input.memberId,
        null,
        routes
      );
      if (options.length) {
        const earliest = options.reduce((first, option) =>
          first.startsAt < option.startsAt ? first : option
        );
        const firstDay = localDate.format(new Date(earliest.startsAt));
        return options.filter((option) => localDate.format(new Date(option.startsAt)) === firstDay);
      }
      offset += days;
      cursor.setUTCDate(cursor.getUTCDate() + days);
    }
    return [];
  }
  return candidates(
    db,
    tenant,
    form,
    input,
    input.fromDay,
    input.days,
    duration,
    input.memberId,
    null,
    routes
  );
}

export interface BookableService {
  id: string;
  name: string;
  unitPriceMinor: string;
  currency: string;
  durationMinutes: number;
  quantityAllowed: boolean;
  published: boolean;
}
export interface ServiceInput {
  commandId: string;
  serviceId?: string;
  name: string;
  description?: string;
  unitPriceMinor: string;
  durationMinutes: number;
  quantityAllowed: boolean;
  published: boolean;
}
const serviceProjection = `s.id,c.name,c.unit_price_minor::text AS "unitPriceMinor",c.currency,s.duration_minutes AS "durationMinutes",
 s.quantity_allowed AS "quantityAllowed",s.published`;
export async function listBookableServices(
  db: PoolClient,
  tenant: string,
  formId?: string
): Promise<BookableService[]> {
  return (
    await db.query<BookableService>(
      `SELECT ${serviceProjection} FROM services s
    JOIN catalog_items c ON (c.tenant_id,c.id)=(s.tenant_id,s.catalog_item_id) WHERE s.tenant_id=$1 AND c.archived_at IS NULL
      AND ($2::uuid IS NULL OR (s.published AND EXISTS(SELECT FROM booking_form_services x JOIN booking_forms f
       ON (f.tenant_id,f.id)=(x.tenant_id,x.form_id) WHERE x.tenant_id=s.tenant_id AND x.service_id=s.id AND x.form_id=$2 AND f.status='published')))
    ORDER BY s.slot`,
      [tenant, formId ? id(formId) : null]
    )
  ).rows;
}
export async function setBookableService(
  db: PoolClient,
  tenant: string,
  input: ServiceInput
): Promise<BookableService> {
  if (
    typeof input.name !== 'string' ||
    !input.name.trim() ||
    typeof input.unitPriceMinor !== 'string' ||
    !/^\d{1,18}$/.test(input.unitPriceMinor) ||
    !Number.isInteger(input.durationMinutes) ||
    input.durationMinutes < 15 ||
    input.durationMinutes > 720 ||
    typeof input.quantityAllowed !== 'boolean' ||
    typeof input.published !== 'boolean'
  )
    invalid('Invalid service details');
  const serviceId = input.serviceId ? id(input.serviceId) : null;
  return command(
    db,
    tenant,
    input.commandId,
    [
      'service',
      serviceId,
      input.name.trim(),
      input.description ?? null,
      input.unitPriceMinor,
      input.durationMinutes,
      input.quantityAllowed,
      input.published
    ],
    async () => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [tenant + '/bookable-services']);
      let resultId = serviceId;
      if (serviceId) {
        const original = (
          await db.query<{ catalog_item_id: string }>(
            'SELECT catalog_item_id FROM services WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
            [tenant, serviceId]
          )
        ).rows[0];
        if (!original) throw new BookingError('NOT_FOUND', 'Service not found');
        await db.query(
          `UPDATE catalog_items SET name=$3,description=$4,unit_price_minor=$5,revision=revision+1,
            markup_rate=CASE WHEN unit_price_minor<>$5 THEN NULL ELSE markup_rate END
           WHERE tenant_id=$1 AND id=$2 AND (name,description,unit_price_minor)
             IS DISTINCT FROM ($3::text,$4::text,$5::bigint)`,
          [
            tenant,
            original.catalog_item_id,
            input.name.trim(),
            input.description ?? null,
            input.unitPriceMinor
          ]
        );
        await db.query(
          'UPDATE services SET duration_minutes=$3,quantity_allowed=$4,published=$5 WHERE tenant_id=$1 AND id=$2',
          [tenant, serviceId, input.durationMinutes, input.quantityAllowed, input.published]
        );
      } else {
        const slot = (
          await db.query<{ n: number }>(
            `SELECT n FROM generate_series(1,100) n
        WHERE NOT EXISTS(SELECT FROM services WHERE tenant_id=$1 AND slot=n) ORDER BY n LIMIT 1`,
            [tenant]
          )
        ).rows[0];
        if (!slot) throw new BookingError('CONFLICT', 'The account already has 100 bookable services');
        const catalog = (
          await db.query<{ id: string }>(
            `INSERT INTO catalog_items(tenant_id,kind,name,description,currency,unit_cost_minor,unit_price_minor)
        SELECT id,'service',$2,$3,currency,0,$4 FROM tenants WHERE id=$1 RETURNING id`,
            [tenant, input.name.trim(), input.description ?? null, input.unitPriceMinor]
          )
        ).rows[0]!;
        resultId = (
          await db.query<{ id: string }>(
            `INSERT INTO services(tenant_id,catalog_item_id,slot,duration_minutes,quantity_allowed,published)
        VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
            [tenant, catalog.id, slot.n, input.durationMinutes, input.quantityAllowed, input.published]
          )
        ).rows[0]!.id;
      }
      return (await listBookableServices(db, tenant)).find((s) => s.id === resultId)!;
    }
  );
}

export interface BookingCommand {
  requestId: string;
  startsAt: string;
  commandId: string;
  memberId?: string;
  formId?: string;
}
export interface BookingResult {
  requestId: string;
  status: string;
  jobId: string | null;
  visitId: string | null;
  assessmentId: string | null;
  scheduleItemId: string | null;
  startsAt: string | null;
  endsAt: string | null;
  timezone: string | null;
}
interface RequestRecord {
  id: string;
  client_id: string;
  property_id: string | null;
  form_id: string | null;
  form_version: number | null;
  status: string;
  summary: string;
  postalCode: string | null;
  latitude: number | null;
  longitude: number | null;
}
async function readRequest(
  db: PoolClient,
  tenant: string,
  requestId: string,
  lock: boolean
): Promise<RequestRecord> {
  const row = (
    await db.query<RequestRecord>(
      `SELECT r.id,r.client_id,r.property_id,r.form_id,r.form_version,r.status,r.summary,
    p.postal_code AS "postalCode",ST_Y(p.location::geometry) AS latitude,ST_X(p.location::geometry) AS longitude
    FROM requests r LEFT JOIN properties p ON (p.tenant_id,p.id)=(r.tenant_id,r.property_id)
    WHERE r.tenant_id=$1 AND r.id=$2 ${lock ? 'FOR UPDATE OF r' : ''}`,
      [tenant, id(requestId)]
    )
  ).rows[0];
  if (!row) throw new BookingError('NOT_FOUND', 'Request not found');
  return row;
}
async function requestDuration(db: PoolClient, tenant: string, requestId: string) {
  return (
    await db.query<{ minutes: string | null; currenciesOk: boolean; serviceIds: string[] }>(
      `SELECT sum(r.quantity::bigint*r.unit_duration_minutes)::text AS minutes,
      coalesce(bool_and(r.currency=t.currency),true) AS "currenciesOk",coalesce(array_agg(r.service_id),ARRAY[]::uuid[]) AS "serviceIds" FROM requested_services r JOIN tenants t ON t.id=r.tenant_id
      WHERE r.tenant_id=$1 AND r.request_id=$2`,
      [tenant, requestId]
    )
  ).rows[0]!;
}
export async function requestSchedulingSlots(
  db: PoolClient,
  tenant: string,
  input: {
    requestId: string;
    formId: string;
    fromDay: string;
    assessment: boolean;
  },
  routes: BookingRoutes = configuredBookingRoutes()
) {
  const req = await readRequest(db, tenant, input.requestId, false);
  if (!['new', 'assessed'].includes(req.status) || req.latitude === null || req.longitude === null) return [];
  const point = { latitude: req.latitude, longitude: req.longitude, postalCode: req.postalCode };
  const form = await formAt(db, tenant, input.formId, point);
  const duration = await requestDuration(db, tenant, req.id);
  if (!input.assessment && !duration.minutes && form.booking_type === 'service') return [];
  const minutes = input.assessment
    ? form.assessment_duration_minutes
    : Number(duration.minutes ?? form.assessment_duration_minutes);
  const slots = await candidates(db, tenant, form, point, input.fromDay, 7, minutes, undefined, null, routes);
  return [...new Set(slots.map((s) => s.startsAt))].sort();
}
export async function bookingConfirmation(
  db: PoolClient,
  tenant: string,
  requestId: string
): Promise<BookingResult> {
  const row = (
    await db.query<BookingResult>(
      `SELECT r.id AS "requestId",r.status,j.id AS "jobId",v.id AS "visitId",a.id AS "assessmentId",
    coalesce(v.schedule_item_id,a.schedule_item_id) AS "scheduleItemId",
    to_char(i.starts_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "startsAt",
    to_char(i.ends_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "endsAt",i.tzid AS timezone
    FROM requests r
    LEFT JOIN jobs j ON (j.tenant_id,j.request_id)=(r.tenant_id,r.id)
    LEFT JOIN visits v ON (v.tenant_id,v.job_id)=(j.tenant_id,j.id) AND v.one_off_slot=1
    LEFT JOIN LATERAL(SELECT id,schedule_item_id FROM assessments WHERE tenant_id=r.tenant_id AND request_id=r.id
      ORDER BY starts_at DESC NULLS LAST,id LIMIT 1) a ON true
    LEFT JOIN schedule_items i ON i.tenant_id=r.tenant_id AND i.id=coalesce(v.schedule_item_id,a.schedule_item_id)
    WHERE r.tenant_id=$1 AND r.id=$2`,
      [tenant, id(requestId)]
    )
  ).rows[0];
  if (!row) throw new BookingError('NOT_FOUND', 'Request not found');
  return row;
}
async function emit(
  db: PoolClient,
  tenant: string,
  event: string,
  aggregate: string,
  aggregateId: string,
  key: string,
  payload: Record<string, unknown>,
  revision = 1
) {
  await db.query(
    `INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id)
    VALUES($1,$2,$3,$4,$5,$6,$7)`,
    [tenant, event, aggregate, aggregateId, revision, JSON.stringify(payload), key]
  );
}
async function createScheduledJob(
  db: PoolClient,
  tenant: string,
  req: RequestRecord,
  form: Form,
  slot: BookingSlot,
  item: string,
  key: string
) {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [tenant + '/job-number']);
  const job = (
    await db.query<{ id: string }>(
      `INSERT INTO jobs(tenant_id,client_id,property_id,request_id,job_number,kind,title,status,currency,starts_on)
    SELECT t.id,$2,$3,$4,(SELECT coalesce(max(job_number),0)+1 FROM jobs WHERE tenant_id=t.id),
      'one_off',$5,'active',t.currency,($6::timestamptz AT TIME ZONE $7)::date FROM tenants t WHERE t.id=$1 RETURNING id`,
      [tenant, req.client_id, req.property_id, req.id, req.summary, slot.startsAt, form.timezone]
    )
  ).rows[0]!;
  await db.query(
    `INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor,tax_code)
    SELECT rs.tenant_id,$3,row_number() OVER(ORDER BY s.slot)-1,coalesce(rs.service_name,c.name),rs.quantity,rs.unit_price_minor,c.unit_cost_minor,CASE WHEN c.taxable THEN 'taxable' ELSE 'exempt' END
    FROM requested_services rs JOIN services s ON (s.tenant_id,s.id)=(rs.tenant_id,rs.service_id)
      JOIN catalog_items c ON (c.tenant_id,c.id)=(s.tenant_id,s.catalog_item_id)
    WHERE rs.tenant_id=$1 AND rs.request_id=$2`,
    [tenant, req.id, job.id]
  );
  const visit = await db.query<{ id: string }>('INSERT INTO visits(tenant_id,job_id,schedule_item_id,one_off_slot) VALUES($1,$2,$3,1) RETURNING id', [
    tenant,
    job.id,
    item
  ]);
  await notifyDispatch(db, tenant, [{member: slot.memberId, visit: visit.rows[0].id, version: 1, kind: 'field_dispatch'}]);
  await db.query("UPDATE requests SET status='converted' WHERE tenant_id=$1 AND id=$2", [tenant, req.id]);
  await emit(db, tenant, 'job.created', 'job', job.id, key, {
    jobId: job.id,
    clientId: req.client_id,
    revision: 1
  });
  await emit(db, tenant, 'booking.confirmed', 'schedule_item', item, key, {
    bookingId: req.id,
    itemId: item,
    revision: 1
  });
}
async function schedule(
  db: PoolClient,
  tenant: string,
  input: BookingCommand,
  mode: 'submit' | 'convert' | 'assessment',
  routes: BookingRoutes
): Promise<BookingResult> {
  const start = instant(input.startsAt),
    member = input.memberId ? id(input.memberId) : undefined;
  return command(
    db,
    tenant,
    input.commandId,
    [mode, id(input.requestId), start, member ?? null, input.formId ?? null],
    async () => {
      const req = await readRequest(db, tenant, input.requestId, true);
      if (req.status === 'converted' && mode === 'convert') {
        const existing = await bookingConfirmation(db, tenant, req.id);
        if (existing.jobId) return existing;
        throw new BookingError('CONFLICT', 'The request has already been converted to another document');
      }
      if (!['new', 'assessed'].includes(req.status))
        throw new BookingError('CONFLICT', 'Request is already scheduled, closed or awaiting review');
      if (req.property_id === null || req.latitude === null || req.longitude === null)
        invalid('A property with map coordinates is required');
      const point = { postalCode: req.postalCode, latitude: req.latitude, longitude: req.longitude };
      const formId = mode === 'submit' ? req.form_id : (input.formId ?? req.form_id);
      if (!formId) invalid('A scheduling form with work windows is required');
      const form = await formAt(db, tenant, formId, point);
      if (mode === 'submit' && (form.booking_type === 'request' || form.version !== req.form_version)) {
        throw new BookingError('CONFLICT', 'Booking form changed or does not accept scheduled bookings');
      }
      const assessment = mode === 'assessment' || (mode === 'submit' && form.booking_type === 'assessment');
      const duration = await requestDuration(db, tenant, req.id);
      if (mode === 'submit') await lockSelectedFormServices(db,tenant,form.id,duration.serviceIds);
      if (!duration.currenciesOk) invalid('Request prices must use the account currency');
      if (!assessment && !duration.minutes && form.booking_type === 'service')
        invalid('Choose a bookable service');
      const minutes = assessment
        ? form.assessment_duration_minutes
        : Number(duration.minutes ?? form.assessment_duration_minutes);
      const local = (
        await db.query<{ d: string }>("SELECT to_char($1::timestamptz AT TIME ZONE $2,'YYYY-MM-DD') d", [
          start,
          form.timezone
        ])
      ).rows[0]!.d;
      // Serialize competing bookings for a service day before choosing among eligible workers.
      // Ad hoc dispatch remains protected by the database exclusion constraint on reservations.
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [tenant + '/booking/' + local]);
      const choices = await candidates(db, tenant, form, point, local, 1, minutes, member, start, routes);
      // Distribute equally efficient slots across available staff without relying on
      // database row order. A retry of the same request makes the same selection.
      const equallyEfficient = choices.filter((option) => option.travelSeconds === choices[0]?.travelSeconds);
      const entropy = createHash('sha256').update(input.commandId).digest().readUInt32BE();
      const best = equallyEfficient.length ? equallyEfficient[entropy % equallyEfficient.length] : undefined;
      if (!best) throw new BookingError('NO_AVAILABILITY', 'The selected appointment is no longer available');
      const item = (
        await db.query<{ id: string }>(
          `INSERT INTO schedule_items(tenant_id,kind,title,property_id,local_day,starts_at,ends_at,duration_minutes,tzid,state)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'open') RETURNING id`,
          [
            tenant,
            assessment ? 'assessment' : 'visit',
            req.summary,
            req.property_id,
            local,
            best.startsAt,
            best.endsAt,
            minutes,
            form.timezone
          ]
        )
      ).rows[0]!.id;
      try {
        await db.query(
          'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)',
          [tenant, item, best.memberId]
        );
      } catch (error) {
        if ((error as { code?: string }).code === '23P01')
          throw new BookingError('NO_AVAILABILITY', 'Another appointment reserved this worker');
        throw error;
      }
      if (assessment) {
        const pending = mode === 'submit' && form.approval_required;
        await db.query(
          `INSERT INTO assessments(tenant_id,request_id,assigned_to,starts_at,ends_at,status,schedule_item_id)
        VALUES($1,$2,$3,$4,$5,$6,$7)`,
          [tenant, req.id, best.memberId, best.startsAt, best.endsAt, pending ? 'pending' : 'scheduled', item]
        );
        await db.query('UPDATE requests SET status=$3 WHERE tenant_id=$1 AND id=$2', [
          tenant,
          req.id,
          pending ? 'pending_assessment' : 'scheduled'
        ]);
        await notifyAdmins(db, tenant, req.id, item, pending ? 'pending_assessment' : 'confirmed');
        if (!pending)
          await emit(db, tenant, 'booking.confirmed', 'schedule_item', item, input.commandId, {
            bookingId: req.id,
            itemId: item,
            revision: 1
          });
      } else {
        await createScheduledJob(db, tenant, req, form, best, item, input.commandId);
        await notifyAdmins(db, tenant, req.id, item, 'confirmed');
      }
      return bookingConfirmation(db, tenant, req.id);
    }
  );
}
export function submitBooking(
  db: PoolClient,
  tenant: string,
  input: BookingCommand,
  routes = configuredBookingRoutes()
) {
  return schedule(db, tenant, input, 'submit', routes);
}
export function convertBookingRequest(
  db: PoolClient,
  tenant: string,
  input: BookingCommand,
  routes = configuredBookingRoutes()
) {
  return schedule(db, tenant, input, 'convert', routes);
}
export function scheduleAssessment(
  db: PoolClient,
  tenant: string,
  input: BookingCommand,
  routes = configuredBookingRoutes()
) {
  return schedule(db, tenant, input, 'assessment', routes);
}
async function changeAssessment(
  db: PoolClient,
  tenant: string,
  input: { requestId: string; commandId: string },
  action: 'approve' | 'decline' | 'complete'
) {
  return command(db, tenant, input.commandId, [action, id(input.requestId)], async () => {
    const req = await readRequest(db, tenant, input.requestId, true);
    const required = action === 'complete' ? 'scheduled' : 'pending_assessment';
    if (req.status !== required)
      throw new BookingError('CONFLICT', 'The assessment is no longer in the required state');
    const assessment = (
      await db.query<{ id: string; schedule_item_id: string; revision: number }>(
        `SELECT a.id,a.schedule_item_id,s.version::int AS revision FROM assessments a
         JOIN schedule_items s ON (s.tenant_id,s.id)=(a.tenant_id,a.schedule_item_id)
         WHERE a.tenant_id=$1 AND a.request_id=$2 AND a.status=$3 FOR UPDATE OF a,s`,
        [tenant, req.id, action === 'complete' ? 'scheduled' : 'pending']
      )
    ).rows[0];
    if (!assessment) throw new BookingError('NOT_FOUND', 'Assessment not found');
    const state = { approve: 'scheduled', decline: 'declined', complete: 'complete' }[action];
    await db.query('UPDATE assessments SET status=$3 WHERE tenant_id=$1 AND id=$2', [
      tenant,
      assessment.id,
      state
    ]);
    await db.query('UPDATE requests SET status=$3 WHERE tenant_id=$1 AND id=$2', [
      tenant,
      req.id,
      action === 'complete' ? 'assessed' : state
    ]);
    if (action !== 'complete')
      await notifyAdmins(
        db,
        tenant,
        req.id,
        assessment.schedule_item_id,
        action === 'approve' ? 'confirmed' : 'declined'
      );
    if (action === 'approve')
      await emit(
        db,
        tenant,
        'booking.confirmed',
        'schedule_item',
        assessment.schedule_item_id,
        input.commandId,
        { bookingId: req.id, itemId: assessment.schedule_item_id, revision: assessment.revision },
        assessment.revision
      );
    else
      await db.query('UPDATE schedule_items SET state=$3 WHERE tenant_id=$1 AND id=$2', [
        tenant,
        assessment.schedule_item_id,
        action === 'decline' ? 'cancelled' : 'completed'
      ]);
    return bookingConfirmation(db, tenant, req.id);
  });
}
export function reviewAssessmentBooking(
  db: PoolClient,
  tenant: string,
  input: { requestId: string; commandId: string; approve: boolean }
) {
  if (typeof input.approve !== 'boolean') invalid('An explicit approval decision is required');
  return changeAssessment(db, tenant, input, input.approve ? 'approve' : 'decline');
}
export function completeAssessment(
  db: PoolClient,
  tenant: string,
  input: { requestId: string; commandId: string }
) {
  return changeAssessment(db, tenant, input, 'complete');
}

type BookingNoticeKind = 'pending_assessment' | 'confirmed' | 'declined';
interface NoticeActor {
  tenantId: string;
  memberId: string;
  sessionId: string;
}
export interface BookingNotification {
  id: string;
  requestId: string;
  scheduleItemId: string;
  kind: BookingNoticeKind;
  createdAt: string;
  readAt: string | null;
}
const notificationPermission = `EXISTS(SELECT 1 FROM role_capabilities base LEFT JOIN member_permissions mp
 ON mp.tenant_id=m.tenant_id AND mp.member_id=m.id AND mp.capability=base.capability AND mp.action=base.action
 WHERE base.role_key=m.role_key AND base.capability='bookings' AND base.action='confirmation'
   AND mp.effect IS DISTINCT FROM 'deny' AND coalesce(mp.scope,base.scope)='all')`;
async function notifyAdmins(
  db: PoolClient,
  tenant: string,
  request: string,
  item: string,
  kind: BookingNoticeKind
) {
  await db.query(
    `INSERT INTO booking_notifications(tenant_id,recipient_id,request_id,item_id,kind)
    SELECT m.tenant_id,m.id,r.id,$3,$4 FROM members m JOIN requests r ON r.tenant_id=m.tenant_id
    WHERE m.tenant_id=$1 AND r.id=$2 AND r.origin IN ('public_form','portal','receptionist') AND m.state='active'
      AND m.role_key IN ('owner','admin') AND ${notificationPermission}
      AND NOT EXISTS(SELECT FROM member_notification_preferences n WHERE n.tenant_id=m.tenant_id AND n.member_id=m.id
                    AND n.event_type='booking.'||$4 AND NOT n.show_in_feed)
    ON CONFLICT(tenant_id,recipient_id,item_id,kind) DO NOTHING`,
    [tenant, request, item, kind]
  );
}
async function requireNotificationRecipient(db: PoolClient, actor: NoticeActor) {
  const active = await db.query(
    `SELECT 1 FROM members m JOIN access_sessions s ON (s.tenant_id,s.member_id)=(m.tenant_id,m.id)
    JOIN tenants t ON t.id=m.tenant_id WHERE m.tenant_id=fsm.tenant_id() AND m.tenant_id=$1 AND m.id=$2 AND s.id=$3
    AND m.state='active' AND m.role_key IN ('admin','owner') AND ${notificationPermission} AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
    AND t.access_state='open' AND EXISTS(SELECT FROM subscriptions WHERE tenant_id=t.id AND state IN ('paid','trial') AND valid_during @> statement_timestamp())`,
    [actor.tenantId, actor.memberId, actor.sessionId]
  );
  if (!active.rowCount)
    throw new BookingError('FORBIDDEN', 'An active booking administrator session is required');
}
const noticeProjection = `id,request_id AS "requestId",item_id AS "scheduleItemId",kind,
  to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
  to_char(read_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "readAt"`;
export async function listBookingNotifications(
  db: PoolClient,
  actor: NoticeActor,
  limit = 50
): Promise<BookingNotification[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) invalid('Choose a page size between 1 and 100');
  await requireNotificationRecipient(db, actor);
  return (
    await db.query<BookingNotification>(
      `SELECT ${noticeProjection} FROM booking_notifications
    WHERE tenant_id=$1 AND recipient_id=$2 ORDER BY created_at DESC,id DESC LIMIT $3`,
      [actor.tenantId, actor.memberId, limit]
    )
  ).rows;
}
export async function markBookingNotificationRead(
  db: PoolClient,
  actor: NoticeActor,
  notificationId: string
): Promise<BookingNotification> {
  await requireNotificationRecipient(db, actor);
  const notice = (
    await db.query<BookingNotification>(
      `UPDATE booking_notifications SET read_at=coalesce(read_at,now())
    WHERE tenant_id=$1 AND recipient_id=$2 AND id=$3 RETURNING ${noticeProjection}`,
      [actor.tenantId, actor.memberId, id(notificationId)]
    )
  ).rows[0];
  if (!notice) throw new BookingError('NOT_FOUND', 'Booking notification not found');
  return notice;
}
