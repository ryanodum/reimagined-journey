import { verifyAssignedArrival } from './fixtures/assigned-arrival.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { buildServer } from '../../services/api/src/server.ts';

type Fixture = { id: string; visitId: string; jobId: string };
type Item = {
  id: string;
  version: number;
  day: string;
  title: string;
  startsAt: string | null;
  endsAt: string | null;
  memberIds: string[];
  crewIds: string[];
};
type Route = {
  memberId: string;
  day: string;
  stops: {
    itemId: string;
    visitId: string;
    pin: string | null;
    distanceMeters: number | null;
    position: number;
  }[];
};
const fields = 'id version day title startsAt endsAt memberIds crewIds';
const routeFields = 'memberId day stops{itemId visitId pin distanceMeters position}';
const day = (base: string, offset: number) =>
  new Date(Date.parse(base) + offset * 86400000).toISOString().slice(0, 10);
function pool(name: string) {
  assert(process.env[name], name);
  return new Pool({ connectionString: process.env[name] });
}

test('E2E-05 • Disruption, route pins, historical crew assignments and printed day sheet', async () => {
  const fixture = pool('FSM_TEST_DATABASE_URL'),
    api = pool('FSM_DATABASE_URL'),
    ident = pool('FSM_IDENTITY_DATABASE_URL');
  const tenant = randomUUID(),
    admin = randomUUID(),
    lee = randomUUID(),
    jo = randomUUID(),
    routeWorker = randomUUID();
  const client = randomUUID(),
    props = Array.from({ length: 4 }, () => randomUUID());
  const today = (
    await fixture.query<{ day: string }>(
      "SELECT to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD') AS day"
    )
  ).rows[0].day;
  const start = day(today, 2),
    prior = day(today, -1),
    following = day(start, 1);
  const at = (clock: string) => start + 'T' + clock + ':00.000Z';
  const password = 'Dispatch E2E ' + randomUUID(),
    hash = await hashPassword(password);
  const adminMail = 'dispatch-' + tenant + '@example.test',
    fieldMail = 'field-' + tenant + '@example.test';
  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  const db = await fixture.connect();
  let fixed: Fixture,
    oldWork: Fixture,
    newWork: Fixture,
    pastWork: Fixture,
    solo: Fixture,
    independent: Fixture,
    routeFixed: Fixture,
    routeCompleted: Fixture;
  const routeDays: Fixture[][] = [];
  let jobNumber = 0;
  try {
    await db.query('BEGIN');
    await db.query(
      "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Dispatch Gardens','US','USD','Etc/UTC')",
      [tenant]
    );
    for (const [id, name, email, role] of [
      [admin, 'Dispatcher', adminMail, 'admin'],
      [lee, 'Lee Harper', fieldMail, 'field_crew'],
      [jo, 'Jo Rodriguez', 'jo-' + tenant + '@example.test', 'field_crew'],
      [routeWorker, 'Sam Ng', 'sam-' + tenant + '@example.test', 'field_crew']
    ]) {
      const identity = randomUUID();
      await db.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
        identity,
        email,
        hash
      ]);
      await db.query(
        "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at) VALUES($1,$2,$3,$4,$5,'active',now())",
        [tenant, id, identity, name, role]
      );
    }
    await db.query(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now()-interval '1 day',null,'[)'),59900)",
      [tenant]
    );
    await db.query(
      "INSERT INTO clients(tenant_id,id,display_name,kind,lifecycle,converted_at) VALUES($1,$2,'Green Street Properties','company','client',now())",
      [tenant, client]
    );
    for (const [n, id] of props.entries())
      await db.query(
        "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code,location) VALUES($1,$2,$3,$4,'Boston','US',ST_SetSRID(ST_MakePoint(-71,$5),4326)::geography)",
        [tenant, id, client, n + 1 + ' Green Street', 42 + n * 0.003]
      );
    async function visit(
      title: string,
      date: string,
      property: string,
      members: string[],
      from?: string,
      to?: string
    ): Promise<Fixture> {
      const jobId = randomUUID(),
        id = randomUUID(),
        visitId = randomUUID();
      await db.query(
        "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,instructions,status,currency) VALUES($1,$2,$3,$4,$5,'one_off',$6,'Check the irrigation controller.','active','USD')",
        [tenant, jobId, client, property, ++jobNumber, title]
      );
      await db.query(
        "INSERT INTO schedule_items(tenant_id,id,kind,title,property_id,local_day,starts_at,ends_at,duration_minutes,tzid,state) VALUES($1,$2,'visit',$3,$4,$5,$6,$7,$8,'Etc/UTC','open')",
        [
          tenant,
          id,
          title,
          property,
          date,
          from ? date + 'T' + from + 'Z' : null,
          to ? date + 'T' + to + 'Z' : null,
          from && to ? (Date.parse(date + 'T' + to + 'Z') - Date.parse(date + 'T' + from + 'Z')) / 60000 : 30
        ]
      );
      await db.query(
        'INSERT INTO visits(tenant_id,id,job_id,schedule_item_id,one_off_slot) VALUES($1,$2,$3,$4,1)',
        [tenant, visitId, jobId, id]
      );
      await db.query(
        'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) SELECT $1,$2,m FROM unnest($3::uuid[]) m',
        [tenant, id, members]
      );
      return { id, visitId, jobId };
    }
    fixed = await visit('Irrigation repair', start, props[1], [lee, jo], '11:00', '11:30');
    oldWork = await visit('Former crew work', start, props[2], []);
    newWork = await visit('North crew sprinkler audit', start, props[2], []);
    pastWork = await visit('Earlier maintenance', prior, props[0], []);
    solo = await visit('Hedge service', start, props[2], [jo]);
    independent = await visit('Independent assignment', start, props[1], [lee, jo]);
    routeFixed = await visit('Delivery at noon', start, props[2], [routeWorker], '12:00', '12:30');
    routeCompleted = await visit('Completed route check', start, props[3], [routeWorker]);
    await db.query("UPDATE schedule_items SET state='completed' WHERE tenant_id=$1 AND id=$2", [
      tenant,
      routeCompleted.id
    ]);
    for (let d = 0; d < 8; d++) {
      const visits: Fixture[] = [];
      for (let n = 0; n < 4; n++)
        visits.push(await visit('Service route ' + (n + 1), day(start, d), props[n], [routeWorker]));
      routeDays.push(visits);
      const r = randomUUID();
      await db.query('INSERT INTO dispatch_routes(tenant_id,id,member_id,route_day) VALUES ($1,$2,$3,$4)', [
        tenant,
        r,
        routeWorker,
        day(start, d)
      ]);
      // The original route zig-zags. Its fixed noon appointment stays exactly at stored rank 2.
      const original =
        d === 0
          ? [visits[0], routeFixed, visits[2], routeCompleted, visits[1], visits[3]]
          : [visits[0], visits[2], visits[1], visits[3]];
      for (const [rank, v] of original.entries())
        await db.query(
          'INSERT INTO dispatch_stops(tenant_id,route_id,visit_id,position,pin) VALUES($1,$2,$3,$4,$5)',
          [tenant, r, v.visitId, rank + 1, null]
        );
    }
    await db.query('COMMIT');
    server = await buildServer({ appPool: api, identityPool: ident });
    const base = await server.listen({ port: 0, host: '127.0.0.1' });
    async function post(path: string, data: unknown, token?: string) {
      return fetch(base + path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: 'Bearer ' + token } : {})
        },
        body: JSON.stringify(data)
      });
    }
    async function login(email: string) {
      const r = await post('/v1/session/login', { tenantId: tenant, email, password });
      assert.equal(r.status, 200);
      return ((await r.json()) as { accessToken: string }).accessToken;
    }
    const bearer = await login(adminMail),
      fieldToken = await login(fieldMail);
    async function gql<T>(
      query: string,
      variables: Record<string, unknown> = {},
      token = bearer,
      error?: string
    ): Promise<T> {
      const r = await post('/api/graphql/2026-11-01', { query, variables }, token);
      assert.equal(r.status, 200, await r.clone().text());
      const result = (await r.json()) as {
        data: T;
        errors?: { message: string; extensions?: { code: string } }[];
      };
      if (error) {
        assert.equal(result.errors?.[0]?.extensions?.code, error, JSON.stringify(result));
      } else assert.equal(result.errors, undefined, JSON.stringify(result.errors));
      return result.data;
    }
    async function call<T>(
      name: string,
      type: string,
      input: unknown,
      select: string,
      token = bearer,
      error?: string
    ) {
      const data = await gql<Record<string, T>>(
        'mutation($input:' +
          type +
          '!){' +
          name +
          '(input:$input)' +
          (select ? '{' + select + '}' : '') +
          '}',
        { input },
        token,
        error
      );
      return data?.[name];
    }
    const calendar = async (fromDay: string, toDay: string, token = bearer) =>
      (
        await gql<{ schedule: Item[] }>(
          'query($a:String!,$b:String!){schedule(fromDay:$a,toDay:$b){' + fields + '}}',
          { a: fromDay, b: toDay },
          token
        )
      ).schedule;
    const get = async (v: Fixture, date: string) => {
      const row = (await calendar(date, date)).find((i) => i.id === v.id);
      assert(row);
      return row;
    };
    const crew = async (name: string) =>
      (
        await call<{ id: string }>(
          'saveDispatchCrew',
          'DispatchCrewInput',
          { commandId: randomUUID(), name },
          'id name'
        )
      ).id;
    const closedWork = await gql<{ schedule: { id: string; canEdit: boolean; canAssign: boolean }[] }>(
      'query($day:String!){schedule(fromDay:$day,toDay:$day){id canEdit canAssign}}',
      { day: start }
    );
    const closedItem = closedWork.schedule.find((item) => item.id === routeCompleted.id);
    assert.deepEqual(
      closedItem,
      { id: routeCompleted.id, canEdit: false, canAssign: false },
      'Completed visits should not offer edit or assignment commands.'
    );
    const append = {
      commandId: randomUUID(),
      kind: 'event',
      title: 'Dispatch handoff',
      day: following,
      timezone: 'Etc/UTC',
      durationMinutes: 15,
    };
    const [firstEvent, sameEvent] = await Promise.all(
      [0, 1].map(() => call<Item>('createCalendarItem', 'DispatchCreateInput', append, fields))
    );
    assert.deepEqual(firstEvent, sameEvent, 'Simultaneous retries must return the same event.');
    const attempted = await Promise.all(
      [10, 20].map(async (durationMinutes) => {
        const input = {
          commandId: randomUUID(),
          itemId: firstEvent.id,
          expectedVersion: firstEvent.version,
          durationMinutes,
        };
        const response = await post(
          '/api/graphql/2026-11-01',
          {
            query: 'mutation($input: DispatchMoveInput!){ moveScheduleItem(input:$input){version} }',
            variables: { input },
          },
          bearer
        );
        assert.equal(response.status, 200);
        return (await response.json()) as {
          data?: { moveScheduleItem?: { version: number } };
          errors?: { extensions: { code: string } }[];
        };
      })
    );
    assert.equal(
      attempted.filter((r) => r.data?.moveScheduleItem?.version === firstEvent.version + 1).length,
      1
    );
    assert.equal(attempted.filter((r) => r.errors?.[0].extensions.code === 'CONFLICT').length, 1);
    const south = await crew('South crew'),
      north = await crew('North crew');
    const roster = (memberId: string, crewId: string) =>
      call(
        'moveCrewMember',
        'DispatchMembershipInput',
        { commandId: randomUUID(), memberId, crewId },
        'crews{id memberIds}'
      );
    await roster(lee, south);
    await roster(jo, north);
    for (const [v, crewId] of [
      [oldWork, south],
      [newWork, north],
      [pastWork, south]
    ] as const)
      await call(
        'assignCrew',
        'DispatchAssignCrewInput',
        { commandId: randomUUID(), itemId: v.id, crewIds: [crewId], expectedVersion: 1 },
        fields
      );
    const historic = await get(pastWork, prior),
      unrelated = await get(independent, start);
    for (const memberId of [lee, jo])
      await call(
        'setDispatchHours',
        'DispatchHoursInput',
        {
          commandId: randomUUID(),
          memberId,
          timezone: 'Etc/UTC',
          windows: Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, start: '08:00', end: '18:00' }))
        },
        ''
      );
    for (const [name, memberId, hour, minutes, kind] of [
      ['Morning visit', lee, '08:00', 60, 'task'],
      ['Afternoon visit', jo, '11:30', 60, 'task'],
      ['Nonblocking event', lee, '09:00', 150, 'event']
    ] as const) {
      await call(
        'createCalendarItem',
        'DispatchCreateInput',
        {
          commandId: randomUUID(),
          kind,
          title: name,
          day: start,
          startsAt: at(hour),
          durationMinutes: minutes,
          timezone: 'Etc/UTC',
          memberIds: [memberId],
          propertyId: props[0]
        },
        fields
      );
    }
    const slots = (
      await gql<{ findTeamTime: { startsAt: string; endsAt: string; travelSeconds: number }[] }>(
        'query($input:DispatchFindInput!){findTeamTime(input:$input){startsAt endsAt travelSeconds}}',
        {
          input: {
            date: start,
            memberIds: [lee, jo],
            propertyId: props[1],
            durationMinutes: 120,
            earliest: '09:00',
            latest: '11:30',
            excludeItemId: fixed.id
          }
        }
      )
    ).findTeamTime;
    assert.deepEqual(
      slots.map((s) => s.startsAt),
      [at('09:15')]
    );
    assert(slots[0].travelSeconds > 0);
    assert.equal(slots[0].endsAt, at('11:15'));
    const move = {
      commandId: randomUUID(),
      itemId: fixed.id,
      day: start,
      startsAt: slots[0].startsAt,
      durationMinutes: 60,
      expectedVersion: 1
    };
    const moved = await call<Item>('moveScheduleItem', 'DispatchMoveInput', move, fields);
    assert.deepEqual(await call<Item>('moveScheduleItem', 'DispatchMoveInput', move, fields), moved);
    const resized = await call<Item>(
      'moveScheduleItem',
      'DispatchMoveInput',
      { commandId: randomUUID(), itemId: fixed.id, durationMinutes: 120, expectedVersion: moved.version },
      fields
    );
    assert.equal(resized.endsAt, slots[0].endsAt);
    await call(
      'moveScheduleItem',
      'DispatchMoveInput',
      { ...move, commandId: randomUUID() },
      fields,
      bearer,
      'CONFLICT'
    );
    for (let d = 0; d < 8; d++)
      for (const [n, pin] of [
        [0, 'first'],
        [3, 'last']
      ] as const)
        await call(
          'pinRouteEndpoint',
          'DispatchPinInput',
          {
            commandId: randomUUID(),
            memberId: routeWorker,
            day: day(start, d),
            visitId: routeDays[d][n].visitId,
            pin
          },
          routeFields
        );
    const routes = async () =>
      (
        await gql<{ dispatchRoutes: Route[] }>(
          'query($from:String!,$to:String!,$m:ID!){dispatchRoutes(fromDay:$from,toDay:$to,memberId:$m){' +
            routeFields +
            '}}',
          { from: start, to: day(start, 7), m: routeWorker }
        )
      ).dispatchRoutes;
    const before = await routes();
    assert.deepEqual(
      before[0].stops.map((s) => s.visitId),
      [0, 2, 1, 3].map((n) => routeDays[0][n].visitId)
    );
    const optimize = { commandId: randomUUID(), memberId: routeWorker, fromDay: start, days: 7 };
    await call(
      'optimizeAnytimeRoutes',
      'DispatchOptimizeInput',
      optimize,
      routeFields,
      fieldToken,
      'FORBIDDEN'
    );
    await call(
      'optimizeAnytimeRoutes',
      'DispatchOptimizeInput',
      { ...optimize, days: 8 },
      routeFields,
      bearer,
      'INVALID_INPUT'
    );
    const optimized = await call<Route[]>(
      'optimizeAnytimeRoutes',
      'DispatchOptimizeInput',
      optimize,
      routeFields
    );
    assert.equal(optimized.length, 7);
    for (const [d, r] of optimized.entries()) {
      assert.deepEqual(
        r.stops.map((s) => s.visitId),
        routeDays[d].map((v) => v.visitId)
      );
      assert.deepEqual(
        r.stops.map((s) => s.pin),
        ['first', null, null, 'last']
      );
      assert(r.stops.slice(1).every((s) => Number(s.distanceMeters) > 0));
    }
    const wholeTeam={commandId:randomUUID(),memberId:null,fromDay:start,days:7};
    const optimizedTeam=await call<Route[]>('optimizeAnytimeRoutes','DispatchOptimizeInput',wholeTeam,routeFields);
    assert.deepEqual(optimizedTeam.filter(route=>route.memberId===routeWorker),optimized);
    assert(optimizedTeam.some(route=>route.memberId===jo && route.stops.some(stop=>stop.visitId===solo.visitId)));
    assert(optimizedTeam.some(route=>route.memberId===lee && route.stops.some(stop=>stop.visitId===independent.visitId)));
    assert.deepEqual(await call<Route[]>('optimizeAnytimeRoutes','DispatchOptimizeInput',wholeTeam,routeFields),optimizedTeam);
    assert.deepEqual((await routes())[7], before[7]);
    assert.equal((await get(routeFixed, start)).startsAt, at('12:00'));
    assert.equal(
      (
        await db.query('SELECT position FROM dispatch_stops WHERE tenant_id=$1 AND visit_id=$2', [
          tenant,
          routeFixed.visitId
        ])
      ).rows[0].position,
      2
    );
    await roster(lee, north);
    assert.deepEqual((await get(oldWork, start)).memberIds, []);
    assert.deepEqual((await get(newWork, start)).memberIds, [lee, jo].sort());
    assert.deepEqual(await get(pastWork, prior), historic);
    assert.deepEqual(await get(independent, start), unrelated);
    const unstaffed = await call<Item>(
      'assignWorkers',
      'DispatchAssignInput',
      { commandId: randomUUID(), itemId: solo.id, expectedVersion: 1, memberIds: [] },
      fields
    );
    const backlog = async () =>
      (await gql<{ unscheduledBacklog: Item[] }>('{unscheduledBacklog{' + fields + '}}')).unscheduledBacklog;
    assert((await backlog()).some((i) => i.id === solo.id));
    const old = await get(oldWork, start),
      bulk = [
        { itemId: solo.id, expectedVersion: unstaffed.version, day: following, memberIds: [jo] },
        { itemId: old.id, expectedVersion: old.version, day: following, memberIds: [lee] }
      ];
    await call(
      'bulkChangeSchedule',
      'DispatchBulkInput',
      { commandId: randomUUID(), changes: [bulk[0], { ...bulk[1], expectedVersion: old.version + 1 }] },
      fields,
      bearer,
      'CONFLICT'
    );
    assert.deepEqual(await get(solo, start), unstaffed);
    await call('bulkChangeSchedule', 'DispatchBulkInput', { commandId: randomUUID(), changes: bulk }, fields);
    assert.equal((await get(solo, following)).day, following);
    assert(!(await backlog()).some((i) => i.id === solo.id));
    assert.deepEqual(await get(independent, start), unrelated);
    const filtered = await calendar(start, start, fieldToken);
    assert(filtered.some((i) => i.id === fixed.id));
    assert(!filtered.some((i) => i.id === routeFixed.id));
    const sheet = await fetch(base + '/v1/schedule/day-sheet.pdf?day=' + start + '&memberId=' + lee, {
      headers: { authorization: 'Bearer ' + bearer }
    });
    assert.equal(sheet.status, 200, await sheet.clone().text());
    assert.match(sheet.headers.get('content-type') ?? '', /pdf/);
    const pdf = Buffer.from(await sheet.arrayBuffer());
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    const extracted = spawnSync('pdftotext', ['-', '-'], { input: pdf, encoding: 'utf8' });
    assert.equal(extracted.status, 0, String(extracted.error ?? extracted.stderr));
    assert.match(extracted.stdout, /Irrigation repair/);
    assert.match(extracted.stdout, /North crew sprinkler audit/);
    assert.match(extracted.stdout, /Lee Harper/);
    assert.match(extracted.stdout, /9:15/);
    assert.match(extracted.stdout, /11:15/);
    assert.doesNotMatch(extracted.stdout, /Delivery at noon|Hedge service|Former crew work/);
    // Master property order governs open work after a mid-day disruption, independent of completed or timed stop ranks.
    const masterQuery =
      'query($m:ID!){masterRoute(memberId:$m){revision stops{propertyId position address}}}';
    const originalMaster = (await gql<{ masterRoute: { revision: string } }>(masterQuery, { m: routeWorker }))
      .masterRoute;
    const propertyOrder = [props[3], props[2], props[1], props[0]];
    const masterInput = {
      commandId: randomUUID(),
      memberId: routeWorker,
      expectedRevision: originalMaster.revision,
      propertyIds: propertyOrder
    };
    const master = await call<{ revision: string; stops: { propertyId: string }[] }>(
      'saveMasterRoute',
      'DispatchMasterInput',
      masterInput,
      'revision stops{propertyId position}'
    );
    assert.deepEqual(
      master.stops.map((s) => s.propertyId),
      propertyOrder
    );
    assert.notEqual(master.revision, originalMaster.revision);
    await call(
      'saveMasterRoute',
      'DispatchMasterInput',
      { ...masterInput, commandId: randomUUID() },
      'revision',
      bearer,
      'CONFLICT'
    );
    const replan = () =>
      call<Route>(
        'replanRemainingStops',
        'DispatchReplanInput',
        { commandId: randomUUID(), day: start, memberId: routeWorker },
        routeFields
      );
    assert.deepEqual(
      (await replan()).stops.map((s) => s.visitId),
      [0, 2, 1, 3].map((n) => routeDays[0][n].visitId)
    );
    const removed = await get(routeDays[0][2], start);
    await call(
      'moveScheduleItem',
      'DispatchMoveInput',
      { commandId: randomUUID(), itemId: removed.id, expectedVersion: removed.version, day: null },
      fields
    );
    assert.deepEqual(
      (await replan()).stops.map((s) => s.visitId),
      [0, 1, 3].map((n) => routeDays[0][n].visitId)
    );
    for (const [v, rank] of [
      [routeFixed, 2],
      [routeCompleted, 4]
    ] as const)
      assert.equal(
        (
          await db.query('SELECT position FROM dispatch_stops WHERE tenant_id=$1 AND visit_id=$2', [
            tenant,
            v.visitId
          ])
        ).rows[0].position,
        rank
      );
    assert.deepEqual((await routes())[7], before[7]);
    await gql(masterQuery, { m: routeWorker }, fieldToken, 'FORBIDDEN');
    const mapQuery='query($day:String!){scheduleMap(fromDay:$day,toDay:$day){id day latitude longitude}}';
    const pins=(await gql<{scheduleMap:{id:string;day:string|null;latitude:number;longitude:number}[]}>(mapQuery,{day:start})).scheduleMap;
    const undated=pins.find(item=>item.id===removed.id);assert.equal(undated?.day,null);assert.equal(undated?.latitude,42.006);
    assert(!(await gql<{scheduleMap:{id:string}[]}>(mapQuery,{day:start},fieldToken)).scheduleMap.some(item=>item.id===removed.id));
    const top = await visit('Backlog restoration', following, props[0], []);
    const lower = await visit('Backlog repair', day(start, 2), props[1], []);
    for (const [v, price] of [
      [top, 39000],
      [lower, 2450]
    ] as const)
      await db.query(
        `INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor)
      VALUES($1,$2,0,'Site work',1,$3,1000)`,
        [tenant, v.jobId, price]
      );
    await db.query(
      `INSERT INTO schedule_items(tenant_id,kind,title,duration_minutes,tzid,state,created_by)
      SELECT $1,'task','Stock prep '||seq,10,'Etc/UTC','open',$2 FROM generate_series(1,162) seq`,
      [tenant, admin]
    );
    const bq =
      'query($input:DispatchBacklogInput!){backlogPage(input:$input){totalCount nextCursor canSortByValue items{item{id version title} clientName valueMinor currency backlogRank createdAt}}}';
    type BackPage = {
      totalCount: number;
      nextCursor: string | null;
      canSortByValue: boolean;
      items: {
        item: { id: string; version: number; title: string };
        clientName: string | null;
        valueMinor: string | null;
        currency: string | null;
        backlogRank: string;
        createdAt: string;
      }[];
    };
    const page = async (input: Record<string, unknown>, token = bearer) =>
      (await gql<{ backlogPage: BackPage }>(bq, { input }, token)).backlogPage;
    const byValue = await page({ sort: 'value', limit: 2 });
    assert.deepEqual(
      byValue.items.map((i) => [i.item.id, i.valueMinor, i.currency]),
      [
        [top.id, '39000', 'USD'],
        [lower.id, '2450', 'USD']
      ]
    );
    assert.equal(byValue.items[0].clientName, 'Green Street Properties');
    const byClient = await page({ sort: 'client', limit: 10 });
    assert.equal(byClient.items[0].clientName, 'Green Street Properties');
    const byDate = await page({ sort: 'date', limit: 100, workKinds: ['visit'] });
    assert(
      byDate.items.findIndex((i) => i.item.id === top.id) <
        byDate.items.findIndex((i) => i.item.id === lower.id)
    );
    const allIds: string[] = [];
    let next: string | null = null,
      first: BackPage | undefined,
      last: BackPage;
    do {
      last = await page({ sort: 'manual', limit: 31, after: next, workKinds: ['task'] });
      first ??= last;
      allIds.push(...last.items.map((r) => r.item.id));
      next = last.nextCursor;
    } while (next);
    assert.equal(allIds.length, 162);
    assert.equal(new Set(allIds).size, first.totalCount);
    assert.equal(first.items[0].backlogRank, '1');
    assert.equal(last.items.at(-1)?.backlogRank, '162');
    await gql(
      bq,
      { input: { sort: 'date', after: first.nextCursor, workKinds: ['task'] } },
      bearer,
      'INVALID_INPUT'
    );
    const a = first.items[0].item,
      b = last.items.at(-1)!.item;
    const rankChange = {
      commandId: randomUUID(),
      itemId: b.id,
      expectedVersion: b.version,
      anchorId: a.id,
      anchorVersion: a.version,
      placement: 'before'
    };
    await call('reorderBacklog', 'DispatchRankInput', rankChange, 'id version');
    assert.deepEqual(
      (await page({ sort: 'manual', limit: 2, workKinds: ['task'] })).items.map((r) => r.item.id),
      [b.id, a.id]
    );
    await call(
      'reorderBacklog',
      'DispatchRankInput',
      { ...rankChange, commandId: randomUUID() },
      'id',
      bearer,
      'CONFLICT'
    );
    const scoped = await page({ sort: 'date', limit: 100 }, fieldToken);
    assert(!scoped.canSortByValue);
    assert(scoped.items.every((r) => r.valueMinor === null && r.currency === null));
    assert(!scoped.items.some((r) => r.item.id === top.id));
    await gql(bq, { input: { sort: 'value', limit: 2 } }, fieldToken, 'FORBIDDEN');
    await verifyAssignedArrival({
      fixture,
      api: server,
      tenant,
      client,
      tech: lee,
      name: 'Lee Harper',
      longitude: -71,
      ...newWork,
      itemId: newWork.id,
      call: (name, type, input, fields = 'id') => call(name, type, input, fields),
    });
  } finally {
    await db.query('ROLLBACK');
    db.release();
    if (server) await server.close();
    await Promise.all([fixture.end(), api.end(), ident.end()]);
  }
});
