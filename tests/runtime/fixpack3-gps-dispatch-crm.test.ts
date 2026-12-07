import { LocalBookingRoutes } from '../../packages/domains/src/booking-routing.ts';
import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { drainServiceNotices } from '../../services/worker/src/service-notices.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';

import { seedFieldDay } from '../../apps/mobile/tests/seed-field-day.ts';

test('Fix Pack 3 native arrival, CRM and dispatch', async (suite) => {
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    db = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    worker = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL, options: '-c role=fsm_worker_runtime' }),
    identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const api = await buildServer({ appPool: db, identityPool: identity });
  suite.after(async () => {
    await api.close();
    await Promise.all([fixture.end(), db.end(), identity.end(), worker.end()]);
  });
  const tenant = uuid(),
    password = 'Field test ' + uuid();
  await fixture.query(
    "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Warehouse Services','US','USD','UTC')",
    [tenant],
  );
  await fixture.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now(),NULL,'[)'),49900)",
    [tenant],
  );
  async function member(role: string) {
    const id = uuid(),
      email = id + '@example.test';
    await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      id,
      email,
      await hashPassword(password),
    ]);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$2,$3,$4,'active')",
      [tenant, id, role === 'owner' ? 'Office' : 'Alex', role],
    );
    const response = await api.inject({
      method: 'POST',
      url: '/v1/session/login',
      payload: { tenantId: tenant, email, password },
    });
    assert.equal(response.statusCode, 200, response.body);
    return { id, token: response.json().accessToken as string };
  }
  const owner = await member('owner'),
    tech = await member('field_crew'),
    seed = await seedFieldDay(fixture, tenant);
  const query = (sql: string, args: unknown[] = []) => fixture.query(sql, [tenant, ...args]);
  async function graph(
    q: string,
    variables: Record<string, unknown> = {},
    token = owner.token,
    expectedError?: string,
  ) {
    const r = await api.inject({
      method: 'POST',
      url: GRAPHQL_PATH,
      headers: { authorization: 'Bearer ' + token },
      payload: { query: q, variables },
    });
    assert.equal(r.statusCode, 200, r.body);
    const out = r.json();
    if (expectedError) assert.equal(out.errors?.[0]?.extensions?.code, expectedError, r.body);
    else assert(!out.errors, r.body);
    return out.data;
  }
  async function call(
    name: string,
    type: string,
    input: object,
    fields = 'id',
    token = owner.token,
    expectedError?: string,
  ) {
    return (
      await graph(
        'mutation($i:' + type + '!){' + name + '(input:$i)' + (fields ? ' {' + fields + '}' : '') + '}',
        { i: input },
        token,
        expectedError,
      )
    )?.[name];
  }

  const date = new Date().toISOString().slice(0, 10);
  const version = async (item: string) =>
    (await query('SELECT version::int FROM schedule_items WHERE tenant_id=$1 AND id=$2', [item])).rows[0]
      .version;
  await suite.test(
    'native phone GPS supplies driving ETA, live position and a revision-bound public profile',
    async () => {
      await query(
        'UPDATE schedule_assignments SET member_id=$3 WHERE tenant_id=$1 AND schedule_item_id=$2 AND member_id=$4',
        [seed.today.item, tech.id, owner.id],
      );
      const contact = uuid();
      await query(
        `INSERT INTO contacts(tenant_id,id,client_id,display_name,communication_preferences) VALUES($1,$2,$3,'Customer','{"smsAllowed":true}')`,
        [contact, seed.client],
      );
      await query(
        "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'phone','+12065550207',true)",
        [contact],
      );
      const photo = await call(
        'updateTechnicianProfile',
        'TechnicianProfileInput',
        {
          requestId: uuid(),
          memberId: tech.id,
          technicianBio: 'Licensed technician.',
          avatarBase64:
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgaGgAAAGEAQFWjyAjAAAAAElFTkSuQmCC',
        },
        'avatarAssetId',
      );
      const point = { latitude: 44.52, longitude: -73.25 };
      const report = (latitude: number) =>
        call(
          'reportTechnicianLocation',
          'TechnicianLocationInput',
          { ...point, latitude, accuracyMeters: 5 },
          '',
          tech.token,
        );
      assert.equal(await report(point.latitude), true);
      const markers = (await graph('{fleetMapMarkers}')).fleetMapMarkers;
      assert(
        markers.some(
          (m: { provider: string; latitude: number }) =>
            m.provider === 'Phone GPS' && m.latitude === point.latitude,
        ),
      );
      const input = {
        commandId: uuid(),
        scheduleId: seed.today.id,
        expectedRevision: await version(seed.today.item),
        contactId: contact,
        channel: 'sms',
        includeLiveLink: true,
        etaMinutes: 55,
      };
      const result = await call('sendOnMyWay', 'NoticeInput', input, 'id trackingUrl etaMinutes');
      const eta = Math.ceil(
        (await new LocalBookingRoutes().seconds(point, { latitude: 44.478, longitude: -73.211 })) / 60,
      );
      assert.equal(result.etaMinutes, eta);
      const path = '/public' + new URL(result.trackingUrl).pathname;
      const status = await api.inject({ method: 'GET', url: path });
      assert.equal(status.statusCode, 200, status.body);
      const a = status.json();
      assert.deepEqual(a.destination, { latitude: 44.478, longitude: -73.211 });
      assert.deepEqual(a.route, [point, { latitude: a.destination.latitude, longitude: point.longitude }, a.destination]);
      assert.equal(a.latitude, point.latitude);
      assert.equal(a.longitude, point.longitude);
      assert.equal(a.technician.displayName, 'Alex');
      assert.equal(a.technician.bio, 'Licensed technician.');
      assert.equal(a.technician.photoRef, photo.avatarAssetId);
      assert.match(a.technician.avatarUrl, /^data:image\/jpeg;base64,/);
      await drainServiceNotices(worker, tenant);
      const delivered = await query(
        `SELECT mail.body FROM service_notice_deliveries d JOIN service_notice_sim_mailbox mail
         ON (mail.tenant_id,mail.id)=(d.tenant_id,d.id) WHERE d.tenant_id=$1 AND d.notice_id=$2`,
        [result.id],
      );
      assert(delivered.rows[0]?.body.includes(result.trackingUrl), 'The customer SMS includes the tracking link');
      await report(44.51);
      assert.equal((await api.inject({ method: 'GET', url: path })).json().latitude, 44.51);
      assert.deepEqual(await call('sendOnMyWay', 'NoticeInput', input, 'id trackingUrl etaMinutes'), result);
      await query('UPDATE schedule_items SET version=version+1 WHERE tenant_id=$1 AND id=$2', [
        seed.today.item,
      ]);
      assert.equal((await api.inject({ method: 'GET', url: path })).statusCode, 404);
    },
  );
  await suite.test(
    'unserialized equipment can be serviced from a property or job and appears in the warranty worklist',
    async () => {
      const propertyId = seed.property;
      const create = () =>
        call(
          'createPropertyEquipment',
          'CreatePropertyEquipmentInput',
          {
            requestId: uuid(),
            propertyId,
            model: 'Valve',
            serialNumber: null,
            warrantyExpiresOn: '2027-01-15',
          },
          'id serialNumber',
        );
      const a = await create(),
        b = await create();
      assert.notEqual(a.id, b.id);
      assert.equal(a.serialNumber, null);
      for (const jobId of [undefined, seed.job])
        await call('recordEquipmentService', 'EquipmentServiceInput', {
          requestId: uuid(),
          jobId,
          propertyId,
          equipmentId: a.id,
          eventKind: 'inspection',
          performedOn: date,
          description: 'Checked pressure.',
        });
      assert.equal(
        (await query('SELECT FROM equipment_history WHERE tenant_id=$1 AND equipment_id=$2', [a.id]))
          .rowCount,
        2,
      );
      const warranties = async (d: string) =>
        (await graph('query($d:String!){listExpiringEquipmentWarranties(beforeDate:$d){id clientId}}', { d }))
          .listExpiringEquipmentWarranties;
      assert.deepEqual(
        (await warranties('2027-01-16')).map((r: { id: string }) => r.id).sort(),
        [a.id, b.id].sort(),
      );
      assert.deepEqual(await warranties('2027-01-15'), []);
    },
  );
  await suite.test('tag filters and division pickers resolve the records edited by staff', async () => {
    await call(
      'bulkTagClients',
      'BulkTagClientsInput',
      { requestId: uuid(), clientIds: [seed.client], add: ['Priority'], remove: [] },
      '',
    );
    const directory = (await graph('query($tag:String){staffClientDirectory(tag:$tag)}', { tag: 'Priority' }))
      .staffClientDirectory;
    assert.deepEqual(
      directory.rows.map((r: { id: string }) => r.id),
      [seed.client],
    );
    assert(directory.tags.includes('Priority'));
    const filter =
      'query($i:BusinessUnitRecordFilter!){businessUnitRecords(input:$i){id name businessUnitId}}';
    assert.equal(
      (await graph(filter, { i: { kind: 'client', search: 'Field test' } })).businessUnitRecords[0].id,
      seed.client,
    );
    const unit = await call('saveBusinessUnit', 'BusinessUnitInput', {
      commandId: uuid(),
      code: 'SVC',
      name: 'Service',
    });
    for (const [kind, id] of [
      ['client', seed.client],
      ['job', seed.job],
      ['member', tech.id],
    ]) {
      await call('assignRecordBusinessUnit', 'AssignBusinessUnitInput', {
        commandId: uuid(),
        recordKind: kind,
        recordId: id,
        businessUnitId: unit.id,
      });
      assert.equal(
        (await graph(filter, { i: { kind, recordId: id } })).businessUnitRecords[0].businessUnitId,
        unit.id,
      );
    }
    for (const kind of ['invoice', 'quote', 'warehouse', 'phone'])
      assert(Array.isArray((await graph(filter, { i: { kind } })).businessUnitRecords));
    const choices = await graph('{dispatchProChoices{visits{id jobId itemId version directMemberIds}}}');
    assert(choices.dispatchProChoices.visits.some((v: { id: string }) => v.id === seed.today.id));
    await call(
      'bulkTagClients',
      'BulkTagClientsInput',
      { requestId: uuid(), clientIds: [seed.client], add: [], remove: ['Priority'] },
      '',
    );
    assert.equal((await graph('query{staffClientDirectory(tag:"Priority")}')).staffClientDirectory.total, 0);
  });
  await suite.test('archive and restore the selected property with revision protection', async () => {
    let revision = (
      await query('SELECT revision FROM properties WHERE tenant_id=$1 AND id=$2', [seed.property])
    ).rows[0].revision;
    for (const op of ['archiveProperty', 'restoreProperty']) {
      const r = await call(
        op,
        'ArchivePropertyInput',
        { requestId: uuid(), propertyId: seed.property, clientId: seed.client, expectedRevision: revision },
        'id revision archivedAt',
      );
      assert.equal(!!r.archivedAt, op === 'archiveProperty');
      assert.equal(r.revision, ++revision);
      const { clientDetail } = await graph('query($c:ID!){clientDetail(clientId:$c){properties{id}}}', {
        c: seed.client,
      });
      assert.equal(
        clientDetail.properties.some((p: { id: string }) => p.id === seed.property),
        op === 'restoreProperty',
      );
    }
  });
  await suite.test(
    'depot endpoints determine stop order and flexible visits rebalance across days',
    async () => {
      const from = '2027-02-01',
        visitIds = [seed.changed, seed.tomorrow, seed.other];
      for (const [k, v] of visitIds.entries()) {
        const prop = uuid();
        await query(
          "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code,location) VALUES($1,$2,$3,'Depot test','Burlington','US',ST_SetSRID(ST_MakePoint($4,44),4326))",
          [prop, seed.client, -73 + k * 0.1],
        );
        await query('UPDATE schedule_items SET property_id=$3,local_day=$4 WHERE tenant_id=$1 AND id=$2', [
          v.item,
          prop,
          from,
        ]);
        await query(
          'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
          [v.item, owner.id],
        );
      }
      const startPoint = { latitude: 44, longitude: -72.79 },
        endPoint = { latitude: 44, longitude: -73.01 };
      const optimize = (days: number, rebalanceDays = false) =>
        call(
          'optimizeAnytimeRoutes',
          'DispatchOptimizeInput',
          { commandId: uuid(), memberId: owner.id, fromDay: from, days, startPoint, endPoint, rebalanceDays },
          'day stops{visitId distanceMeters}',
        );
      const first = await optimize(1);
      assert.deepEqual(
        first[0].stops.map((s: { visitId: string }) => s.visitId),
        visitIds.map((v) => v.id).reverse(),
      );
      assert(first[0].stops[0].distanceMeters > 0);
      await query("INSERT INTO dispatch_worker_hours(tenant_id,member_id,weekday,local_start,local_end,timezone) VALUES($1,$2,1,'09:00','17:00','America/New_York')",[owner.id]);
      assert.deepEqual((await optimize(2,true)).map((r: {stops:unknown[]})=>r.stops.length),[3]);
      await query("INSERT INTO dispatch_worker_hours(tenant_id,member_id,weekday,local_start,local_end,timezone) VALUES($1,$2,2,'09:00','17:00','America/New_York')",[owner.id]);
      const timeOff = uuid();
      await query(`INSERT INTO schedule_items(tenant_id,id,kind,title,local_day,starts_at,ends_at,tzid,duration_minutes,state) VALUES
        ($1,$2,'event','Time off','2027-02-02','2027-02-02 09:00 America/New_York','2027-02-02 17:00 America/New_York','America/New_York',480,'open')`,[timeOff]);
      await query('INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)',[timeOff,owner.id]);
      assert.deepEqual((await optimize(2,true)).map((r: {stops:unknown[]})=>r.stops.length),[3]);
      await query("UPDATE schedule_items SET state='cancelled' WHERE tenant_id=$1 AND id=$2",[timeOff]);
      const result = await optimize(2, true);
      assert.equal((await query("SELECT FROM audit_events WHERE tenant_id=$1 AND event_type='visit.rescheduled' AND safe_diff->>'toDay'='2027-02-02'")).rowCount,1);
      assert.deepEqual(result.map((r: { stops: unknown[] }) => r.stops.length).sort(), [1, 2]);
      assert.equal(
        (
          await query(
            "SELECT FROM schedule_items WHERE tenant_id=$1 AND local_day='2027-02-02' AND id=ANY($2)",
            [visitIds.map((v) => v.item)],
          )
        ).rowCount,
        1,
      );
    },
  );
  await suite.test('assignment enforces job skills and permits an explicit dispatcher override', async () => {
    await call('setJobRequiredSkills', 'JobSkillsInput', {
      commandId: uuid(),
      jobId: seed.job,
      skills: [{ skillKey: 'pressure', minProficiency: 3 }],
    });
    const input = {
      itemId: seed.other.item,
      expectedVersion: await version(seed.other.item),
      memberIds: [tech.id],
    };
    await call(
      'assignWorkers',
      'DispatchAssignInput',
      { commandId: uuid(), ...input },
      'id',
      owner.token,
      'CONFLICT',
    );
    const r = await call(
      'assignWorkers',
      'DispatchAssignInput',
      { commandId: uuid(), ...input, overrideSkillCheck: true },
      'id memberIds',
    );
    assert.deepEqual(r.memberIds, [tech.id]);
  });
  await suite.test('reopening an invoice retracts unpaid invoice and source-job earnings', async () => {
    const invoice = uuid();
    await query(
      "INSERT INTO invoices(tenant_id,id,number,client_id,state,currency,issued_on) VALUES($1,$2,'TEST-1',$3,'paid','USD',current_date)",
      [invoice, seed.client],
    );
    await query(
      "INSERT INTO invoice_sources(tenant_id,invoice_id,job_id,tax_fingerprint) VALUES($1,$2,$3,'test')",
      [invoice, seed.job],
    );
    for (const trigger of ['invoice_paid', 'job_completed']) {
      const rule = uuid();
      await query(
        "INSERT INTO commission_rules(tenant_id,id,name,trigger_event,mode,flat_amount_minor) VALUES($1,$2,$3,$3,'flat',100)",
        [rule, trigger],
      );
      await query(
        `INSERT INTO commission_entries(tenant_id,rule_id,member_id,invoice_id,job_id,status,currency,basis_amount_minor,commission_amount_minor,calculation_detail,earned_on)
        VALUES($1,$2,$3,$4,$5,$6,'USD',100,100,'{}',current_date)`,
        [
          rule,
          tech.id,
          trigger === 'invoice_paid' ? invoice : null,
          trigger === 'job_completed' ? seed.job : null,
          trigger === 'job_completed' ? 'approved' : 'pending',
        ],
      );
    }
    await query("UPDATE invoices SET state='issued' WHERE tenant_id=$1 AND id=$2", [invoice]);
    assert.equal(
      (await query("SELECT FROM commission_entries WHERE tenant_id=$1 AND status='void'")).rowCount,
      2,
    );
  });
});