import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { drainQuoteDelivery } from '../../services/worker/src/quote-delivery.ts';
import { drainRequestAi } from '../../services/worker/src/request-ai.ts';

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
  services?: {name:string;quantity:number;unitDurationMinutes:number;unitPriceMinor:string;currency:string}[];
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
// A future Monday keeps the real-time Hub and the pinned booking clock on the same appointment.
const monday = new Date();
monday.setUTCDate(monday.getUTCDate() + 8 - ((monday.getUTCDay() + 6) % 7) - 1);
const offsetDay = (days: number) => new Date(monday.getTime() + days * 86400000).toISOString().slice(0, 10);
const day = offsetDay(0);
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
  const workerPool = new Pool({
    connectionString: process.env.FSM_WORKER_DATABASE_URL ?? url('FSM_TEST_DATABASE_URL'),
    options: '-c role=fsm_worker_runtime',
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
          hubAccess: true,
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
        allowedPostalCodes: ['10001'],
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
    const scheduleVersion = async () => (await fixture.query(
      'SELECT version::int FROM schedule_items WHERE tenant_id=$1 AND id=$2',
      [tenant,receipt.booking.scheduleItemId]
    )).rows[0].version as number;
    const submissionRevision = await scheduleVersion();
    const priorConfirmation = await fixture.query(
      `INSERT INTO appointment_confirmations(tenant_id,client_id,schedule_item_id,schedule_revision,item_kind,confirmed_by)
       SELECT tenant_id,client_id,$3,$4,'assessment',submitted_contact_id FROM requests
       WHERE tenant_id=$1 AND id=$2 RETURNING id`,
      [tenant, receipt.requestId, receipt.booking.scheduleItemId, submissionRevision]
    );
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
    const matchedRevision = await scheduleVersion();
    assert.equal(matchedRevision, submissionRevision + 1, 'an assessment changes revision when the customer/property changes');
    await mutate('reviewIntakeRequest','ReviewIntakeRequestInput',{requestId:receipt.requestId,action:'match',candidateClientId:lead.id},'id status');
    assert.equal(await scheduleVersion(), matchedRevision, 'replaying the confirmed match must not invalidate the appointment twice');
    // Emulate the previously persisted combination of a new customer and the original schedule revision.
    await fixture.query('UPDATE schedule_items SET version=$3 WHERE tenant_id=$1 AND id=$2', [
      tenant, receipt.booking.scheduleItemId, submissionRevision
    ]);
    const repair = await readFile(new URL('../../db/191-assessment-rematches.sql', import.meta.url), 'utf8');
    await fixture.query(repair);
    assert.equal(await scheduleVersion(), matchedRevision);
    await fixture.query(repair);
    assert.equal(await scheduleVersion(), matchedRevision);
    const original = await fixture.query(
      'SELECT client_id,schedule_revision::int FROM appointment_confirmations WHERE tenant_id=$1 AND id=$2',
      [tenant,priorConfirmation.rows[0].id]
    );
    assert.deepEqual(original.rows[0], { client_id: initial.clientId, schedule_revision: submissionRevision });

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
    const published = await fixture.query("SELECT payload FROM outbox_events WHERE tenant_id=$1 AND topic='booking.confirmed' AND aggregate_id=$2",
      [tenant,approved.scheduleItemId]);
    assert.equal(published.rows[0].payload.revision, matchedRevision);


    const priorStop = await mutate<{ id: string }>(
      'createProperty',
      'CreatePropertyInput',
      {
        requestId: randomUUID(),
        clientId: lead.id,
        addressLine: 'Previous stop',
        city: 'Test',
        countryCode: 'US',
        latitude: 0.51,
        longitude: 0.5,
      },
      'id',
    );
    await fixture.query(
      "UPDATE schedule_items SET property_id=$2, ends_at=$3, duration_minutes=55 WHERE tenant_id=$1 AND title='Preexisting task'",
      [tenant, priorStop.id, time('09:55')],
    );
    const services = [{ serviceId: service.id, quantity: 1 }];
    const slots = await body<{ slots: { startsAt: string; endsAt: string; memberId: string; travelSeconds:number|null }[] }>(
      await post(page(direct) + '/slots', {
        fromDay: day,
        postalCode: address.postalCode,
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
        (s) => s.startsAt === time('10:00') && s.endsAt === time('10:30')
      )
    );
    assert(!slots.slots.some((s) => s.startsAt === time('11:00')));
    assert.ok((slots.slots.find((s) => s.startsAt === time('10:00'))?.travelSeconds ?? 0) > 0);
    const far = await body<{ slots: { startsAt: string }[] }>(
      await post(page(direct) + '/slots', {
        fromDay: day,
        days: 1,
        latitude: 0.8,
        longitude: 0.5,
        postalCode: address.postalCode,
        services,
      }),
      200,
    );
    assert.ok(!far.slots.some((s) => s.startsAt === time('10:00')));
    assert.equal(new Set(slots.slots.map(s => s.startsAt)).size, slots.slots.length);
    assert(slots.slots.every(s => !('memberId' in s)));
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
    const wrongZip = await body<{ error: { code: string } }>(
      await post(page(direct) + '/requests', {
        ...outside,
        address: { ...address, postalCode: '10002' },
      }),
      422,
    );
    assert.equal(wrongZip.error.code, 'OUTSIDE_AREA');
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
    assert.deepEqual(serviceReceipt.services,[{name:'Seasonal garden inspection',quantity:1,unitDurationMinutes:30,unitPriceMinor:'4500',currency:'USD'}]);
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

    async function expectQuoteConversionConflict(requestId: string, existingQuoteCount = 0) {
      const response = await post('/api/graphql/2026-11-01', {
        query: 'mutation($i:ConvertRequestInput!){convertRequest(input:$i){targetId}}',
        variables: {i:{requestId, target:'quote', commandId:randomUUID()}}
      }, accessToken);
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.errors?.[0]?.extensions?.code, 'CONFLICT', JSON.stringify(result));
      assert.equal((await fixture.query('SELECT COUNT(*)::int n FROM quotes WHERE tenant_id=$1 AND request_id=$2', [tenant,requestId])).rows[0].n, existingQuoteCount);
    }
    // Another primary document cannot be created after a service booking, nor while its assessment is live.
    await expectQuoteConversionConflict(serviceReceipt.requestId);
    await expectQuoteConversionConflict(receipt.requestId);
    assert.equal((await detail(receipt.requestId)).status, 'scheduled');
    const completed = await mutate<Confirmation>(
      'completeAssessment',
      'CompleteAssessmentInput',
      { requestId: receipt.requestId, commandId: randomUUID() },
      confirmationFields
    );
    assert.equal(completed.status, 'assessed');
    await fixture.query(
      "INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount) VALUES($1,'sales_pipeline',tstzrange(now()-interval '1 hour',null,'[)'),4900)",
      [tenant]
    );
    const suggestion = await mutate<{ quoteId: string }>(
      'draftQuoteFromRequest', 'RequestAiDraftInput', { requestId: receipt.requestId, commandId: randomUUID() }, 'quoteId'
    );
    type Card = { id: string; requestId: string; quoteId: string | null; workflowStage: string; valueMinor: string | null };
    async function opportunity(requestId = receipt.requestId) {
      const board = await graph<{ pipelineBoard: { items: Card[] } }>(
        'query{pipelineBoard{items{id requestId quoteId workflowStage valueMinor}}}', {}
      );
      const matches = board.pipelineBoard.items.filter((c) => c.requestId === requestId);
      assert.equal(matches.length, 1, 'one opportunity represents this intake request');
      return matches[0];
    }
    const directCard = await opportunity(serviceReceipt.requestId);
    assert.deepEqual([directCard.workflowStage, directCard.valueMinor], ['won', '4500']);
    const bookedOutcome = async () => (await graph<{pipelineOutcomes:{won:number;totals:{currency:string;wonMinor:string}[]}}>(
      'query{pipelineOutcomes(filter:{search:"Public booking customer"}){won totals{currency wonMinor}}}', {}
    )).pipelineOutcomes;
    assert.deepEqual(await bookedOutcome(), {won:1,totals:[{currency:'USD',wonMinor:'4500'}]});
    const proposed = await opportunity();
    assert.equal(proposed.quoteId, suggestion.quoteId);
    assert.equal(proposed.workflowStage, 'draft');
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
    const booked = await opportunity();
    assert.equal(booked.id, proposed.id);
    assert.equal(booked.workflowStage, 'won', 'direct booking wins the request even when an unsent suggestion exists');
    assert.equal(booked.quoteId, null, 'a direct booking does not claim acceptance of the suggested quote');
    const unsent = await fixture.query(
      `SELECT q.request_id,q.status,(SELECT count(*)::int FROM quote_deliveries d WHERE (d.tenant_id,d.quote_id)=(q.tenant_id,q.id)) deliveries,
       (SELECT count(*)::int FROM quote_acceptances a WHERE (a.tenant_id,a.quote_id)=(q.tenant_id,q.id)) acceptances,
       j.request_id job_request,j.quote_id job_quote,r.status request_state FROM quotes q JOIN requests r ON(r.tenant_id,r.id)=(q.tenant_id,q.request_id)
       JOIN jobs j ON(j.tenant_id,j.request_id)=(r.tenant_id,r.id) WHERE q.tenant_id=$1 AND q.id=$2 AND j.id=$3`,
      [tenant, suggestion.quoteId, job.targetId]
    );
    assert.deepEqual(unsent.rows[0], {request_id: receipt.requestId, status: 'draft', deliveries: 0, acceptances: 0,
      job_request: receipt.requestId, job_quote: null, request_state: 'converted'});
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
      schedule_id: string;
      content: Buffer;
      starts_at: Date;
    }>(
      `
      SELECT j.client_id,j.request_id,j.property_id,s.id AS schedule_id,i.content,s.starts_at FROM jobs j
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
    const duplicate = await mutate<{ id: string; revision: number }>(
      'createClient',
      'CreateClientInput',
      {
        requestId: randomUUID(),
        displayName: 'Private Verified Garden Owner',
        kind: 'person',
      },
      'id revision',
    );
    const merged = await mutate<{ primaryId: string; secondaryId: string }>(
      'mergeClients',
      'MergeClientsInput',
      {
        requestId: randomUUID(),
        primaryClientId: lead.id,
        secondaryClientId: duplicate.id,
        expectedPrimaryRevision: Number((await lifecycle()).revision),
        expectedSecondaryRevision: duplicate.revision,
      },
      'primaryId secondaryId',
    );
    assert.deepEqual(merged, { primaryId: lead.id, secondaryId: duplicate.id });
    const field = await mutate<{ id: string }>(
      'defineCustomField',
      'DefineCustomFieldInput',
      {
        requestId: randomUUID(),
        expectedRevision: 0,
        entityKind: 'property',
        name: 'Last inspection',
        fieldType: 'date',
        clientVisible: true,
        reportVisible: true,
        transferable: true,
      },
      'id',
    );
    await mutate(
      'setCustomFieldValue',
      'SetCustomFieldValueInput',
      {
        requestId: randomUUID(),
        definitionId: field.id,
        entityKind: 'property',
        entityId: linked.propertyId,
        expectedRevision: 0,
        date: '2024-02-29',
      },
      'id',
    );
    const fields = await graph<{ recordCustomFields: { value: string }[] }>(
      'query($p:ID!){recordCustomFields(entityKind:property,entityId:$p){value}}',
      { p: linked.propertyId },
    );
    assert.deepEqual(fields.recordCustomFields, [{ value: '2024-02-29' }]);
    const equipment = await mutate<{ id: string }>(
      'createPropertyEquipment',
      'CreatePropertyEquipmentInput',
      {
        requestId: randomUUID(),
        propertyId: linked.propertyId,
        equipmentType: 'Pump',
        model: 'Irrigation pump',
        serialNumber: 'P-001',
      },
      'id',
    );
    await body(await post('/hub/access/request', { tenantId: tenant, email: leadEmail }), 202);
    const message = await fixture.query(
      'SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2 ORDER BY delivered_at DESC LIMIT 1',
      [tenant, leadEmail],
    );
    const proof = /#verify=([^\s]+)/.exec(message.rows[0]?.body_text)?.[1];
    assert.ok(proof);
    const { sessionToken } = await body<{ sessionToken: string }>(
      await post('/hub/access/exchange', { token: proof }),
      200,
    );
    const hub = (path: string) =>
      fetch(origin + '/hub/' + path, { headers: { authorization: 'Bearer ' + sessionToken } });
    const overview = await body<{ upcoming: { id: string; revision: number; kind: string }[] }>(
      await hub('overview'),
      200,
    );
    const appointment = overview.upcoming.find((x) => x.kind === 'visit' && x.id === persisted.rows[0].schedule_id);
    assert.ok(appointment);
    assert.deepEqual(
      await body(
        await post(
          '/hub/appointments/confirm',
          { id: appointment.id, revision: appointment.revision },
          sessionToken,
        ),
        200,
      ),
      { confirmed: true },
    );
    assert.ok(
      (await body<{ id: string }[]>(await hub('equipment'), 200)).some((row) => row.id === equipment.id),
    );
    const inspectionQuote = await mutate<{ id: string; revision: number }>(
      'createQuote', 'CreateQuoteInput', {
        requestId: randomUUID(), clientId: lead.id, propertyId: linked.propertyId,
        lines: [{ name: 'Pump inspection', unitPriceMinor: '4500' }],
      }, 'id revision',
    );
    const recipient = await fixture.query<{ id: string }>(
      `SELECT c.id FROM contacts c JOIN contact_methods m ON (m.tenant_id,m.contact_id)=(c.tenant_id,c.id)
       WHERE c.tenant_id=$1 AND c.client_id=$2 AND c.hub_access AND m.kind='email' AND m.normalized_value=$3`,
      [tenant, lead.id, leadEmail],
    );
    assert.equal(recipient.rowCount, 1);
    await mutate('sendQuote', 'SendQuoteInput', {
      commandId: randomUUID(), quoteId: inspectionQuote.id, expectedRevision: inspectionQuote.revision,
      contactId: recipient.rows[0].id, channel: 'email', includePdf: false, attachmentIds: [],
      reminderDays: [], internalReminderDays: [],
    }, 'id');
    await drainQuoteDelivery(workerPool, tenant);
    const document = await body<{ customFields: { name: string; value: string; unit: string | null }[] }>(
      await hub('documents/quote/' + inspectionQuote.id), 200,
    );
    assert.deepEqual(document.customFields, [{ name: 'Last inspection', value: '2024-02-29', unit: null }]);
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

    // Exercise the independently scheduled worker path as well as the one-off suggestion above.
    await fixture.query("UPDATE subscriptions SET plan='Plus' WHERE tenant_id=$1", [tenant]);
    await mutate('configureRequestAi', 'RequestAiSettingsInput', {
      commandId: randomUUID(), expectedRevision: 0, autoDraft: true, notifyMembers: [], approveChanges: true
    }, 'revision');
    const inquiry = await mutate<{id:string}>('recordInquiry', 'RecordInquiryInput', {
      commandId: randomUUID(), clientId: lead.id, propertyId: linked.propertyId, summary: 'Inspect garden drainage'
    }, 'id');
    assert(await drainRequestAi(workerPool, tenant));
    const generated = await opportunity(inquiry.id);
    assert.equal(generated.workflowStage, 'draft');
    assert.ok(generated.quoteId);
    const branch = await mutate<{targetId:string}>('convertRequest', 'ConvertRequestInput', {
      requestId: inquiry.id, target: 'job', startsAt: offsetDay(7) + 'T11:00:00.000Z', formId: assessment.formId,
      memberId: worker, commandId: randomUUID()
    }, 'targetId');
    assert.equal((await opportunity(inquiry.id)).workflowStage, 'won');
    await expectQuoteConversionConflict(inquiry.id, 1);
    const branchEvidence = await fixture.query(
      `SELECT p.trigger_kind,p.state,q.status,j.quote_id,(SELECT count(*)::int FROM quote_deliveries d WHERE(d.tenant_id,d.quote_id)=(q.tenant_id,q.id)) deliveries
       FROM ai_draft_proposals p JOIN quotes q ON (q.tenant_id,q.id,q.request_id)=(p.tenant_id,p.quote_id,p.request_id)
       JOIN jobs j ON(j.tenant_id,j.request_id)=(p.tenant_id,p.request_id) WHERE p.tenant_id=$1 AND p.request_id=$2 AND j.id=$3`,
      [tenant, inquiry.id, branch.targetId]
    );
    assert.deepEqual(branchEvidence.rows[0], {trigger_kind: 'automatic', state: 'draft', status: 'draft', quote_id: null, deliveries: 0});
    await fixture.query(
      `UPDATE pipeline_opportunities o SET quote_id=$3,workflow_stage='draft',outcome=NULL,closed_at=NULL,stage_id=s.id
       FROM pipeline_stages s WHERE (o.tenant_id,o.request_id)=($1,$2) AND s.tenant_id=o.tenant_id AND s.system_key='draft'`,
      [tenant, inquiry.id, generated.quoteId]
    );
    const historical = (await fixture.query(
      'UPDATE pipeline_opportunities SET value_minor=NULL WHERE tenant_id=$1 AND request_id=$2 RETURNING closed_at::text AS closed_at',
      [tenant,serviceReceipt.requestId]
    )).rows[0];
    assert.equal((await opportunity(serviceReceipt.requestId)).valueMinor, null);
    const historicalMigration = await readFile(new URL('../../db/201-a-booking-pipeline.sql', import.meta.url), 'utf8');
    // Run the historical backfill against the currently installed projection function.
    const reconcile = historicalMigration.match(/^DO \$\$[\s\S]*?END \$\$;/m)?.[0];
    assert.ok(reconcile, 'The booking pipeline migration must contain its repair block.');
    await fixture.query(reconcile);
    assert.deepEqual(await opportunity(serviceReceipt.requestId), directCard, 'reconciliation repairs the missing historical value on the same card');
    assert.deepEqual(await bookedOutcome(), {won:1,totals:[{currency:'USD',wonMinor:'4500'}]});
    const repairedClose = await fixture.query('SELECT closed_at::text AS closed_at FROM pipeline_opportunities WHERE tenant_id=$1 AND request_id=$2',[tenant,serviceReceipt.requestId]);
    assert.deepEqual(repairedClose.rows[0], historical);
    const repaired = await opportunity(inquiry.id);
    await fixture.query(reconcile);
    assert.deepEqual(await opportunity(inquiry.id), repaired);
    assert.equal(repaired.id, generated.id);
    assert.equal(repaired.workflowStage, 'won');
    assert.equal(repaired.quoteId, null);
    const edited = await mutate<{revision:number}>('saveQuoteDraft', 'SaveQuoteDraftInput', {
      requestId: randomUUID(), quoteId: generated.quoteId, expectedRevision: 1,
      lines: [{name:'Inspection', quantity:'1', unitPriceMinor:'6500'}]
    }, 'revision');
    assert.equal((await opportunity(inquiry.id)).workflowStage, 'won');
    const accepted = await mutate<{revision:number;status:string}>('captureOnsiteApproval', 'ApproveQuoteInput', {
      requestId: randomUUID(), quoteId: generated.quoteId, expectedRevision: edited.revision, consent: true,
      signature: {method:'typed', name:'Garden Owner', consent:true}
    }, 'revision status');
    assert.equal(accepted.status, 'approved', 'a later explicit customer acceptance remains independent');
    const second = await post('/api/graphql/2026-11-01', {
      query: 'mutation($i:ConvertQuoteInput!){convertQuoteToJob(input:$i){jobId}}',
      variables: {i: {requestId: randomUUID(), quoteId: generated.quoteId, expectedRevision: accepted.revision}}
    }, accessToken);
    assert.equal((await second.json()).errors?.[0]?.extensions?.code, 'CONFLICT');
    assert.equal((await fixture.query('SELECT FROM jobs WHERE tenant_id=$1 AND request_id=$2',[tenant,inquiry.id])).rowCount, 1);
    // Two workers can serve this time. Old clients pin the same worker in every submission.
    // Both bookings must succeed, with one assignment each, and a third must lose only after capacity is full.
    await fixture.query("INSERT INTO booking_work_windows(tenant_id,form_id,member_id,iso_weekday,local_start,local_end) VALUES($1,$2,$3,1,'09:00','13:00')",[tenant,direct.formId,owner]);
    const raceTime = offsetDay(14) + 'T10:00:00.000Z';
    const offered = await body<{ slots: { startsAt: string }[] }>(
      await post(page(direct) + '/slots', {
        fromDay: offsetDay(14),
        days: 1,
        latitude: 0.5,
        longitude: 0.5,
        postalCode: address.postalCode,
        services,
      }),
      200,
    );
    assert.equal(offered.slots.filter(s=>s.startsAt===raceTime).length,1);
    const racers=Array.from({length:3},()=>({...directInput(randomUUID()),booking:{startsAt:raceTime,memberId:worker}}));
    const raceResponses=await Promise.all(racers.map(input=>post(page(direct)+'/requests',input)));
    assert.deepEqual(raceResponses.map(r=>r.status).sort(),[201,201,409]);
    const assignedItems:string[]=[];
    for(const [index,res] of raceResponses.entries()) if(res.status===201){
      const record=await res.json();assignedItems.push(record.booking.scheduleItemId);
      assert.deepEqual(await body(await post(page(direct)+'/requests',racers[index]),201),record);
    }
    assert.deepEqual((await fixture.query('SELECT member_id FROM schedule_assignments WHERE tenant_id=$1 AND schedule_item_id=ANY($2::uuid[])',[tenant,assignedItems])).rows.map(r=>r.member_id).sort(),[worker,owner].sort());
    // A cached slot loses eligibility when its service is withdrawn, even without a new form revision.
    const scan={fromDay:offsetDay(1),days:30,firstAvailableDay:true,latitude:0.5,longitude:0.5,postalCode:address.postalCode,services};
    const next=await body<{slots:{startsAt:string;memberId:string}[]}>(await post(page(direct)+'/slots',scan),200);
    assert(next.slots.length>0 && next.slots.every(s=>s.startsAt.startsWith(offsetDay(7))));
    await mutate('setBookableService','SetBookableServiceInput',{
      commandId:randomUUID(),serviceId:service.id,name:'Updated service name',durationMinutes:60,
      quantityAllowed:true,published:false,unitPriceMinor:'9900'
    },'id');
    assert.deepEqual((await body<{services:unknown[]}>(await fetch(origin+page(direct)),200)).services,[]);
    await body(await post(page(direct)+'/slots',scan),400);
    const beforeWithdrawalAttempt=await Promise.all([count('jobs'),count('requests'),count('visits'),count('outbox_events')]);
    await body(await post(page(direct)+'/requests',{...directInput(randomUUID()),booking:{startsAt:next.slots[0].startsAt,memberId:next.slots[0].memberId}}),400);
    assert.deepEqual(await Promise.all([count('jobs'),count('requests'),count('visits'),count('outbox_events')]),beforeWithdrawalAttempt);
    assert.deepEqual((await body<Receipt>(await post(page(direct)+'/requests',contenders[winner]),201)),serviceReceipt);
    const lookup=await body<{services:Receipt['services']}>(await post(page(direct)+'/receipt',{
      receiptToken:serviceReceipt.receiptToken,requestId:serviceReceipt.requestId
    }),200);
    assert.deepEqual(lookup.services,serviceReceipt.services,'Receipt lookup uses the originally submitted prices and names.');
  } finally {
    await server?.close();
    await Promise.all([fixture.end(), appPool.end(), identityPool.end(), workerPool.end()]);
  }
});
