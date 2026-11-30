import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { drainVehicleArrivals } from '../../services/worker/src/vehicle-sms.ts';

function pool(variable: string, role?: string) {
  assert(process.env[variable]);
  return new Pool({ connectionString: process.env[variable], options: role ? '-c role=' + role : undefined });
}
test('Core vehicle installation projects only assigned open work, rechecks call/SMS consent, and delivers a single signed arrival callback', async () => {
  const fixture = pool('FSM_TEST_DATABASE_URL'),
    app = pool('FSM_DATABASE_URL'),
    identity = pool('FSM_IDENTITY_DATABASE_URL'),
    worker = pool('FSM_TEST_DATABASE_URL', 'fsm_worker_runtime');
  const t = randomUUID(),
    m = randomUUID(),
    identityId = randomUUID(),
    client = randomUUID(),
    property = randomUUID(),
    job = randomUUID(),
    contact = randomUUID();
  const phone = '+16175550131',
    email = 'driver-' + t + '@example.test',
    password = randomUUID();
  const rows: string[] = [];
  let http: Awaited<ReturnType<typeof buildServer>> | undefined;
  const previousOrigin = process.env.FSM_API_ORIGIN,
    previousMode = process.env.FSM_VEHICLE_SMS_MODE;
  try {
    await fixture.query(
      "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Oak Field Team','US','USD','Etc/UTC')",
      [t]
    );
    await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      identityId,
      email,
      await hashPassword(password)
    ]);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at) VALUES($1,$2,$3,'Driver','field_crew','active',now())",
      [t, m, identityId]
    );
    await fixture.query(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Core',1,'paid','month_to_month',tstzrange(now()-interval '1 day',null,'[)'),2900)",
      [t]
    );
    await fixture.query(
      "INSERT INTO clients(tenant_id,id,kind,display_name) VALUES($1,$2,'person','Private customer')",
      [t, client]
    );
    await fixture.query(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code,location) VALUES($1,$2,$3,'24 Alder Street','Boston','US',ST_SetSRID(ST_MakePoint(-71.06,42.36),4326)::geography)",
      [t, property, client]
    );
    await fixture.query(
      "INSERT INTO contacts(tenant_id,id,client_id,display_name,communication_preferences) VALUES($1,$2,$3,'Confidential contact','{\"smsAllowed\":true}')",
      [t, contact, client]
    );
    await fixture.query(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'phone',$3,true)",
      [t, contact, phone]
    );
    await fixture.query(
      "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency,instructions) VALUES($1,$2,$3,$4,1,'one_off','Service order','active','USD','Unpublished alarm code 0567')",
      [t, job, client, property]
    );
    for (const [i, title] of [
      'Morning fitting',
      'Afternoon check',
      'Assigned tomorrow',
      'Unassigned route',
      'Completed work'
    ].entries()) {
      const item = randomUUID(),
        v = randomUUID();
      rows.push(v);
      await fixture.query(
        "INSERT INTO schedule_items(tenant_id,id,kind,title,property_id,local_day,duration_minutes,tzid,state) VALUES($1,$2,'visit',$3,$4,current_date+$5::int,30,'Etc/UTC',$6)",
        [t, item, title, property, i === 2 ? 1 : 0, i === 4 ? 'completed' : 'open']
      );
      await fixture.query(
        'INSERT INTO visits(tenant_id,id,job_id,schedule_item_id,one_off_slot) VALUES($1,$2,$3,$4,$5)',
        [t, v, job, item, i + 1]
      );
      if (i !== 3)
        await fixture.query(
          'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)',
          [t, item, m]
        );
    }
    http = await buildServer({ appPool: app, identityPool: identity });
    const origin = await http.listen({ port: 0, host: '127.0.0.1' });
    process.env.FSM_API_ORIGIN = origin;
    process.env.FSM_VEHICLE_SMS_MODE = 'simulator';
    async function post(path: string, value: unknown, token?: string) {
      return fetch(origin + path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: 'Bearer ' + token } : {})
        },
        body: JSON.stringify(value)
      });
    }
    async function body<T>(response: Response, status = 200) {
      const raw = await response.text();
      assert.equal(response.status, status, raw);
      return JSON.parse(raw) as T;
    }
    const login = await body<{ accessToken: string }>(
      await post('/v1/session/login', { tenantId: t, email, password })
    );
    const snapshot = await body<{ deviceId: string; visits: { id: string }[] }>(
      await post(
        '/v1/field/snapshot',
        { installKey: randomUUID(), platform: 'ios', locale: 'en-US' },
        login.accessToken
      )
    );
    const web = await body<{ deviceId: string }>(
      await post(
        '/v1/field/snapshot',
        { installKey: randomUUID(), platform: 'web', locale: 'en' },
        login.accessToken
      )
    );
    const enable = (deviceId: string) =>
      post('/v1/field/vehicle/enable', { deviceId, consent: true }, login.accessToken);
    assert.equal((await enable(web.deviceId)).status, 403);
    const expected = await body<{
      credential: string;
      itinerary: { visits: { id: string; canCall: boolean; canNotify: boolean; latitude: number }[] };
    }>(await enable(snapshot.deviceId));
    const token = expected.credential;
    const itinerary = () =>
      fetch(origin + '/v1/vehicle/itinerary', { headers: { authorization: 'Bearer ' + token } });
    const selection = await body<typeof expected.itinerary>(await itinerary());
    assert.deepEqual(selection.visits.map((v) => v.id).sort(), rows.slice(0, 2).sort());
    assert(selection.visits.every((v) => v.canCall && v.canNotify && v.latitude === 42.36));
    assert(!JSON.stringify(selection).includes('0567'));
    assert(!JSON.stringify(selection).includes(phone));
    assert(!JSON.stringify(selection).includes('Confidential'));
    assert.equal(
      (await fetch(origin + '/v1/me', { headers: { authorization: 'Bearer ' + token } })).status,
      401
    );
    const cmd = randomUUID();
    const action = (visitId: string, kind: string, id = randomUUID()) =>
      post(
        '/v1/vehicle/action',
        { visitId, commandId: id, action: kind, ...(kind === 'notify' ? { etaMinutes: 15 } : {}) },
        token
      );
    assert.equal((await body<{ dial: string }>(await action(rows[0], 'call'))).dial, phone);
    assert.equal((await action(rows[3], 'call')).status, 404);
    const one = await body<{ id: string; state: string }>(await action(rows[0], 'notify', cmd));
    assert.equal(one.state, 'queued');
    assert.deepEqual(await body(await action(rows[0], 'notify', cmd)), one);
    const spoof = await fetch(origin + '/webhooks/vehicle/' + t + '/' + cmd, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-fieldwork-sim-signature': 'forged' },
      body: new URLSearchParams({ MessageSid: 'SM' + cmd.replaceAll('-', ''), MessageStatus: 'delivered' })
    });
    assert.equal(spoof.status, 403);
    await drainVehicleArrivals(worker, t);
    assert.equal(
      (
        await fixture.query('SELECT state FROM vehicle_arrival_messages WHERE tenant_id=$1 AND id=$2', [
          t,
          cmd
        ])
      ).rows[0].state,
      'delivered'
    );
    assert.equal(
      (await fixture.query('SELECT recipient,body FROM vehicle_sms_sim_mailbox WHERE tenant_id=$1', [t]))
        .rows[0].recipient,
      phone
    );
    await body(await action(rows[0], 'notify'));
    assert.equal(
      (await fixture.query('SELECT FROM vehicle_arrival_messages WHERE tenant_id=$1', [t])).rowCount,
      1
    );
    await body(await action(rows[1], 'notify'));
    await fixture.query(
      "INSERT INTO channel_suppressions(tenant_id,address,channel,scope,suppressed_at,reason) VALUES($1,$2,'sms','all',now(),'STOP')",
      [t, phone]
    );
    assert((await body<typeof selection>(await itinerary())).visits.every((v) => !v.canNotify));
    assert.equal((await action(rows[1], 'notify')).status, 403);
    await drainVehicleArrivals(worker, t);
    assert.equal(
      (
        await fixture.query('SELECT state FROM vehicle_arrival_messages WHERE tenant_id=$1 AND visit_id=$2', [
          t,
          rows[1]
        ])
      ).rows[0].state,
      'suppressed'
    );
    await fixture.query(
      `DELETE FROM schedule_assignments a USING visits v
        WHERE v.tenant_id=$1 AND v.id=$2 AND a.tenant_id=v.tenant_id
          AND a.schedule_item_id=v.schedule_item_id AND a.member_id=$3`,
      [t, rows[0], m]
    );
    assert.deepEqual((await body<typeof selection>(await itinerary())).visits.map((v) => v.id), [rows[1]]);
    assert.equal((await action(rows[0], 'call')).status, 404);
    await body(await post('/v1/field/vehicle/disable', { deviceId: snapshot.deviceId }, login.accessToken));
    assert.equal((await itinerary()).status, 401);
    const second = await body<typeof expected>(await enable(snapshot.deviceId));
    await fixture.query(
      `UPDATE vehicle_enrollments SET expires_at=now()-interval '1 second'
        WHERE tenant_id=$1 AND device_id=$2 AND revoked_at IS NULL`,
      [t, snapshot.deviceId]
    );
    const readBound = (credential: string) =>
      fetch(origin + '/v1/vehicle/itinerary', { headers: { authorization: 'Bearer ' + credential } });
    assert.equal((await readBound(second.credential)).status, 401);
    const restored = await body<typeof expected>(await enable(snapshot.deviceId));
    await post('/v1/session/logout', {}, login.accessToken);
    assert.equal((await readBound(restored.credential)).status, 401);
  } finally {
    if (previousOrigin === undefined) delete process.env.FSM_API_ORIGIN;
    else process.env.FSM_API_ORIGIN = previousOrigin;
    if (previousMode === undefined) delete process.env.FSM_VEHICLE_SMS_MODE;
    else process.env.FSM_VEHICLE_SMS_MODE = previousMode;
    if (http) await http.close();
    await Promise.all([fixture.end(), app.end(), identity.end(), worker.end()]);
  }
});
