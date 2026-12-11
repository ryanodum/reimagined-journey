import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { Pool } from 'pg';
import {
  normalizePhoneE164,
  clientDirectory,
  createClient,
  duplicateCandidates,
} from '../../packages/domains/src/crm.ts';
import {
  countSmsSegments,
  isWithinQuietHours,
  nextSmsWindow,
  reserveSmsSegments,
  smsUsage,
  providerToken,
  encryptToken,
} from '../../packages/domains/src/comms-provisioning.ts';
import { sendHubNotification, drainHubMail } from '../../packages/domains/src/client-hub-mail.ts';
import { sendCustomerNotice } from '../../packages/domains/src/customer-plan-notices.ts';
import { drainMandateSms } from '../../packages/domains/src/recurring-sms.ts';
import { drainVehicleArrivals } from '../../services/worker/src/vehicle-sms.ts';
import { processMemberships } from '../../services/worker/src/memberships.ts';
import { drainRetention } from '../../services/worker/src/retention.ts';
import { ProductionQuoteMessenger } from '../../packages/connectors/src/quote-messenger.ts';
import { recurringTransaction as tx } from '../../packages/domains/src/recurring-transaction.ts';
import { activeWorkerTenants, TenantRoundRobin } from '../../services/worker/src/delivery.ts';

test('GSM-7 septets and UTF-16 units account for concatenation headers', () => {
  for (const [text, n] of [
    ['a'.repeat(160), 1],
    ['a'.repeat(161), 2],
    ['a'.repeat(159) + '€', 2],
    ['a'.repeat(152) + '€' + 'a'.repeat(152), 3],
    ['🚚'.repeat(67), 3],
    ['🚚'.repeat(100), 4],
    ['€'.repeat(80), 1],
    ['€'.repeat(81), 2],
    ['^{}\\[~]|€'.repeat(9), 2],
    ['¿Æß§à'.repeat(32), 1],
    ['’'.repeat(70), 1],
    ['’'.repeat(71), 2],
    ['🚚'.repeat(35), 1],
    ['🚚'.repeat(35) + 'a', 2],
    ['🚚'.repeat(68), 3],
  ] as const)
    assert.equal(countSmsSegments(text), n);
});
test('E.164 accepts supported national formats and rejects ambiguous or malformed input', () => {
  for (const value of ['802-555-1234', '(802) 555-1234', '802.555.1234', '18025551234', '0018025551234'])
    assert.equal(normalizePhoneE164(value), '+18025551234');
  assert.equal(normalizePhoneE164('07700 900123', 'GB'), '+447700900123');
  assert.equal(normalizePhoneE164('+33 1 42 34 56 78'), '+33142345678');
  for (const value of ['123', 'not a phone', '004', '12+18025551234', '++18025551234', '+018025551234'])
    assert.throws(() => normalizePhoneE164(value), { code: 'INVALID_INPUT' });
});
test('round-robin ticks bound concurrency, rotate fairly, and accept new assignments', async () => {
  const q = new TenantRoundRobin(2),
    seen: string[] = [],
    work = new Map<string, () => Promise<void>>();
  let running = 0,
    peak = 0;
  for (const id of ['a', 'b', 'c', 'd', 'e'])
    work.set(id, async () => {
      seen.push(id);
      peak = Math.max(peak, ++running);
      await new Promise((r) => setTimeout(r, 3));
      running--;
    });
  await q.tick(work);
  await q.tick(work);
  await q.tick(work);
  assert.deepEqual(seen, ['a', 'b', 'c', 'd', 'e', 'a']);
  assert.equal(peak, 2);
  work.delete('b');
  await q.tick(work);
  assert.deepEqual(seen.slice(-2), ['c', 'd']);
});

