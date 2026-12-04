import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import {
  bookingAreaEligibility,
  bookingSlots,
  completeAssessment,
  convertBookingRequest,
  reviewAssessmentBooking,
  scheduleAssessment,
  setBookableService,
  submitBooking,
  listBookingNotifications,
  markBookingNotificationRead
} from '../../packages/domains/src/booking.ts';
import { LocalBookingRoutes } from '../../packages/domains/src/booking-routing.ts';

describe('PostGIS booking, scheduling and conversion', () => {
  const tenant = randomUUID(),
    staff = randomUUID(),
    serviceForm = randomUUID(),
    assessmentForm = randomUUID(),
    customer = randomUUID();
  const owner = { tenantId: tenant, memberId: randomUUID(), sessionId: randomUUID() };
  const point = { latitude: 42, longitude: -71 },
    day = '2099-07-06';
  const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c;
  let fixture: Pool, app: Pool, service: string, property: string;
  async function tx<T>(fn: (db: PoolClient) => Promise<T>) {
    const db = await app.connect();
    try {
      await db.query('BEGIN');
      await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
      const res = await fn(db);
      await db.query('COMMIT');
      return res;
    } catch (e) {
      await db.query('ROLLBACK');
      throw e;
    } finally {
      db.release();
    }
  }
  async function request(form: string, quantity = 1) {
    const id = randomUUID();
    await fixture.query(
      `INSERT INTO requests(tenant_id,id,client_id,property_id,form_id,form_version,origin,status,summary,submission_key)
      VALUES($1,$2,$3,$4,$5,1,'public_form','new','Repair and replace',$6)`,
      [tenant, id, customer, property, form, randomUUID()]
    );
    await fixture.query(
      `INSERT INTO requested_services(tenant_id,request_id,service_id,quantity,unit_duration_minutes,unit_price_minor,currency)
      VALUES($1,$2,$3,$4,30,12800,'USD')`,
      [tenant, id, service, quantity]
    );
    return id;
  }
  const search = (formId: string, fromDay: string, quantity = 1) => ({
    formId,
    fromDay,
    days: 1,
    ...point,
    services: [{ serviceId: service, quantity }]
  });
  async function item(kind: string, start: string, minutes: number, where = property, worker = staff) {
    const result = await fixture.query<{ id: string }>(
      `INSERT INTO schedule_items(tenant_id,kind,title,property_id,local_day,starts_at,ends_at,duration_minutes,tzid,state)
      VALUES($1,$2,$2,$3,($4::timestamptz AT TIME ZONE 'America/New_York')::date,$4,$4::timestamptz+make_interval(mins=>$5),$5,'America/New_York','open') RETURNING id`,
      [tenant, kind, where, start, minutes]
    );
    await fixture.query(
      'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)',
      [tenant, result.rows[0].id, worker]
    );
  }
  before(async () => {
    assert.ok(process.env.FSM_TEST_DATABASE_URL && process.env.FSM_DATABASE_URL);
    fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
    app = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
    await fixture.query(
      "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Booking test','US','USD','America/New_York')",
      [tenant]
    );
    const ownerIdentity = randomUUID();
    await fixture.query('INSERT INTO identities(id,email) VALUES($1,$2)', [
      ownerIdentity,
      ownerIdentity + '@example.test'
    ]);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Owner','owner','active')",
      [tenant, owner.memberId, ownerIdentity]
    );
    await fixture.query(
      `INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,device_ref,generation,authenticated_at,expires_at)
      VALUES($1,$2,$3,$4,'test',1,now(),now()+interval '1 day')`,
      [tenant, owner.sessionId, owner.memberId, randomBytes(32)]
    );
    await fixture.query(
      `INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
      VALUES($1,'Connect',5,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),19900)`,
      [tenant]
    );
    const identity = randomUUID();
    await fixture.query('INSERT INTO identities(id,email) VALUES($1,$2)', [
      identity,
      identity + '@example.test'
    ]);
    await fixture.query(
      `INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Technician','field_crew','active')`,
      [tenant, staff, identity]
    );
    await fixture.query("INSERT INTO clients(tenant_id,id,kind,display_name) VALUES($1,$2,'person','Rosa')", [
      tenant,
      customer
    ]);
    property = (
      await fixture.query<{ id: string }>(
        `INSERT INTO properties(tenant_id,client_id,address_line,city,country_code,location)
      VALUES($1,$2,'123 Main','Boston','US',ST_SetSRID(ST_MakePoint(-71,42),4326)::geography) RETURNING id`,
        [tenant, customer]
      )
    ).rows[0].id;
    for (const [formId, kind] of [
      [serviceForm, 'service'],
      [assessmentForm, 'assessment']
    ]) {
      await fixture.query(
        `INSERT INTO booking_forms(tenant_id,id,name,slug,booking_type,status,timezone,slot_interval_minutes,service_area)
        VALUES($1,$2,'Book work',$3,$3,'published','America/New_York',30,
          ST_Multi(ST_MakeEnvelope(-72,41,-70,43,4326)))`,
        [tenant, formId, kind]
      );
      await fixture.query(
        "INSERT INTO booking_form_versions(tenant_id,form_id,version,definition) VALUES($1,$2,1,'{}')",
        [tenant, formId]
      );
      await fixture.query(
        `INSERT INTO booking_work_windows(tenant_id,form_id,member_id,iso_weekday,local_start,local_end)
        SELECT $1,$2,$3,n,'00:00','17:00' FROM generate_series(1,7) n`,
        [tenant, formId, staff]
      );
    }
    const result = await tx((db) =>
      setBookableService(db, tenant, {
        commandId: randomUUID(),
        name: 'Maintenance',
        unitPriceMinor: '12800',
        durationMinutes: 30,
        quantityAllowed: true,
        published: true
      })
    );
    service = result.id;
    for (const form of [serviceForm, assessmentForm])
      await fixture.query(
        'INSERT INTO booking_form_services(tenant_id,form_id,service_id) VALUES($1,$2,$3)',
        [tenant, form, service]
      );
  });
  after(async () => {
    await Promise.all([app?.end(), fixture?.end()]);
  });
  it('checks polygon boundaries, quantity, timed conflicts, events and provider travel estimates', async () => {
    assert.equal(
      await tx((db) =>
        bookingAreaEligibility(db, tenant, { formId: serviceForm, latitude: 41, longitude: -72 })
      ),
      true
    );
    assert.equal(
      await tx((db) =>
        bookingAreaEligibility(db, tenant, { formId: serviceForm, latitude: 44, longitude: -72 })
      ),
      false
    );
    await assert.rejects(
      tx((db) => bookingSlots(db, tenant, { ...search(serviceForm, day), latitude: 44 })),
      code('OUTSIDE_AREA')
    );
    await item('task', day + 'T12:00:00Z', 60);
    await item('event', day + 'T14:00:00Z', 90);
    const slots = await tx((db) =>
      bookingSlots(db, tenant, search(serviceForm, day, 2), { seconds: async () => 1200 })
    );
    const times = slots.map((s) => s.startsAt);
    assert(!times.includes(day + 'T12:00:00.000Z'));
    assert(!times.includes(day + 'T13:00:00.000Z'), 'A 20-minute trip does not fit immediately after a task');
    assert(times.includes(day + 'T13:30:00.000Z'));
    assert(times.includes(day + 'T14:00:00.000Z'), 'Events must not block');
    assert(
      slots.every(
        (s) => Date.parse(s.endsAt) - Date.parse(s.startsAt) === 3600000 && s.travelSeconds === 1200
      )
    );
    const none = await tx((db) =>
      bookingSlots(db, tenant, search(serviceForm, day), { seconds: async () => null })
    );
    assert.equal(none.length, 0);
    const invalidChoice = search(serviceForm, day, 0);
    await assert.rejects(
      tx((db) => bookingSlots(db, tenant, invalidChoice)),
      code('INVALID_INPUT')
    );
  });
  it('respects lead time, both DST fold instants and the missing spring-forward hour', async () => {
    // The second Sunday of March and the first Sunday of November in New York.
    const sunday = (m: number, n: number) => {
      const d = new Date(Date.UTC(2099, m - 1, 1));
      d.setUTCDate(1 + ((7 - d.getUTCDay()) % 7) + 7 * (n - 1));
      return d.toISOString().slice(0, 10);
    };
    const spring = sunday(3, 2),
      fall = sunday(11, 1);
    const hours = (s: string) =>
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
      }).format(new Date(s));
    const forward = await tx((db) => bookingSlots(db, tenant, search(serviceForm, spring)));
    const fold = await tx((db) => bookingSlots(db, tenant, search(serviceForm, fall)));
    assert(!forward.some((s) => hours(s.startsAt).startsWith('02:')));
    assert.equal(fold.filter((s) => hours(s.startsAt) === '01:30').length, 2);
    await fixture.query('UPDATE booking_forms SET lead_minutes=10080 WHERE tenant_id=$1 AND id=$2', [
      tenant,
      serviceForm
    ]);
    const nowLocal = (
      await fixture.query<{ d: string }>(
        "SELECT to_char(now() AT TIME ZONE 'America/New_York','YYYY-MM-DD') d"
      )
    ).rows[0].d;
    assert.deepEqual(await tx((db) => bookingSlots(db, tenant, search(serviceForm, nowLocal))), []);
    await fixture.query('UPDATE booking_forms SET lead_minutes=0 WHERE tenant_id=$1 AND id=$2', [
      tenant,
      serviceForm
    ]);
  });
  async function assessmentWithHours(
    hours: [number, string, string][],
    duration = 45,
    timezone = 'America/New_York'
  ) {
    const formId = randomUUID();
    await fixture.query(
      `INSERT INTO booking_forms(tenant_id,id,name,slug,booking_type,status,timezone,
         slot_interval_minutes,assessment_duration_minutes)
       VALUES ($1,$2,'On-site estimate',$2::uuid::text,'assessment','published',$3,15,$4)`,
      [tenant, formId, timezone, duration]
    );
    for (const [weekday, start, end] of hours) {
      await fixture.query(
        `INSERT INTO booking_work_windows(tenant_id,form_id,member_id,iso_weekday,local_start,local_end)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [tenant, formId, staff, weekday, start, end]
      );
    }
    return (fromDay: string, days: number) => ({
      formId,
      fromDay,
      days,
      ...point,
      services: [],
      firstAvailableDay: true
    });
  }
  it('retains late-week routing failures and skips unused dates only for infallible estimates', async () => {
    const query = await assessmentWithHours(
      [
        [1, '08:00', '12:00'],
        [2, '08:00', '12:00']
      ],
      30
    );
    await item('task', '2100-05-11T14:00:00Z', 30);
    const first = await tx((db) => bookingSlots(db, tenant, query('2100-05-10', 1)));
    assert.equal(first.length, 15);
    let calls = 0;
    const deterministic = {
      infallibleCoordinateEstimate: true as const,
      seconds: async () => {
        calls++;
        return 0;
      }
    };
    assert.deepEqual(
      await tx((db) => bookingSlots(db, tenant, query('2100-05-10', 30), deterministic)),
      first
    );
    assert.equal(
      calls,
      0,
      'The first date has no drive legs. The unneeded Tuesday task must not be queried.'
    );
    await assert.rejects(
      tx((db) =>
        bookingSlots(db, tenant, query('2100-05-10', 30), {
          seconds: async () => {
            throw new Error('Later drive estimate unavailable');
          }
        })
      ),
      /Later drive estimate unavailable/
    );
    // Null is a valid no-route answer. A failed route on Tuesday cannot hide Monday's open slots.
    assert.deepEqual(
      await tx((db) =>
        bookingSlots(db, tenant, query('2100-05-10', 30), {
          seconds: async () => null
        })
      ),
      first
    );
    assert.deepEqual(
      await tx((db) =>
        bookingSlots(db, tenant, query('2100-05-11', 31), {
          seconds: async () => null
        })
      ),
      await tx((db) => bookingSlots(db, tenant, query('2100-05-17', 1)))
    );
  });
  it('unites touching work periods, retains each original grid and skips dates without an opening', async () => {
    const query = await assessmentWithHours([
      [1, '09:00', '09:30'],
      [1, '09:30', '10:00'],
      [1, '09:15', '09:45'],
      [1, '12:00', '12:30'],
      [1, '22:59', '24:00']
    ]);
    const options = await tx((db) => bookingSlots(db, tenant, query('2100-05-04', 31)));
    assert.deepEqual(
      options.map((o) => o.startsAt),
      [
        '2100-05-10T13:00:00.000Z',
        '2100-05-10T13:15:00.000Z',
        '2100-05-11T02:59:00.000Z',
        '2100-05-11T03:14:00.000Z'
      ]
    );
    assert.ok(
      options.every(
        (o) =>
          o.memberId === staff &&
          o.travelSeconds === null &&
          Date.parse(o.endsAt) - Date.parse(o.startsAt) === 45 * 60_000
      )
    );
    const offGrid = await assessmentWithHours([[1, '08:00:00.4', '09:00:15']], 30);
    assert.deepEqual(
      (await tx((db) => bookingSlots(db, tenant, offGrid('2100-05-17', 1)))).map((o) => o.startsAt),
      ['2100-05-17T12:15:00.000Z', '2100-05-17T12:30:00.000Z']
    );
    const empty = await assessmentWithHours([]);
    assert.deepEqual(await tx((db) => bookingSlots(db, tenant, empty('2100-05-04', 31))), []);
  });
  it('uses the nearest same-day stops and still blocks a reservation that crosses midnight', async () => {
    const query = await assessmentWithHours([[1, '00:00', '16:00']], 30);
    const unmapped = (
      await fixture.query<{ id: string }>(
        `INSERT INTO properties(tenant_id,client_id,address_line,city,country_code)
       VALUES ($1,$2,'Unmapped field','Boston','US') RETURNING id`,
        [tenant, customer]
      )
    ).rows[0].id;
    await item('task', '2100-05-24T03:45:00Z', 45); // Sunday's reservation ends at 00:30 local on Monday.
    await item('task', '2100-05-24T13:00:00Z', 30);
    await item('task', '2100-05-24T15:00:00Z', 30, unmapped);
    await item('task', '2100-05-24T17:00:00Z', 30);
    const options = await tx((db) =>
      bookingSlots(db, tenant, query('2100-05-24', 1), { seconds: async () => 600 })
    );
    const at = (time: string) => options.find((o) => o.startsAt === '2100-05-24T' + time + ':00.000Z');
    assert.equal(at('04:00'), undefined);
    assert.equal(at('04:30')?.travelSeconds, 600);
    assert.equal(
      at('13:30'),
      undefined,
      'Ten minutes of travel are required immediately after the mapped stop.'
    );
    assert.equal(
      at('15:30')?.travelSeconds,
      600,
      'The nearest previous stop has no point, so only the next leg is counted.'
    );
    assert.equal(at('16:30'), undefined, 'Ten minutes of travel are required before the next mapped stop.');
  });
  it('retains the ordered route calls when another roster or calendar day has nearby stops', async () => {
    const query = await assessmentWithHours([[1, '07:00', '12:00']], 30);
    const monday = '2100-06-07';
    await item('task', monday + 'T12:00:00Z', 20);
    await item('task', monday + 'T15:00:00Z', 20);
    const compare = async () => {
      const legs: string[] = [];
      const slots = await tx((db) =>
        bookingSlots(db, tenant, query(monday, 7), {
          async seconds(from, to) {
            legs.push(JSON.stringify([from, to]));
            return 60;
          }
        })
      );
      assert(legs.length > 0 && slots.length > 0);
      return { slots, legs };
    };
    const expected = await compare();
    const other = randomUUID(),
      identity = randomUUID();
    await fixture.query("INSERT INTO identities(id,email,password_hash) VALUES($1,$2,'fixture')", [
      identity,
      identity + '@example.test'
    ]);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Outside published form','field_crew','active')",
      [tenant, other, identity]
    );
    // An unoffered technician visits the same property during an otherwise bookable gap.
    await item('task', monday + 'T13:00:00Z', 30, property, other);
    // Same technician, different local calendar day (Sunday night in New York).
    await item('task', monday + 'T01:00:00Z', 25);
    assert.deepEqual(await compare(), expected);
  });
  it('uses absolute instants through a half-hour daylight-saving fold and gap', async () => {
    const query = await assessmentWithHours([[7, '00:00', '05:30']], 30, 'Australia/Lord_Howe');
    // The first Sunday of April repeats 01:30–01:59. The first Sunday of October skips 02:00–02:29.
    const firstSunday = (month: number) => {
      const d = new Date(Date.UTC(2099, month - 1, 1));
      d.setUTCDate(1 + ((7 - d.getUTCDay()) % 7));
      return d.toISOString().slice(0, 10);
    };
    const clock = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Australia/Lord_Howe',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    });
    const fold = await tx((db) => bookingSlots(db, tenant, query(firstSunday(4), 1)));
    const gap = await tx((db) => bookingSlots(db, tenant, query(firstSunday(10), 1)));
    const oneThirty = fold.filter((x) => clock.format(new Date(x.startsAt)) === '01:30');
    assert.equal(oneThirty.length, 2);
    assert.equal(Date.parse(oneThirty[1].startsAt) - Date.parse(oneThirty[0].startsAt), 30 * 60_000);
    assert.equal(
      gap.some((x) => ['02:00', '02:15'].includes(clock.format(new Date(x.startsAt)))),
      false
    );
    assert.ok(gap.some((x) => clock.format(new Date(x.startsAt)) === '02:30'));
  });
  it('serializes duplicate and competing bookings, writes one job/visit and freezes submitted prices', async () => {
    const first = await request(serviceForm, 2),
      other = await request(serviceForm, 2),
      startsAt = '2099-07-07T14:00:00Z';
    const command = { requestId: first, startsAt, commandId: randomUUID(), memberId: staff };
    const saved = await Promise.all(
      [1, 2].map(() => tx((db) => submitBooking(db, tenant, command, new LocalBookingRoutes())))
    );
    assert.deepEqual(saved[0], saved[1]);
    assert(saved[0].jobId && saved[0].visitId && saved[0].scheduleItemId);
    const promotion = (
      await fixture.query('SELECT lifecycle,converted_at FROM clients WHERE tenant_id=$1 AND id=$2', [
        tenant,
        customer
      ])
    ).rows[0];
    assert.equal(promotion.lifecycle, 'client');
    assert.ok(promotion.converted_at instanceof Date);
    await assert.rejects(
      tx((db) => submitBooking(db, tenant, { ...command, requestId: other })),
      code('CONFLICT')
    );
    await assert.rejects(
      tx((db) => submitBooking(db, tenant, { ...command, requestId: other, commandId: randomUUID() })),
      code('NO_AVAILABILITY')
    );
    assert.deepEqual(
      (
        await fixture.query(
          `SELECT j.request_id,j.client_id,l.quantity::int,l.unit_price_minor,s.duration_minutes FROM jobs j
      JOIN job_lines l ON (l.tenant_id,l.job_id)=(j.tenant_id,j.id)
      JOIN visits v ON (v.tenant_id,v.job_id)=(j.tenant_id,j.id)
      JOIN schedule_items s ON (s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id) WHERE j.tenant_id=$1 AND j.id=$2`,
          [tenant, saved[0].jobId]
        )
      ).rows,
      [
        {
          request_id: first,
          client_id: customer,
          quantity: 2,
          unit_price_minor: '12800',
          duration_minutes: 60
        }
      ]
    );
    const a = await request(serviceForm),
      b = await request(serviceForm);
    const race = await Promise.allSettled(
      [a, b].map((requestId) =>
        tx((db) =>
          submitBooking(db, tenant, { requestId, startsAt: '2099-07-08T15:00:00Z', commandId: randomUUID() })
        )
      )
    );
    assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1);
    assert(race.some((r) => r.status === 'rejected' && code('NO_AVAILABILITY')(r.reason)));
  });
  it('schedules a staff-selected assessment directly and preserves its assigned member', async () => {
    const requestId = await request(assessmentForm);
    const cmd = {
      requestId,
      formId: assessmentForm,
      startsAt: '2099-07-13T14:00:00Z',
      memberId: staff,
      commandId: randomUUID()
    };
    const result = await tx((db) => scheduleAssessment(db, tenant, cmd));
    assert.equal(result.status, 'scheduled');
    assert.deepEqual(await tx((db) => scheduleAssessment(db, tenant, cmd)), result);
    const rows = await fixture.query(
      'SELECT a.assigned_to,s.member_id FROM assessments a JOIN schedule_assignments s ON (s.tenant_id,s.schedule_item_id)=(a.tenant_id,a.schedule_item_id) WHERE a.tenant_id=$1 AND a.id=$2',
      [tenant, result.assessmentId]
    );
    assert.deepEqual(rows.rows, [{ assigned_to: staff, member_id: staff }]);
  });
  it('holds an assessment, releases on decline, approves, completes and converts without losing lineage', async () => {
    const startsAt = '2099-07-09T14:00:00Z',
      rid = await request(assessmentForm);
    const result = await tx((db) =>
      submitBooking(db, tenant, { requestId: rid, commandId: randomUUID(), startsAt })
    );
    assert.equal(result.status, 'pending_assessment');
    assert.equal(result.jobId, null);
    assert.equal(result.startsAt, new Date(startsAt).toISOString());
    assert.equal(result.timezone, 'America/New_York');
    const notices = await tx((db) => listBookingNotifications(db, owner));
    const notice = notices.find((n) => n.requestId === rid);
    assert.equal(notice?.kind, 'pending_assessment');
    assert.ok((await tx((db) => markBookingNotificationRead(db, owner, notice!.id))).readAt);
    await assert.rejects(
      tx((db) => listBookingNotifications(db, { ...owner, memberId: staff })),
      code('FORBIDDEN')
    );
    await assert.rejects(
      tx((db) => listBookingNotifications(db, { ...owner, sessionId: randomUUID() })),
      code('FORBIDDEN')
    );
    assert(
      !(await tx((db) => bookingSlots(db, tenant, search(assessmentForm, '2099-07-09')))).some(
        (s) => s.startsAt === new Date(startsAt).toISOString()
      )
    );
    const declined = await tx((db) =>
      reviewAssessmentBooking(db, tenant, { requestId: rid, commandId: randomUUID(), approve: false })
    );
    assert.equal(declined.status, 'declined');
    const next = await request(assessmentForm);
    const held = await tx((db) =>
      submitBooking(db, tenant, { requestId: next, commandId: randomUUID(), startsAt })
    );
    const accepted = await tx((db) =>
      reviewAssessmentBooking(db, tenant, { requestId: next, commandId: randomUUID(), approve: true })
    );
    assert.equal(accepted.scheduleItemId, held.scheduleItemId);
    assert.equal(accepted.status, 'scheduled');
    assert.equal(
      (await tx((db) => completeAssessment(db, tenant, { requestId: next, commandId: randomUUID() }))).status,
      'assessed'
    );
    const cmd = {
      requestId: next,
      commandId: randomUUID(),
      startsAt: '2099-07-10T14:00:00Z',
      formId: serviceForm
    };
    const job = await tx((db) => convertBookingRequest(db, tenant, cmd));
    assert(job.jobId);
    assert.equal(job.assessmentId, held.assessmentId);
    assert.equal(job.status, 'converted');
    assert.deepEqual(await tx((db) => convertBookingRequest(db, tenant, cmd)), job);
  });
  it('serializes a catalog withdrawal with a booking already holding an old selection', async () => {
    const requestId = await request(serviceForm);
    const withdrawal = await app.connect(), booking = await app.connect();
    const input = {commandId:randomUUID(),requestId,memberId:staff,startsAt:'2099-07-21T14:00:00Z'};
    let submission:Promise<void>|undefined;
    try {
      for (const db of [withdrawal,booking]) {
        await db.query('BEGIN');
        await db.query("SELECT set_config('fsm.tenant_id',$1,true)",[tenant]);
      }
      const {pid}=(await booking.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0];
      const {pid:blocker}=(await withdrawal.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0];
      await setBookableService(withdrawal,tenant,{commandId:randomUUID(),serviceId:service,name:'Maintenance',
        durationMinutes:30,quantityAllowed:true,unitPriceMinor:'12800',published:false});
      // A rejected transaction is expected after the withdrawal wins. Capture its rejection before waiting.
      submission=assert.rejects(submitBooking(booking,tenant,input,new LocalBookingRoutes()),code('INVALID_INPUT'));
      void submission.catch(()=>{});
      let waited=false;
      for(let i=0;i<150 && !waited;i++){
        waited=(await fixture.query<{waited:boolean}>('SELECT $2::int=ANY(pg_blocking_pids($1)) AS waited',[pid,blocker])).rows[0].waited;
        if(!waited) await new Promise(resolve=>setTimeout(resolve,20));
      }
      assert(waited,'The booking must wait on the concurrent service withdrawal.');
      await withdrawal.query('COMMIT');
      await submission;
      assert.equal((await fixture.query('SELECT FROM jobs WHERE tenant_id=$1 AND request_id=$2',[tenant,requestId])).rowCount,0);
    } finally {
      await withdrawal.query('ROLLBACK');
      if(submission) await submission.catch(()=>{});
      await booking.query('ROLLBACK');
      withdrawal.release();booking.release();
    }
  });

});
