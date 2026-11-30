import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';

interface Published {
  formId: string;
  token: string;
  version: number;
}
interface Confirmation {
  requestId: string;
  status: string;
  jobId: string | null;
  visitId: string | null;
  assessmentId: string | null;
  scheduleItemId: string | null;
}
interface Receipt {
  requestId: string;
  receiptToken: string;
  status: string;
  booking: Confirmation;
}
interface IntakeDetail {
  id: string;
  status: string;
  clientId: string;
  propertyId: string;
  answers: Record<string, string>;
  uploads: { assetId: string; questionId: string; mimeType: string; byteCount: number }[];
  duplicateCandidateIds: string[];
}
const day = '2027-02-01'; // Monday. Booking time is pinned on the service pool, independent of login/session expiry.
const time = (hhmm: string) => day + 'T' + hhmm + ':00.000Z';
const confirmationFields = 'requestId status jobId visitId assessmentId scheduleItemId';

function url(variable: string) {
  const value = process.env[variable];
  assert(value, 'The disposable database harness must supply ' + variable);
  return value;
}

test('E2E-01 • Lead to scheduled work via staff GraphQL and the published customer form', async () => {
  const fixture = new Pool({ connectionString: url('FSM_TEST_DATABASE_URL') });
  const appPool = new Pool({
    connectionString: url('FSM_DATABASE_URL'),
    options: '-c fsm.booking_as_of=' + time('07:00')
  });
  const identityPool = new Pool({ connectionString: url('FSM_IDENTITY_DATABASE_URL') });
  const tenant = randomUUID(),
    worker = randomUUID(),
    owner = randomUUID(),
    ownerIdentity = randomUUID(),
    workerIdentity = randomUUID();
  const password = 'E2E-01 ' + randomUUID(),
    ownerEmail = 'owner-' + tenant + '@example.test',
    leadEmail = 'lead-' + tenant + '@example.test';
  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    // Only preconditions are seeded. Every workflow transition below crosses the ordinary network boundary.
    const db = await fixture.connect();
    try {
      await db.query('BEGIN');
      await db.query(
        "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Cedar Garden Service','US','USD','Etc/UTC')",
        [tenant]
      );
      await db.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3),($4,$5,$3)', [
        ownerIdentity,
        ownerEmail,
        await hashPassword(password),
        workerIdentity,
        'worker-' + tenant + '@example.test'
      ]);
      await db.query(
        `INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at) VALUES
        ($1,$2,$3,'Owner','owner','active',NOW()),($1,$4,$5,'Field tech','field_crew','active',NOW())`,
        [tenant, owner, ownerIdentity, worker, workerIdentity]
      );
      await db.query(
        `INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
        VALUES($1,'Connect',5,'paid','month_to_month',tstzrange(now()-interval '1 day',null,'[)'),19900)`,
        [tenant]
      );
      for (const [kind, start, end] of [
        ['task', '09:00', '10:00'],
        ['event', '09:00', '11:00']
      ]) {
        const inserted = await db.query<{ id: string }>(
          `INSERT INTO schedule_items(tenant_id,kind,title,local_day,starts_at,ends_at,duration_minutes,tzid,state)
          VALUES($1,$2,$3,$4,$5,$6,$7,'Etc/UTC','open') RETURNING id`,
          [tenant, kind, 'Preexisting ' + kind, day, time(start), time(end), kind === 'task' ? 60 : 120]
        );
        await db.query(
          'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)',
          [tenant, inserted.rows[0].id, worker]
        );
      }
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }

    server = await buildServer({ appPool, identityPool });
    const origin = await server.listen({ host: '127.0.0.1', port: 0 });
    function post(path: string, body: unknown, token?: string) {
      return fetch(origin + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
        body: JSON.stringify(body)
      });
    }
    const login = await post('/v1/session/login', { tenantId: tenant, email: ownerEmail, password });
    assert.equal(login.status, 200);
    const { accessToken } = (await login.json()) as { accessToken: string };
    async function graph<T>(query: string, variables: Record<string, unknown>) {
      const response = await post('/api/graphql/2026-11-01', { query, variables }, accessToken);
      assert.equal(response.status, 200);
      const result = (await response.json()) as { data?: T; errors?: unknown };
      assert.equal(result.errors, undefined, JSON.stringify(result.errors));
      assert(result.data);
      return result.data;
    }
    async function mutate<T>(name: string, type: string, input: unknown, fields: string): Promise<T> {
      const data = await graph<Record<string, T>>(
        'mutation($input:' + type + '!){' + name + '(input:$input){' + fields + '}}',
        { input }
      );
      return data[name];
    }
    async function body<T>(r: Response, status: number): Promise<T> {
      const text = await r.text();
      assert.equal(r.status, status, text.substring(0, 1000));
      return JSON.parse(text) as T;
    }
    const lead = await mutate<{ id: string; lifecycle: string }>(
      'createClient',
      'CreateClientInput',
      {
        requestId: randomUUID(),
        displayName: 'Private Verified Garden Owner',
        kind: 'person',
        lifecycle: 'lead',
        contact: {
          displayName: 'Confidential Billing Contact',
          billingContact: true,
          methods: [{ kind: 'email', value: leadEmail, primary: true }]
        }
      },
      'id lifecycle'
    );
    assert.equal(lead.lifecycle, 'lead');
    const service = await mutate<{ id: string }>(
      'setBookableService',
      'SetBookableServiceInput',
      {
        commandId: randomUUID(),
        name: 'Seasonal garden inspection',
        durationMinutes: 30,
        quantityAllowed: true,
        published: true,
        unitPriceMinor: '4500'
      },
      'id'
    );
    const imageQuestion = randomUUID(),
      noteQuestion = randomUUID();
    const common = {
      accentColor: '#284d36',
      timezone: 'Etc/UTC',
      slotIntervalMinutes: 30,
      leadMinutes: 0,
      workWindows: [{ memberId: worker, isoWeekday: 1, localStart: '09:00', localEnd: '13:00' }],
      serviceArea: {
        type: 'Polygon',
        coordinates: [
          [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 1],
            [0, 0]
          ]
        ]
      }
    };
    const assessment = await mutate<Published>(
      'publishBookingForm',
      'PublishBookingFormInput',
      {
        ...common,
        commandId: randomUUID(),
        name: 'Garden assessment',
        slug: 'garden-assessment',
        bookingType: 'assessment',
        approvalRequired: true,
        pages: [
          {
            heading: 'Description',
            questions: [{ id: noteQuestion, label: 'What needs attention?', kind: 'text', required: true }]
          },
          {
            heading: 'Photos',
            questions: [{ id: imageQuestion, label: 'Garden photo', kind: 'images', required: true }]
          }
        ]
      },
      'formId token version'
    );
    const direct = await mutate<Published>(
      'publishBookingForm',
      'PublishBookingFormInput',
      {
        ...common,
        commandId: randomUUID(),
        name: 'Garden service',
        slug: 'garden-service',
        bookingType: 'service',
        approvalRequired: false,
        serviceIds: [service.id],
        pages: [{ heading: 'Book service', questions: [] }]
      },
      'formId token version'
    );
    const page = (f: Published) => '/public/forms/' + f.token;
    for (const f of [assessment, direct]) {
      const form = await body<{
        name: string;
        businessName: string;
        accentColor: string;
        version: number;
        pages: unknown[];
      }>(await fetch(origin + page(f)), 200);
      assert.equal(form.businessName, 'Cedar Garden Service');
      assert.equal(form.accentColor, common.accentColor);
      assert.equal(form.version, f.version);
      assert.equal(form.pages.length, f === assessment ? 2 : 1);
    }

    const photo = await readFile(new URL('./fixtures/inspection-flower.jpg', import.meta.url));
    const utm = {
      source: 'garden-club',
      medium: 'email',
      campaign: 'winter-survey',
      term: 'flower-care',
      content: 'request-photo'
    };
    const address = {
      line: '14 Garden Road',
      city: 'Fieldtown',
      country: 'US',
      region: 'NY',
      postalCode: '10001',
      latitude: 0.5,
      longitude: 0.5
    };
    const assessmentSummary = 'Assess hedge and flower bed';
    const assessmentSubmission = {
      name: 'Submitted garden customer',
      email: leadEmail,
      submissionKey: randomUUID(),
      version: assessment.version,
      summary: assessmentSummary,
      address,
      utm,
      answers: { [noteQuestion]: 'Check the yellow flowers' },
      photos: [
        {
          questionId: imageQuestion,
          name: 'inspection-flower.jpg',
          mimeType: 'image/jpeg',
          base64: photo.toString('base64')
        }
      ],
      booking: { startsAt: time('11:00'), memberId: worker }
    };
    const receipt = await body<Receipt>(await post(page(assessment) + '/requests', assessmentSubmission), 201);
    assert.equal(receipt.status, 'pending_assessment');
    const publicText = JSON.stringify(receipt);
    for (const secret of [
      lead.id,
      'Private Verified Garden Owner',
      'Confidential Billing Contact',
      leadEmail,
      'duplicateCandidate',
      'clientId',
      'propertyId'
    ]) {
      assert.ok(!publicText.includes(secret), 'Public confirmation revealed private CRM attributes');
    }
    async function detail(requestId: string) {
      const data = await graph<{ intakeRequest: IntakeDetail }>(
        `query($id:ID!){intakeRequest(requestId:$id){id status clientId propertyId answers
        uploads{assetId questionId mimeType byteCount} duplicateCandidateIds}}`,
        { id: requestId }
      );
      return data.intakeRequest;
    }
    const initial = await detail(receipt.requestId);
    assert.deepEqual(initial.duplicateCandidateIds, [lead.id]);
    assert.notEqual(initial.clientId, lead.id);
    assert.equal(initial.answers[noteQuestion], assessmentSubmission.answers[noteQuestion]);
    assert.equal(initial.uploads.length, 1);
    assert.equal(initial.uploads[0].questionId, imageQuestion);
    assert.equal(initial.uploads[0].byteCount, photo.length);
    assert.equal(initial.uploads[0].mimeType, 'image/jpeg');
    await mutate(
      'reviewIntakeRequest',
      'ReviewIntakeRequestInput',
      {
        requestId: receipt.requestId,
        action: 'match',
        candidateClientId: lead.id
      },
      'id status'
    );
    const linked = await detail(receipt.requestId);
    assert.equal(linked.clientId, lead.id);
    assert.ok(linked.propertyId);
    const approved = await mutate<Confirmation>(
      'reviewAssessmentBooking',
      'ReviewAssessmentBookingInput',
      {
        requestId: receipt.requestId,
        commandId: randomUUID(),
        approve: true
      },
      confirmationFields
    );
    assert.equal(approved.status, 'scheduled');
    assert.equal(approved.assessmentId, receipt.booking.assessmentId);

    const services = [{ serviceId: service.id, quantity: 1 }];
    const slots = await body<{ slots: { startsAt: string; endsAt: string; memberId: string }[] }>(
      await post(page(direct) + '/slots', {
        fromDay: day,
        days: 1,
        latitude: 0.5,
        longitude: 0.5,
        services
      }),
      200
    );
    assert(!slots.slots.some((s) => s.startsAt === time('09:00') || s.startsAt === time('09:30')));
    assert(
      slots.slots.some(
        (s) => s.memberId === worker && s.startsAt === time('10:00') && s.endsAt === time('10:30')
      )
    );
    assert(!slots.slots.some((s) => s.startsAt === time('11:00')));
    const directInput = (submissionKey: string) => ({
      submissionKey,
      version: direct.version,
      name: 'Public booking customer',
      email: submissionKey + '@example.test',
      summary: 'Book direct garden service',
      address,
      answers: {},
      services,
      booking: { startsAt: time('10:00'), memberId: worker }
    });
    const outside = directInput(randomUUID());
    const rejected = await body<{ error: { code: string } }>(
      await post(page(direct) + '/requests', {
        ...outside,
        address: { ...address, latitude: 2, longitude: 2 }
      }),
      422
    );
    assert.equal(rejected.error.code, 'OUTSIDE_AREA');
    const count = async (table: 'jobs' | 'requests' | 'visits' | 'outbox_events') =>
      Number(
        (
          await fixture.query<{ n: number }>('SELECT count(*)::int n FROM ' + table + ' WHERE tenant_id=$1', [
            tenant
          ])
        ).rows[0].n
      );
    assert.equal(await count('jobs'), 0);
    assert.equal(await count('requests'), 1);
    const contenders = [directInput(randomUUID()), directInput(randomUUID())];
    const raced = await Promise.all(contenders.map((input) => post(page(direct) + '/requests', input)));
    assert.deepEqual(raced.map((r) => r.status).sort(), [201, 409]);
    const winner = raced.findIndex((r) => r.status === 201);
    const serviceReceipt = await body<Receipt>(raced[winner], 201);
    assert(serviceReceipt.booking.jobId && serviceReceipt.booking.visitId);
    const conflict = await body<{ error: { code: string } }>(raced[1 - winner], 409);
    assert.equal(conflict.error.code, 'NO_AVAILABILITY');
    const priorEvents = await count('outbox_events');
    assert.deepEqual(
      await body<Receipt>(await post(page(direct) + '/requests', contenders[winner]), 201),
      serviceReceipt
    );
    assert.equal(await count('jobs'), 1);
    assert.equal(await count('visits'), 1);
    assert.equal(await count('outbox_events'), priorEvents);

    const completed = await mutate<Confirmation>(
      'completeAssessment',
      'CompleteAssessmentInput',
      { requestId: receipt.requestId, commandId: randomUUID() },
      confirmationFields
    );
    assert.equal(completed.status, 'assessed');
    const convert = {
      requestId: receipt.requestId,
      target: 'job',
      startsAt: time('12:00'),
      memberId: worker,
      commandId: randomUUID()
    };
    const leadBeforeJob = await fixture.query<{ lifecycle: string; converted_at: Date | null }>(
      'SELECT lifecycle,converted_at FROM clients WHERE tenant_id=$1 AND id=$2',
      [tenant, lead.id]
    );
    assert.deepEqual(leadBeforeJob.rows, [{ lifecycle: 'lead', converted_at: null }]);
    const job = await mutate<{ targetId: string; requestId: string }>(
      'convertRequest',
      'ConvertRequestInput',
      convert,
      'targetId requestId'
    );
    const lifecycle = async () =>
      (
        await fixture.query<{ lifecycle: string; converted_at: Date; revision: string }>(
          'SELECT lifecycle,converted_at,revision FROM clients WHERE tenant_id=$1 AND id=$2',
          [tenant, lead.id]
        )
      ).rows[0];
    const firstConversion = await lifecycle();
    assert.equal(firstConversion.lifecycle, 'client');
    assert(firstConversion.converted_at);
    const eventCount = await count('outbox_events');
    assert.deepEqual(await mutate('convertRequest', 'ConvertRequestInput', convert, 'targetId requestId'), job);
    assert.deepEqual(await lifecycle(), firstConversion);
    assert.equal(await count('outbox_events'), eventCount);
    assert.equal(await count('jobs'), 2);
    assert.equal(await count('visits'), 2);
    const persisted = await fixture.query<{
      client_id: string;
      request_id: string;
      property_id: string;
      content: Buffer;
      starts_at: Date;
    }>(
      `
      SELECT j.client_id,j.request_id,j.property_id,i.content,s.starts_at FROM jobs j
      JOIN visits v ON (v.tenant_id,v.job_id)=(j.tenant_id,j.id) JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
      JOIN request_uploads u ON (u.tenant_id,u.request_id)=(j.tenant_id,j.request_id)
      JOIN intake_image_content i ON (i.tenant_id,i.id)=(u.tenant_id,u.asset_id)
      WHERE j.tenant_id=$1 AND j.id=$2`,
      [tenant, job.targetId]
    );
    assert.equal(persisted.rowCount, 1);
    assert.equal(persisted.rows[0].request_id, receipt.requestId);
    assert.equal(persisted.rows[0].client_id, lead.id);
    assert.equal(persisted.rows[0].property_id, linked.propertyId);
    assert.equal(persisted.rows[0].starts_at.toISOString(), time('12:00'));
    assert.deepEqual(persisted.rows[0].content, photo);
    const fetchPhoto = await fetch(
      origin + '/v1/requests/' + receipt.requestId + '/uploads/' + initial.uploads[0].assetId,
      { headers: { authorization: 'Bearer ' + accessToken } }
    );
    assert.equal(fetchPhoto.status, 200);
    assert.match(fetchPhoto.headers.get('content-type') ?? '', /^image\/jpeg/);
    assert.deepEqual(Buffer.from(await fetchPhoto.arrayBuffer()), photo);
    const currentReceipt = await body<Confirmation>(
      await post(page(assessment) + '/receipt', {
        requestId: receipt.requestId,
        receiptToken: receipt.receiptToken
      }),
      200
    );
    assert.equal(currentReceipt.jobId, job.targetId);
    assert.equal(currentReceipt.status, 'converted');
    const mismatched = await body<{ error: { code: string } }>(
      await post(page(direct) + '/receipt', {
        requestId: receipt.requestId,
        receiptToken: receipt.receiptToken
      }),
      404
    );
    assert.equal(mismatched.error.code, 'NOT_FOUND');
    const noticeFeed = await body<{ id: string; requestId: string; kind: string; readAt: string | null }[]>(
      await fetch(origin + '/v1/me/booking-notifications', {
        headers: { authorization: 'Bearer ' + accessToken }
      }),
      200
    );
    assert.deepEqual(
      noticeFeed.filter((n) => n.requestId === serviceReceipt.requestId).map((n) => n.kind),
      ['confirmed']
    );
    assert.deepEqual(
      noticeFeed
        .filter((n) => n.requestId === receipt.requestId)
        .map((n) => n.kind)
        .sort(),
      ['confirmed', 'confirmed', 'pending_assessment']
    );
    const notice = noticeFeed.find((n) => n.requestId === serviceReceipt.requestId);
    assert(notice);
    assert.equal(notice.readAt, null);
    const readNotice = await body<{ id: string; readAt: string }>(
      await post('/v1/me/booking-notifications/' + notice.id + '/read', {}, accessToken),
      200
    );
    assert.equal(readNotice.id, notice.id);
    assert(Number.isFinite(Date.parse(readNotice.readAt)));
    assert.deepEqual(
      await body(await post('/v1/me/booking-notifications/' + notice.id + '/read', {}, accessToken), 200),
      readNotice
    );
    const crm = await graph<{
      clientDetail: { lifecycle: string; attributions: (typeof utm)[]; properties: { id: string }[] };
    }>(
      'query($id:ID!){clientDetail(clientId:$id){lifecycle attributions{source medium campaign term content} properties{id}}}',
      { id: lead.id }
    );
    assert.equal(crm.clientDetail.lifecycle, 'client');
    assert(crm.clientDetail.properties.some((p) => p.id === linked.propertyId));
    assert(
      crm.clientDetail.attributions.some((a) =>
        Object.keys(utm).every((k) => a[k as keyof typeof utm] === utm[k as keyof typeof utm])
      )
    );
    const notifications = await fixture.query<{ requestId: string; count: number }>(
      `SELECT payload->>'bookingId' AS "requestId",count(*)::int AS count
      FROM outbox_events WHERE tenant_id=$1 AND topic='booking.confirmed' GROUP BY payload->>'bookingId'`,
      [tenant]
    );
    assert.equal(notifications.rows.find((n) => n.requestId === serviceReceipt.requestId)?.count, 1);
    assert.equal(notifications.rows.find((n) => n.requestId === receipt.requestId)?.count, 2); // assessment approval plus its first scheduled job
  } finally {
    await server?.close();
    await Promise.all([fixture.end(), appPool.end(), identityPool.end()]);
  }
});
