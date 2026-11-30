import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { Pool } from 'pg';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';
import { buildServer } from '../../services/api/src/server.ts';

test('OPS041/052/053 personal filters, revocable scoped iCal and authorized multipage day sheets', async (t) => {
  const uid = randomUUID,
    tenant = uid(),
    owner = uid(),
    field = uid(),
    crew = uid(),
    client = uid(),
    property = uid(),
    job = uid();
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    app = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const server = await buildServer({ appPool: app, identityPool: identity });
  const origin = await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await server.close();
    await Promise.all([admin.end(), app.end(), identity.end()]);
  });
  const password = 'Schedule ' + uid(),
    hash = await hashPassword(password);
  await admin.query(
    "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Lake maintenance','US','USD','America/New_York')",
    [tenant],
  );
  await admin.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now()-interval '1 day',null,'[)'),13900)",
    [tenant],
  );
  for (const [m, role, name] of [
    [owner, 'owner', 'Dispatcher'],
    [field, 'field_crew', 'Morgan'],
  ]) {
    const id = uid();
    await admin.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      id,
      m + '@example.test',
      hash,
    ]);
    await admin.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,$4,$5,'active')",
      [tenant, m, id, name, role],
    );
  }
  const day = (await admin.query("SELECT to_char(now() AT TIME ZONE 'America/New_York','YYYY-MM-DD') d"))
    .rows[0].d as string;
  const shift = (d: number) => new Date(Date.parse(day + 'T12:00Z') + d * 864e5).toISOString().slice(0, 10);
  await admin.query("INSERT INTO crews(tenant_id,id,name) VALUES($1,$2,'Lake crew')", [tenant, crew]);
  await admin.query(
    "INSERT INTO crew_memberships(tenant_id,crew_id,member_id,joined_at) VALUES($1,$2,$3,now()-interval '1 day')",
    [tenant, crew, field],
  );
  await admin.query(
    "INSERT INTO clients(tenant_id,id,kind,display_name) VALUES($1,$2,'person','Private customer')",
    [tenant, client],
  );
  await admin.query(
    "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'4478 Juniper Lane','Lake Town','US')",
    [tenant, property, client],
  );
  const instructions =
    Array.from({ length: 140 }, (_, i) => 'Procedure ' + (i + 1) + ' inspect the mesh filter.').join('\n') +
    '\nEnd of procedure.';
  await admin.query(
    "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,instructions,status,currency) VALUES($1,$2,$3,$4,900,'one_off','Maintenance',$5,'active','USD')",
    [tenant, job, client, property, instructions],
  );
  await admin.query(
    "INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor) VALUES($1,$2,1,'Service',2,8990,4333)",
    [tenant, job],
  );
  const make = async (title: string, delta: number, kind: string, m: string, at?: string) => {
    const id = uid();
    await admin.query(
      `INSERT INTO schedule_items(tenant_id,id,kind,title,local_day,duration_minutes,tzid,state,starts_at,ends_at,property_id)
   VALUES($1,$2,$3,$4,$5,30,'America/New_York','open',$6::timestamptz,$6::timestamptz+interval '30 min',$7)`,
      [tenant, id, kind, title, shift(delta), at ?? null, property],
    );
    await admin.query(
      'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)',
      [tenant, id, m],
    );
    return id;
  };
  const route = uid(),
    visit1 = uid(),
    visit2 = uid(),
    a = await make('Zebra filter', 0, 'visit', field),
    b = await make('Acorn filter', 0, 'visit', field);
  await admin.query(
    'INSERT INTO visits(tenant_id,id,job_id,schedule_item_id,one_off_slot) VALUES($1,$2,$3,$4,1),($1,$5,$3,$6,2)',
    [tenant, visit1, job, a, visit2, b],
  );
  await admin.query(
    'INSERT INTO schedule_crews(tenant_id,schedule_item_id,crew_id) VALUES($1,$2,$3),($1,$4,$3)',
    [tenant, a, crew, b],
  );
  await admin.query('INSERT INTO dispatch_routes(tenant_id,id,member_id,route_day) VALUES($1,$2,$3,$4)', [
    tenant,
    route,
    field,
    day,
  ]);
  await admin.query(
    'INSERT INTO dispatch_stops(tenant_id,route_id,visit_id,position) VALUES($1,$2,$3,1),($1,$2,$4,2)',
    [tenant, route, visit1, visit2],
  );
  // The same visits can appear on another worker's route in the opposite order.
  const otherRoute = uid();
  await admin.query('INSERT INTO dispatch_routes(tenant_id,id,member_id,route_day) VALUES($1,$2,$3,$4)', [
    tenant,
    otherRoute,
    owner,
    day,
  ]);
  await admin.query(
    'INSERT INTO dispatch_stops(tenant_id,route_id,visit_id,position) VALUES($1,$2,$4,1),($1,$2,$3,2)',
    [tenant, otherRoute, visit1, visit2],
  );
  const long = 'Riego, línea; este\n' + 'Árbol '.repeat(35),
    timed = await make(long, 0, 'task', field, day + 'T16:00Z');
  await make('Within two weeks', -14, 'task', field);
  await make('Within twenty weeks', 140, 'task', field);
  await make('Old appointment', -15, 'task', field);
  await make('Too distant', 141, 'task', field);
  await make('Unselected type', 1, 'event', field);
  await make('Dispatcher only', 0, 'task', owner);
  const login = async (m: string) => {
    const res = await fetch(origin + '/v1/session/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: tenant, email: m + '@example.test', password }),
    });
    assert.equal(res.status, 200);
    return ((await res.json()) as { accessToken: string }).accessToken;
  };
  const ownerToken = await login(owner),
    fieldToken = await login(field);
  const graphql = async (token: string, query: string, variables: Record<string, unknown> = {}) => {
    const res = await fetch(origin + GRAPHQL_PATH, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    return res.json() as Promise<{ data: any; errors?: { message: string; extensions: { code: string } }[] }>;
  };
  const expectData = (r: Awaited<ReturnType<typeof graphql>>) => {
    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
    return r.data;
  };
  const q = 'query{calendarPreferences{revision layout workKinds visibleMembers colors{key color}}}',
    mutation =
      'mutation($input:CalendarPreferencesInput!){saveCalendarPreferences(input:$input){revision layout colors{key color}}}';
  await t.test('personal optimistic calendar preferences', async () => {
    const p = {
      layout: 'day',
      workKinds: ['task', 'visit'],
      visibleMembers: [field],
      colors: [{ key: 'member:' + field, color: '#224466' }],
      expectedRevision: 0,
    };
    assert.equal(expectData(await graphql(ownerToken, q)).calendarPreferences.revision, 0);
    assert.equal(
      expectData(await graphql(ownerToken, mutation, { input: p })).saveCalendarPreferences.revision,
      1,
    );
    assert.equal(
      expectData(await graphql(ownerToken, mutation, { input: p })).saveCalendarPreferences.revision,
      1,
    );
    assert.equal(
      (await graphql(ownerToken, mutation, { input: { ...p, layout: 'month' } })).errors?.[0].extensions.code,
      'CONFLICT',
    );
    assert.deepEqual(expectData(await graphql(ownerToken, q)).calendarPreferences, {
      revision: 1,
      layout: 'day',
      workKinds: ['visit', 'task'],
      visibleMembers: [field],
      colors: p.colors,
    });
    assert.equal(expectData(await graphql(fieldToken, q)).calendarPreferences.revision, 0);
    assert.equal(
      (await graphql(fieldToken, mutation, { input: { ...p, visibleMembers: [owner] } })).errors?.[0]
        .extensions.code,
      'INVALID_INPUT',
    );
  });
  const issue =
    'mutation($input:CalendarFeedInput!){issueCalendarFeed(input:$input){path feed{id provider}}}';
  const revoke = 'mutation($id:ID!){revokeCalendarFeed(id:$id){id revokedAt}}';
  const input = { commandId: uid(), provider: 'outlook', audience: 'permitted', kinds: ['task', 'visit'] };
  await t.test(
    'published iCal has stable read-only credentials, bounded horizon, live/grant ceilings and private event projection',
    async () => {
      const issued = expectData(await graphql(fieldToken, issue, { input })).issueCalendarFeed;
      assert.deepEqual(expectData(await graphql(fieldToken, issue, { input })).issueCalendarFeed, issued);
      assert.equal(
        (await graphql(fieldToken, issue, { input: { ...input, provider: 'apple' } })).errors?.[0].extensions
          .code,
        'CONFLICT',
      );
      const load = async () => {
        const res = await fetch(origin + issued.path);
        assert.equal(res.status, 200, await res.clone().text());
        assert.match(res.headers.get('content-type')!, /^text\/calendar/);
        return res.text();
      };
      const body = await load(),
        unfolded = body.replace(/\r\n /g, '');
      assert.match(body, /BEGIN:VCALENDAR\r\n/);
      assert.ok(body.split('\r\n').every((line) => Buffer.byteLength(line) <= 75));
      assert.match(unfolded, /SUMMARY:Riego\\, línea\\; este\\nÁrbol/);
      assert.ok(body.includes('UID:' + timed + '@fieldwork.schedule'));
      assert.ok(body.includes('DTSTART:' + day.replaceAll('-', '') + 'T160000Z'));
      assert.ok(body.includes('SUMMARY:Within two weeks'));
      assert.ok(body.includes('SUMMARY:Within twenty weeks'));
      assert.doesNotMatch(
        unfolded,
        /Dispatcher only|Old appointment|Too distant|Unselected type|Juniper Lane|Private customer|Service total|Procedure 1/,
      );
      assert.equal(await load(), body);
      assert.equal((await fetch(origin + issued.path, { method: 'POST' })).status, 404);
      assert.equal((await fetch(origin + issued.path.replace(tenant, uid()))).status, 404);
      assert.equal(
        (await fetch(origin + issued.path.replace(/[0-9a-f]{64}\.ics$/, 'a'.repeat(64) + '.ics'))).status,
        404,
      );
      assert.equal(
        (await graphql(ownerToken, revoke, { id: issued.feed.id })).errors?.[0].extensions.code,
        'NOT_FOUND',
      );
      assert.equal(
        (
          await fetch(origin + '/v1/session/logout', {
            method: 'POST',
            headers: { authorization: 'Bearer ' + fieldToken },
          })
        ).status,
        204,
      );
      assert.equal(await load(), body);
      await admin.query("UPDATE tenants SET access_state='restricted' WHERE id=$1", [tenant]);
      assert.equal((await fetch(origin + issued.path)).status, 404);
      await admin.query("UPDATE tenants SET access_state='open' WHERE id=$1", [tenant]);
      await admin.query("UPDATE members SET role_key='admin' WHERE tenant_id=$1 AND id=$2", [tenant, field]);
      assert.doesNotMatch(await load(), /Dispatcher only/);
      await admin.query(
        "UPDATE members SET state='deactivated',deactivated_at=now() WHERE tenant_id=$1 AND id=$2",
        [tenant, field],
      );
      assert.equal((await fetch(origin + issued.path)).status, 404);
      await admin.query(
        "UPDATE members SET state='active',deactivated_at=null,role_key='field_crew' WHERE tenant_id=$1 AND id=$2",
        [tenant, field],
      );
      await load();
      const token = await login(field);
      expectData(await graphql(token, revoke, { id: issued.feed.id }));
      assert.equal((await fetch(origin + issued.path)).status, 404);
      const broad = expectData(
        await graphql(ownerToken, issue, { input: { ...input, commandId: uid() } }),
      ).issueCalendarFeed;
      assert.match(await (await fetch(origin + broad.path)).text(), /Zebra filter/);
      await admin.query(
        "INSERT INTO member_permissions(tenant_id,member_id,capability,action,effect,scope,changed_by) VALUES($1,$2,'schedule','read','allow','assigned',$2)",
        [tenant, owner],
      );
      const reduced = await (await fetch(origin + broad.path)).text();
      assert.match(reduced, /Dispatcher only/);
      assert.doesNotMatch(reduced, /Zebra filter/);
      await admin.query(
        "DELETE FROM member_permissions WHERE tenant_id=$1 AND member_id=$2 AND capability='schedule' AND action='read'",
        [tenant, owner],
      );
    },
  );
  await t.test(
    'day sheet prints selected day and crew in route order with permission-masked details and multipage text',
    async () => {
      const path = '/v1/schedule/day-sheet.pdf?day=' + day + '&crewId=' + crew;
      const pdf = async (token: string, url: string) => {
        const res = await fetch(origin + url, { headers: { authorization: 'Bearer ' + token } });
        assert.equal(res.status, 200, await res.clone().text());
        assert.equal(res.headers.get('content-type'), 'application/pdf');
        const bytes = Buffer.from(await res.arrayBuffer());
        assert.equal(bytes.subarray(0, 4).toString(), '%PDF');
        const proc = spawnSync('pdftotext', ['-', '-'], { input: bytes, encoding: 'utf8' });
        assert.equal(proc.status, 0, proc.stderr);
        return proc.stdout;
      };
      const ownerPdf = await pdf(ownerToken, path);
      for (const value of [
        'Lake crew',
        day,
        'Zebra filter',
        'Acorn filter',
        'Private customer',
        '4478 Juniper Lane',
        'Service total: USD 179.80',
        'End of procedure.',
      ])
        assert.ok(ownerPdf.includes(value), value);
      assert.ok(ownerPdf.indexOf('Zebra filter') < ownerPdf.indexOf('Acorn filter'));
      assert.ok(ownerPdf.split('\f').length > 3);
      assert.doesNotMatch(ownerPdf, /Dispatcher only|Within twenty weeks|43.33/);
      const fieldPdf = await pdf(await login(field), path);
      assert.match(fieldPdf, /End of procedure/);
      assert.doesNotMatch(fieldPdf, /Service total|179.80|43.33|Dispatcher only/);
      assert.match(await pdf(ownerToken, path.replace(day, shift(30))), /No scheduled work/);
      assert.equal((await fetch(origin + path)).status, 401);
      assert.equal(
        (
          await fetch(origin + path.replace(crew, uid()), {
            headers: { authorization: 'Bearer ' + ownerToken },
          })
        ).status,
        403,
      );
      assert.ok(
        expectData(
          await graphql(
            ownerToken,
            'query($day:String!){printableDaySheet(day:$day){mediaType contentBase64}}',
            { day },
          ),
        ).printableDaySheet.contentBase64.startsWith('JVBER'),
      );
    },
  );
  await t.test('Google compatibility limit is distinct from generic iCal publication', async () => {
    await admin.query(
      "INSERT INTO schedule_items(tenant_id,kind,title,local_day,duration_minutes,tzid,state) SELECT $1,'reminder','Sample '||n,$2,5,'America/New_York','open' FROM generate_series(1,1112) n",
      [tenant, day],
    );
    for (const [provider, expected] of [
      ['google', 1111],
      ['generic', 1112],
    ] as const) {
      const issued = expectData(
        await graphql(ownerToken, issue, {
          input: { ...input, commandId: uid(), provider, kinds: ['reminder'] },
        }),
      ).issueCalendarFeed;
      const r = await fetch(origin + issued.path);
      assert.equal(r.status, 200);
      const b = await r.text();
      assert.equal(b.split('BEGIN:VEVENT').length - 1, expected);
    }
  });
});