test('tenant provisioning, metering, sender identity, search and worker mail', async (context) => {
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    app = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    worker = new Pool({
      connectionString: process.env.FSM_TEST_DATABASE_URL,
      options: '-c role=fsm_worker_runtime',
    });
  const saved = { ...process.env },
    realFetch = globalThis.fetch;
  const identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const server = await buildServer({ appPool: app, identityPool });
  const solo = randomUUID(),
    crew = randomUUID(),
    member = randomUUID(),
    session = randomUUID(),
    identity = randomUUID();
  const actor = { tenantId: solo, memberId: member, sessionId: session, identityId: identity };
  context.after(async () => {
    globalThis.fetch = realFetch;
    for (const k of [
      'FSM_STRIPE_SMS_OVERAGE_PRICE_ID',
      'FSM_QUOTE_MESSAGES_MODE',
      'FSM_QUOTE_MESSAGING_ACCOUNTS',
      'FSM_QUOTE_WEBHOOK_ORIGIN',
      'FSM_COMMS_ENCRYPTION_KEY',
      'FSM_HUB_MAIL_KEY',
      'FSM_HUB_MAIL_MODE',
      'FSM_PLATFORM_FROM_EMAIL',
      'RESEND_API_KEY',
      'FSM_TWILIO_MASTER_SID',
      'FSM_TWILIO_MASTER_TOKEN',
      'FSM_TWILIO_PRIMARY_PROFILE_SID',
    ]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await server.close();
    await Promise.all([admin.end(), app.end(), worker.end(), identityPool.end()]);
  });
  for (const [t, plan, seats, price] of [
    [solo, 'Solo', 1, 3900],
    [crew, 'Crew', 10, 9900],
  ] as const) {
    await admin.query(
      "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Maple Shop','US','USD','America/New_York')",
      [t],
    );
    await admin.query(
      `INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
      VALUES($1,$2,$3,'paid','month_to_month',tstzrange(now()-interval '1 day',null),$4)`,
      [t, plan, seats, price],
    );
  }
  await admin.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
    identity,
    identity + '@example.test',
    await hashPassword(session),
  ]);
  await admin.query(
    "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Owner','owner','active')",
    [solo, member, identity],
  );
  await admin.query(
    "INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,device_ref,generation,authenticated_at,expires_at) VALUES($1,$2,$3,$4,'fixture',1,now(),now()+interval '1 hour')",
    [solo, session, member, randomBytes(32)],
  );
  process.env.FSM_COMMS_ENCRYPTION_KEY = randomBytes(32).toString('hex');
  process.env.FSM_HUB_MAIL_KEY = randomBytes(32).toString('hex');
  process.env.FSM_QUOTE_MESSAGES_MODE = 'simulator';
  process.env.FSM_QUOTE_WEBHOOK_ORIGIN = 'https://example.test';
  delete process.env.FSM_QUOTE_MESSAGING_ACCOUNTS;
  const login = await server.inject({
    method: 'POST',
    url: '/v1/session/login',
    payload: { tenantId: solo, password: session, email: identity + '@example.test' },
  });
  assert.equal(login.statusCode, 200, login.body);
  const api = {
    inject: (req: { method?: 'POST' | 'PUT' | 'GET'; url: string; payload?: Record<string, unknown> }) =>
      server.inject({ ...req, headers: { authorization: 'Bearer ' + login.json().accessToken } }),
  };
  const path = '/v1/settings/comms';
  await context.test(
    'hard Solo and Crew caps serialize competing reservations, preserve retry charges and roll over',
    async () => {
      const reserve = (t: string, n: number, id?: string) =>
        tx(worker, t, (db) => reserveSmsSegments(db, t, n, id));
      const delivery = randomUUID();
      await reserve(solo, 249, delivery);
      await reserve(solo, 249, delivery);
      const concurrent = await Promise.allSettled(Array.from({ length: 8 }, () => reserve(solo, 1)));
      assert.equal(concurrent.filter((v) => v.status === 'fulfilled').length, 1);
      for (const r of concurrent)
        if (r.status === 'rejected') assert.equal(r.reason.code, 'SMS_QUOTA_EXCEEDED');
      await reserve(crew, 1000);
      await assert.rejects(reserve(crew, 1), { code: 'SMS_QUOTA_EXCEEDED' });
      delete process.env.FSM_STRIPE_SMS_OVERAGE_PRICE_ID;
      const denied = await api.inject({ method: 'PUT', url: path, payload: { smsOverageEnabled: true } });
      assert.equal(denied.statusCode, 400);
      assert.equal(denied.json().error.code, 'BILLING_REQUIRED');
      assert.equal((await api.inject({ url: path + '/sms-usage' })).json().overageEnabled, false);
      await assert.rejects(
        tx(app, solo, (db) =>
          db.query("UPDATE communication_settings SET sms_registration_state='verified' WHERE tenant_id=$1", [
            solo,
          ]),
        ),
        { code: '42501' },
      );
      process.env.FSM_QUOTE_MESSAGES_MODE = 'production';
      process.env.FSM_QUOTE_MESSAGING_ACCOUNTS = JSON.stringify({
        [solo]: {
          smsFrom: '+18025550000',
          twilioAccountSid: 'AC' + '1'.repeat(32),
          twilioAuthToken: 'test',
        },
      });
      let twilioCalls = 0;
      globalThis.fetch = async () => {
        twilioCalls++;
        return Response.json({ sid: 'unexpected' });
      };
      for (const callbackKind of ['recurring', 'transactional', 'retention', 'books'] as const) {
        const result = await tx(worker, solo, (db) =>
          new ProductionQuoteMessenger().send(db, {
            tenantId: solo,
            id: randomUUID(),
            channel: 'sms',
            recipient: '+18025551234',
            callbackKind,
            subject: '',
            body: 'Metered',
            files: [],
          }),
        );
        assert.deepEqual(result, { state: 'rejected', code: 'sms_quota_exceeded' });
      }
      assert.equal(twilioCalls, 0);
      delete process.env.FSM_QUOTE_MESSAGING_ACCOUNTS;
      process.env.FSM_QUOTE_MESSAGES_MODE = 'simulator';
      process.env.FSM_STRIPE_SMS_OVERAGE_PRICE_ID = 'price_sms_test';
      const put = await api.inject({
        method: 'PUT',
        url: path,
        payload: { smsOverageEnabled: true, companyReplyEmail: 'office@example.test' },
      });
      assert.equal(put.statusCode, 200, put.body);
      const overageId = randomUUID();
      await reserve(solo, 3, overageId);
      await reserve(solo, 3, overageId);
      const usage = (await api.inject({ url: path + '/sms-usage' })).json();
      assert.equal(usage.usedSegments, 253);
      assert.equal(usage.overageSegments, 3);
      assert.equal(usage.remainingSegments, 0);
      assert.equal(usage.overageCapSegments, 2000);
      await reserve(solo, 1997);
      await assert.rejects(reserve(solo, 1), { code: 'SMS_QUOTA_EXCEEDED' });
      const events = await admin.query(
        "SELECT payload FROM outbox_events WHERE tenant_id=$1 AND topic='sms.overage.recorded' ORDER BY (payload->>'overageSegmentsUsed')::int",
        [solo],
      );
      assert.deepEqual(
        events.rows.map((e) => e.payload.segments),
        [3, 1997],
      );
      assert.equal(events.rows[0].payload.priceId, 'price_sms_test');
      assert.equal(events.rows[0].payload.deliveryId, overageId);
      await admin.query(
        "UPDATE communication_settings SET sms_cycle_month=(current_date-interval '1 month')::date,sms_extra_pack_segments=5 WHERE tenant_id=$1",
        [solo],
      );
      await reserve(solo, 2);
      const fresh = await tx(worker, solo, (db) => smsUsage(db, solo));
      assert.equal(fresh.usedSegments, 2);
      assert.equal(fresh.remainingSegments, 253);
      assert.equal(fresh.overageSegments, 0);
      delete process.env.FSM_STRIPE_SMS_OVERAGE_PRICE_ID;
      const packs = await api.inject({ method: 'PUT', url: path, payload: { smsOverageEnabled: true } });
      assert.equal(packs.statusCode, 200, packs.body);
      assert.equal(packs.json().usage.meteredBillingEnabled, false);
      await assert.rejects(reserve(solo, 254), { code: 'SMS_QUOTA_EXCEEDED' });
      for (const role of ['fsm_app_runtime', 'fsm_worker_runtime']) {
        const {
          rows: [p],
        } = await admin.query(
          `SELECT has_column_privilege($1,'communication_settings','twilio_auth_token_enc','SELECT') secret,
        has_column_privilege($1,'communication_settings','sms_extra_pack_segments','INSERT') pack,
        has_column_privilege($1,'communication_settings','sms_monthly_override','UPDATE') cap`,
          [role],
        );
        assert.deepEqual(p, { secret: false, pack: false, cap: false });
      }
    },
  );
  await context.test(
    'quiet reminders resume at 08:00 in tenant time across a daylight-saving transition',
    async () => {
      const night = new Date('2026-03-08T03:00:00Z'),
        noon = new Date('2026-03-08T16:00:00Z');
      assert(isWithinQuietHours(night, 'America/New_York', 21, 8));
      assert(!isWithinQuietHours(noon, 'America/New_York', 21, 8));
      assert.equal(
        (await tx(worker, solo, (db) => nextSmsWindow(db, solo, night)))?.toISOString(),
        '2026-03-08T12:00:00.000Z',
      );
      assert.equal(await tx(worker, solo, (db) => nextSmsWindow(db, solo, noon)), null);
    },
  );
  await context.test(
    'CRM saves national numbers in E.164 and finds both historical and new contacts',
    async () => {
      const client = await tx(app, solo, (db) =>
        createClient(db, actor, {
          requestId: randomUUID(),
          displayName: 'A client',
          kind: 'person',
          contact: { displayName: 'A contact', methods: [{ kind: 'phone', value: '802-555-1234' }] },
        }),
      );
      assert.equal(
        (
          await admin.query(
            "SELECT normalized_value FROM contact_methods WHERE tenant_id=$1 AND kind='phone'",
            [solo],
          )
        ).rows[0].normalized_value,
        '+18025551234',
      );
      for (const raw of ['+18025551234', '(802) 555-1234']) {
        await admin.query(
          "UPDATE contact_methods SET normalized_value=$2 WHERE tenant_id=$1 AND kind='phone'",
          [solo, raw],
        );
        for (const search of ['(802) 555', '802-555', '555-1234'])
          assert.equal(
            (await tx(app, solo, (db) => clientDirectory(db, actor, { search })))[0]?.id,
            client.id,
          );
        assert.equal((await tx(app, solo, (db) => clientDirectory(db, actor, { search: '8' }))).length, 0);
        for (const search of ['802-555-1234', '(802) 555-1234', '8025551234', '+18025551234']) {
          assert.equal(
            (await tx(app, solo, (db) => clientDirectory(db, actor, { search })))[0]?.id,
            client.id,
          );
          assert.equal(
            (await tx(app, solo, (db) => duplicateCandidates(db, actor, { phone: search })))[0]?.id,
            client.id,
          );
        }
      }
    },
  );
  await context.test(
    'worker delivery queues defer automated SMS, meter the final body and keep arrival texts immediate',
    async () => {
      const t = solo,
        body = '🚚'.repeat(67),
        phone = '+18025551234';
      const query = (sql: string, ...values: unknown[]) => admin.query(sql, [t, ...values]);
      const used = async () => (await tx(worker, t, (db) => smsUsage(db, t))).usedSegments;
      const { client_id: client, id: contact } = (
        await query('SELECT id,client_id FROM contacts WHERE tenant_id=$1')
      ).rows[0];
      const property = randomUUID(),
        job = randomUUID(),
        mandate = randomUUID(),
        campaign = randomUUID(),
        run = randomUUID(),
        recipient = randomUUID(),
        delivery = randomUUID(),
        notice = randomUUID(),
        device = randomUUID(),
        enrollment = randomUUID(),
        item = randomUUID(),
        visit = randomUUID(),
        arrival = randomUUID();
      await query("UPDATE subscriptions SET plan='Connect' WHERE tenant_id=$1");
      await query(
        "UPDATE communication_settings SET business_timezone='UTC',sms_quiet_hours_enabled=true,sms_quiet_start_hour=extract(hour FROM now() AT TIME ZONE 'UTC')::int,sms_quiet_end_hour=(extract(hour FROM now() AT TIME ZONE 'UTC')::int+2)%24 WHERE tenant_id=$1",
      );
      await query(
        "UPDATE contacts SET billing_contact=true,hub_access=true,communication_preferences=jsonb_build_object('smsAllowed',true,'marketingAllowed',true) WHERE tenant_id=$1",
      );
      await query(
        "UPDATE contact_methods SET normalized_value=$2,is_primary=true WHERE tenant_id=$1 AND kind='phone'",
        phone,
      );
      await query(
        "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'1 Main St','Burlington','US')",
        property,
        client,
      );
      await query(
        "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency) VALUES($1,$2,$3,$4,1,'one_off','SMS service','active','USD')",
        job,
        client,
        property,
      );
      await query(
        "INSERT INTO payment_gateways(tenant_id,provider,country,merchant_ref,credential_ref,enabled) VALUES($1,'stripe_connect','US','acct_sms','simulator:wallet',true)",
      );
      await query(
        "INSERT INTO recurring_mandate_requests(tenant_id,id,job_id,client_id,contact_id,requested_by,terms) VALUES($1,$2,$3,$4,$5,$6,'{}')",
        mandate,
        job,
        client,
        contact,
        member,
      );
      await query(
        'INSERT INTO recurring_mandate_messages(tenant_id,id,recipient,body) VALUES($1,$2,$3,$4)',
        mandate,
        phone,
        body,
      );
      await query(
        "INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount) VALUES($1,'marketing_suite',tstzrange(now(),NULL),9900)",
      );
      await query(
        "INSERT INTO campaign_drafts(tenant_id,id,name,kind,subject,body_blocks,state) VALUES($1,$2,'SMS','one_off','Service','[]','running')",
        campaign,
      );
      await query(
        "INSERT INTO campaign_runs(tenant_id,id,campaign_id,command_key,snapshot_at,approved_recipient_count,content_snapshot) VALUES($1,$2,$3,'sms-test',now(),1,'{}')",
        run,
        campaign,
      );
      await query(
        "INSERT INTO campaign_recipients(tenant_id,id,run_id,client_id,email,position) VALUES($1,$2,$3,$4,'person@example.test',1)",
        recipient,
        run,
        client,
      );
      await query(
        "INSERT INTO retention_deliveries(tenant_id,id,requested_by,client_id,contact_id,campaign_recipient_id,channel,address,subject,body,due_at) VALUES($1,$2,$3,$4,$5,$6,'sms',$7,'Reminder',$8,now())",
        delivery,
        member,
        client,
        contact,
        recipient,
        phone,
        body,
      );
      const planNotice = () =>
        tx(worker, t, (db) =>
          sendCustomerNotice(db, t, client, notice, 'Service reminder', body, 'reminder'),
        );
      const baseline = await used();
      const due = await tx(worker, t, (db) => nextSmsWindow(db, t));
      assert.ok(due);
      const offer = randomUUID(), membership = randomUUID(), enrollmentNotice = randomUUID();
      await query("INSERT INTO membership_offers(tenant_id,id,code,revision,name,renewal_period,currency,fee_minor) VALUES($1,$2,'care',1,'Care','1 month','USD',1000)",offer);
      await query("INSERT INTO service_memberships(tenant_id,id,client_id,offer_id,starts_on,renews_on,state) VALUES($1,$2,$3,$4,current_date,current_date+30,'active')",membership,client,offer);
      await query("INSERT INTO outbox_events(tenant_id,id,topic,aggregate_type,aggregate_id,aggregate_version,correlation_id,payload) VALUES($1,$2,'membership.enrolled','membership',$3,1,$2,'{}')",enrollmentNotice,membership);
      await processMemberships(worker,t);
      const planQueue = async () => (await query('SELECT status,attempts,next_at FROM membership_notice_queue WHERE tenant_id=$1 AND event_id=$2',enrollmentNotice)).rows[0];
      assert.deepEqual(await planQueue(), {status:'pending',attempts:0,next_at:due});
      assert.equal((await planNotice()).deferredUntil?.getTime(), due.getTime());
      await drainMandateSms(worker, t);
      await drainRetention(worker, t);
      for (const [table, clock] of [
        ['recurring_mandate_messages', 'retry_at'],
        ['retention_deliveries', 'due_at'],
      ]) {
        const row = (
          await query('SELECT state,attempts,' + clock + ' due FROM ' + table + ' WHERE tenant_id=$1')
        ).rows[0];
        assert.deepEqual(row, { state: 'queued', attempts: 0, due });
      }
      assert.equal(await used(), baseline);

      await query(
        "INSERT INTO field_devices(tenant_id,id,member_id,install_key,platform) VALUES($1,$2,$3,gen_random_uuid(),'ios')",
        device,
        member,
      );
      await query(
        "INSERT INTO vehicle_enrollments(tenant_id,id,device_id,member_id,session_id,token_hash,expires_at) VALUES($1,$2,$3,$4,$5,gen_random_bytes(32),now()+interval '1 hour')",
        enrollment,
        device,
        member,
        session,
      );
      await query(
        "INSERT INTO schedule_items(tenant_id,id,kind,title,property_id,local_day,duration_minutes,tzid,state) VALUES($1,$2,'visit','Today',$3,current_date,30,'UTC','open')",
        item,
        property,
      );
      await query(
        'INSERT INTO visits(tenant_id,id,job_id,schedule_item_id,one_off_slot) VALUES($1,$2,$3,$4,1)',
        visit,
        job,
        item,
      );
      await query(
        'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)',
        item,
        member,
      );
      await query(
        "INSERT INTO vehicle_arrival_messages(tenant_id,id,enrollment_id,visit_id,service_day,recipient_method_id,recipient,body,eta_minutes) SELECT $1,$2,$3,$4,current_date,id,$5,$6,30 FROM contact_methods WHERE tenant_id=$1 AND contact_id=$7 AND kind='phone'",
        arrival,
        enrollment,
        visit,
        phone,
        body,
        contact,
      );
      const allowance = await tx(worker, t, (db) => smsUsage(db, t));
      await query(
        'UPDATE communication_settings SET sms_segments_used=$2,sms_overage_enabled=false WHERE tenant_id=$1',
        allowance.includedSegments + allowance.extraPackSegments,
      );
      let submissions = 0;
      globalThis.fetch = async () => {
        submissions++;
        return new Response(null, { status: 204 });
      };
      await drainVehicleArrivals(worker, t);
      assert.equal(
        (await query('SELECT state FROM vehicle_arrival_messages WHERE tenant_id=$1')).rows[0].state,
        'failed',
      );
      assert.equal(submissions, 0);
      await query("UPDATE vehicle_arrival_messages SET state='queued' WHERE tenant_id=$1");
      await query('UPDATE communication_settings SET sms_segments_used=$2 WHERE tenant_id=$1', baseline);
      await drainVehicleArrivals(worker, t);
      assert.equal(
        (await query('SELECT state FROM vehicle_arrival_messages WHERE tenant_id=$1')).rows[0].state,
        'delivered',
      );
      assert.equal(await used(), baseline + 3);
      await query('UPDATE communication_settings SET sms_quiet_hours_enabled=false WHERE tenant_id=$1');
      await query(
        'UPDATE communication_settings SET sms_segments_used=$2 WHERE tenant_id=$1',
        allowance.includedSegments + allowance.extraPackSegments,
      );
      assert.equal((await planNotice()).reason, 'sms_quota_exceeded');
      await query('UPDATE recurring_mandate_messages SET retry_at=now() WHERE tenant_id=$1');
      await drainMandateSms(worker, t);
      assert.equal(
        (await query('SELECT last_error FROM recurring_mandate_messages WHERE tenant_id=$1')).rows[0]
          .last_error,
        'sms_quota_exceeded',
      );
      await query('UPDATE retention_deliveries SET due_at=now() WHERE tenant_id=$1');
      await drainRetention(worker, t);
      assert.equal(
        (await query('SELECT last_error FROM retention_deliveries WHERE tenant_id=$1')).rows[0].last_error,
        'sms_quota_exceeded',
      );
      await query('UPDATE communication_settings SET sms_segments_used=$2 WHERE tenant_id=$1', baseline + 3);
      await query("UPDATE recurring_mandate_messages SET state='queued' WHERE tenant_id=$1");
      await query("UPDATE retention_deliveries SET state='queued' WHERE tenant_id=$1");
      assert.equal((await planNotice()).delivered, true);
      assert.equal(await used(), baseline + 6);
      await query('UPDATE recurring_mandate_messages SET retry_at=now() WHERE tenant_id=$1');
      await drainMandateSms(worker, t);
      const mandateRow = (
        await query('SELECT state,last_error FROM recurring_mandate_messages WHERE tenant_id=$1')
      ).rows[0];
      assert.equal(mandateRow.state, 'accepted', JSON.stringify(mandateRow));
      assert.equal(await used(), baseline + 9);
      await query('UPDATE retention_deliveries SET due_at=now() WHERE tenant_id=$1');
      await drainRetention(worker, t, { post: async () => new Response(null, { status: 204 }) });
      const mailbox = (
        await query('SELECT body FROM retention_mailbox WHERE tenant_id=$1 AND id=$2', delivery)
      ).rows[0];
      assert.ok(mailbox?.body.includes('Unsubscribe:'));
      assert.equal(await used(), baseline + 9 + countSmsSegments(mailbox.body));
      await query('UPDATE membership_notice_queue SET next_at=now() WHERE tenant_id=$1 AND event_id=$2',enrollmentNotice);
      await processMemberships(worker,t);
      assert.equal((await planQueue()).status,'sent');
      assert.equal((await planQueue()).attempts,1);
      await query("UPDATE subscriptions SET plan='Solo' WHERE tenant_id=$1");
      globalThis.fetch = realFetch;
    },
  );
  const messenger = new ProductionQuoteMessenger(),
    sms = {
      tenantId: solo,
      id: randomUUID(),
      channel: 'sms' as const,
      recipient: '+18025551234',
      body: 'Appointment tomorrow',
      subject: 'Appointment',
      files: [],
    };
  await context.test(
    'owner REST wizard stores encrypted subaccount credentials, redacts EIN and enforces provider verification',
    async () => {
      const form = {
        legalName: 'Maple Shop',
        businessId: '12-3456789',
        contactEmail: 'owner@example.test',
        contactPhone: '802-555-1234',
        businessAddress: '1 Main St',
        sampleMessages: ['Your appointment is tomorrow.', 'Your technician is on the way.'],
        optInDescription: 'Customers opt in on our scheduling form.',
      };
      for (const type of ['a2p_10dlc', 'toll_free']) {
        if (type === 'toll_free')
          await admin.query(
            "UPDATE communication_settings SET twilio_subaccount_sid=NULL,twilio_auth_token_enc=NULL,sms_from_e164=NULL,sms_registration_state='not_started',sms_registration_details='{}' WHERE tenant_id=$1",
            [solo],
          );
        const provisioned = await api.inject({
          method: 'POST',
          url: path + '/twilio/provision',
          payload: { registrationType: type },
        });
        assert.equal(provisioned.statusCode, 200, provisioned.body);
        assert.match(provisioned.json().maskedSid, /^AC….{4}$/);
        const token = await tx(worker, solo, (db) => providerToken(db, solo));
        assert(token);
        assert(!provisioned.body.includes(token));
        const blob = (
          await admin.query('SELECT twilio_auth_token_enc FROM communication_settings WHERE tenant_id=$1', [
            solo,
          ])
        ).rows[0].twilio_auth_token_enc;
        assert(!blob.includes(Buffer.from(token)));
        assert(!encryptToken(solo, token).equals(blob));
        const send = await api.inject({
          method: 'POST',
          url: path + '/10dlc/submit',
          payload: { ...form, registrationType: type },
        });
        assert.equal(send.statusCode, 200, send.body);
        assert.equal(send.json().registrationState, 'submitted');
        assert.equal(send.json().registrationDetails.einLast4, '6789');
        assert(!send.body.includes(form.businessId));
        assert(!send.body.includes(token));
        globalThis.fetch = async () => {
          throw Error('unexpected provider call');
        };
        assert.deepEqual(await tx(worker, solo, (db) => messenger.send(db, sms)), {
          state: 'rejected',
          code: 'sender_unavailable',
        });
        assert.equal(
          (await api.inject({ method: 'POST', url: path + '/10dlc/status' })).json().registrationState,
          'verified',
        );
      }
      await admin.query("UPDATE members SET role_key='field_crew' WHERE tenant_id=$1 AND id=$2", [
        solo,
        member,
      ]);
      assert.equal((await api.inject({ url: path })).statusCode, 403);
      for (const route of ['/10dlc/submit', '/twilio/provision'])
        assert.equal((await api.inject({ method: 'POST', url: path + route, payload: {} })).statusCode, 403);
      await admin.query("UPDATE members SET role_key='owner' WHERE tenant_id=$1 AND id=$2", [solo, member]);
    },
  );
  await context.test(
    'production Twilio requests use subaccount credentials and require an approved campaign before dispatch',
    async () => {
      await admin.query(
        "UPDATE communication_settings SET twilio_subaccount_sid=NULL,twilio_auth_token_enc=NULL,sms_from_e164=NULL,sms_registration_details='{}',sms_registration_state='not_started' WHERE tenant_id=$1",
        [solo],
      );
      process.env.FSM_QUOTE_MESSAGES_MODE = 'production';
      const master = 'AC' + '1'.repeat(32),
        sub = 'AC' + '2'.repeat(32),
        token = 'subaccount-fixture',
        pn = 'PN' + '5'.repeat(32);
      process.env.FSM_TWILIO_MASTER_SID = master;
      process.env.FSM_TWILIO_MASTER_TOKEN = 'master-fixture';
      process.env.FSM_TWILIO_PRIMARY_PROFILE_SID = 'BU' + '3'.repeat(32);
      process.env.FSM_PLATFORM_FROM_EMAIL = 'noreply@example.test';
      const calls: string[] = [];
      globalThis.fetch = async (url, init) => {
        assert.equal(app.totalCount, app.idleCount, 'all staff transactions finish before Twilio HTTP');
        const u = new URL(String(url)),
          path = u.pathname;
        const masterCall = path.endsWith('/Accounts.json');
        assert.equal(
          new Headers(init?.headers).get('authorization'),
          'Basic ' +
            Buffer.from(masterCall ? master + ':master-fixture' : sub + ':' + token).toString('base64'),
        );
        calls.push(path);
        if (masterCall)
          return Response.json(init?.method === 'GET' ? { accounts: [] } : { sid: sub, auth_token: token });
        if (path.endsWith('Local.json'))
          return Response.json({ available_phone_numbers: [{ phone_number: '+18025550123' }] });
        if (path.endsWith('IncomingPhoneNumbers.json'))
          return Response.json(
            init?.method === 'GET'
              ? { incoming_phone_numbers: [] }
              : { sid: pn, phone_number: '+18025550123' },
          );
        if (path.endsWith('/BrandRegistrations/BNbrand')) return Response.json({ status: 'APPROVED' });
        if (path.endsWith('/Usa2p/QEcampaign')) return Response.json({ campaign_status: 'VERIFIED' });
        if (path.endsWith('/BrandRegistrations')) return Response.json({ sid: 'BNbrand' });
        if (path.endsWith('/Usa2p')) return Response.json({ sid: 'QEcampaign' });
        if (path.endsWith('Messages.json')) return Response.json({ sid: 'SM' + 'a'.repeat(32) });
        return Response.json({ sid: 'BU' + randomUUID().replaceAll('-', '') });
      };
      const provisioning = await api.inject({
        method: 'POST',
        url: path + '/twilio/provision',
        payload: { registrationType: 'a2p_10dlc' },
      });
      assert.equal(provisioning.statusCode, 200, provisioning.body);
      assert(!provisioning.body.includes(token));
      assert.equal(provisioning.json().registrationState, 'draft');
      const blocked = await tx(worker, solo, (db) => messenger.prepare(db, sms));
      assert.deepEqual(await blocked(), { state: 'rejected', code: 'sender_unavailable' });
      assert(!calls.some((x) => x.endsWith('Messages.json')));
      const form = {
        registrationType: 'a2p_10dlc',
        legalName: 'Maple Shop',
        businessId: '12-3456789',
        contactEmail: 'owner@example.test',
        contactPhone: '802-555-1234',
        businessAddress: '1 Main St',
        sampleMessages: ['Your appointment is tomorrow.', 'Your technician is on the way.'],
        optInDescription: 'Customers opt in on our scheduling form.',
        website: 'https://example.test',
        city: 'Burlington',
        region: 'VT',
        postalCode: '05401',
        firstName: 'Casey',
        lastName: 'Example',
        privacyUrl: 'https://example.test/privacy',
        termsUrl: 'https://example.test/terms',
        businessType: 'Corporation',
        industry: 'CONSTRUCTION',
        jobPosition: 'Director',
        businessTitle: 'Director',
      };
      const submitted = await api.inject({ method: 'POST', url: path + '/10dlc/submit', payload: form });
      assert.equal(submitted.statusCode, 200, submitted.body);
      assert.equal(submitted.json().registrationState, 'submitted');
      assert(!submitted.body.includes(form.businessId));
      assert(!submitted.body.includes('123456789'));
      assert.equal(
        (await api.inject({ method: 'POST', url: path + '/10dlc/status' })).json().registrationDetails
          .campaignSid,
        'QEcampaign',
      );
      assert.equal(
        (await api.inject({ method: 'POST', url: path + '/10dlc/status' })).json().registrationState,
        'verified',
      );
      const independentId = randomUUID(),
        beforeSend = (await tx(worker, solo, (db) => smsUsage(db, solo))).usedSegments;
      const twilioFetch = globalThis.fetch;
      globalThis.fetch = async (...args) => {
        await tx(admin, solo, async (db) => {
          const observed = await db.query(
            'SELECT sms_segments_used FROM communication_settings WHERE tenant_id=$1 FOR UPDATE NOWAIT',
            [solo],
          );
          assert.equal(observed.rows[0].sms_segments_used, beforeSend + 1);
        });
        return twilioFetch(...args);
      };
      try {
        await assert.rejects(
          tx(worker, solo, async (db) => {
            assert.equal((await messenger.send(db, { ...sms, id: independentId })).state, 'sent');
            throw new Error('rollback after provider acceptance');
          }),
          /rollback after provider acceptance/,
        );
        assert.equal((await tx(worker, solo, (db) => smsUsage(db, solo))).usedSegments, beforeSend + 1);
      } finally {
        globalThis.fetch = twilioFetch;
      }
      const ready = await tx(worker, solo, (db) => messenger.prepare(db, sms));
      assert.equal((await ready()).state, 'sent');
      const hook = '/webhooks/quotes/twilio/' + solo + '/' + sms.id,
        params = new URLSearchParams({
          AccountSid: sub,
          MessageSid: 'SM' + 'a'.repeat(32),
          MessageStatus: 'delivered',
        });
      const signature = createHmac('sha1', token)
        .update(
          'https://example.test' +
            hook +
            [...params.keys()]
              .sort()
              .map((k) => k + params.get(k))
              .join(''),
        )
        .digest('base64');
      let checkouts = 0;
      const onAcquire = () => {
        checkouts++;
      };
      app.on('acquire', onAcquire);
      try {
        for (const url of ['/unrelated/' + solo, '/webhooks/quotes/inbound/' + solo, hook + '/extra']) {
          const unknown = await server.inject({
            method: 'POST',
            url,
            headers: { 'x-twilio-signature': 'invalid' },
          });
          assert.equal(unknown.statusCode, 404);
        }
        assert.equal(checkouts, 0);
      } finally {
        app.off('acquire', onAcquire);
      }
      const receipt = await server.inject({
        method: 'POST',
        url: hook,
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': signature },
        payload: params.toString(),
      });
      assert.equal(receipt.statusCode, 404, 'valid signature passes to lookup for an unknown delivery');
    },
  );
  await context.test(
    'platform email and dynamically discovered hub mail use tenant identity and reply-to',
    async () => {
      process.env.FSM_HUB_MAIL_MODE = 'production';
      process.env.FSM_QUOTE_MESSAGES_MODE = 'production';
      process.env.FSM_PLATFORM_FROM_EMAIL = 'noreply@example.test';
      process.env.RESEND_API_KEY = 'example-key';
      const payloads: Record<string, unknown>[] = [];
      globalThis.fetch = async (_url, init) => {
        payloads.push(JSON.parse(String(init?.body)));
        assert.equal(worker.totalCount, worker.idleCount);
        return Response.json({ id: 'mail-ref' });
      };
      const mail = { ...sms, channel: 'email' as const, recipient: 'customer@example.test' };
      const send = await tx(worker, solo, (db) => messenger.prepare(db, mail));
      assert.equal((await send()).state, 'sent');
      await tx(app, solo, (db) => sendHubNotification(db, solo, null, mail));
      const tenants = await activeWorkerTenants(worker);
      assert(tenants.has(solo));
      await new TenantRoundRobin(4).tick(
        new Map([...tenants].filter((t) => t === solo).map((t) => [t, () => drainHubMail(worker, t)])),
      );
      assert.equal(payloads.length, 2);
      for (const msg of payloads) {
        assert.equal(msg.from, 'Maple Shop via Fieldwork <noreply@example.test>');
        assert.equal(msg.reply_to, 'office@example.test');
      }
    },
  );
});
