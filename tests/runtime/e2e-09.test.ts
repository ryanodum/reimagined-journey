import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { setBookableService } from '../../packages/domains/src/booking.ts';
import { simCallback, providerPath } from '../../packages/connectors/src/telephony.ts';
import { callSid, offerVoice, streamSandbox } from '../../packages/connectors/src/voice-sandbox.ts';
import { drainCommunicationTexts } from '../../services/worker/src/communications.ts';
const req = (key: string) => {
  assert(process.env[key]);
  return process.env[key];
};
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
interface Account {
  tenant: string;
  number: string;
  from: string;
  other: string;
  token: string;
  key: Buffer;
  owner: string;
}
test('E2E-09 after-hours voice booking, transfer, concurrent allowance, signed callbacks, missed-call throttle and STOP', async (testContext) => {
  const fixture = new Pool({ connectionString: req('FSM_TEST_DATABASE_URL') }),
    appPool = new Pool({ connectionString: req('FSM_DATABASE_URL') }),
    identityPool = new Pool({ connectionString: req('FSM_IDENTITY_DATABASE_URL') }),
    worker = new Pool({
      connectionString: req('FSM_TEST_DATABASE_URL'),
      options: '-c role=fsm_worker_runtime'
    });
  const before = process.env.FSM_API_ORIGIN,
    mode = process.env.FSM_TELEPHONY_MODE,
    placesMode = process.env.FSM_PLACES_MODE,
    answeredNumbers = process.env.FSM_TELEPHONY_SIM_ANSWERED_NUMBERS;
  const answeringNumber = '+16175550198';
  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    process.env.FSM_TELEPHONY_MODE = 'simulator';
    process.env.FSM_PLACES_MODE = 'simulator';
    process.env.FSM_TELEPHONY_SIM_ANSWERED_NUMBERS = answeringNumber;
    server = await buildServer({ appPool, identityPool });
    const origin = await server.listen({ host: '127.0.0.1', port: 0 });
    process.env.FSM_API_ORIGIN = origin;
    async function gql(
      token: string,
      query: string,
      variables: Record<string, unknown> = {},
      denied = false
    ) {
      const r = await fetch(origin + '/api/graphql/2026-11-01', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ query, variables })
      });
      const j = await r.json();
      assert.equal(r.status, 200, JSON.stringify(j));
      if (denied) {
        assert.equal(j.errors?.[0].extensions.code, 'FORBIDDEN', JSON.stringify(j));
        return null;
      }
      assert.equal(j.errors, undefined, JSON.stringify(j));
      return j.data;
    }
    async function seed(
      i: number,
      plan: 'Core' | 'Plus',
      used: number,
      pauseAtCap: boolean,
      imageQuestion?: string,
      transferDestination = '+16175550199'
    ): Promise<Account> {
      const tenant = randomUUID(),
        identity = randomUUID(),
        owner = randomUUID(),
        form = randomUUID(),
        exchange = '+1' + (200 + (Number.parseInt(tenant.slice(0, 7), 16) % 780)) + '5550',
        number = exchange + String(100 + i),
        from = exchange + String(200 + i),
        other = exchange + String(300 + i),
        email = identity + '@example.test',
        password = randomUUID();
      const db = await fixture.connect();
      try {
        await db.query('BEGIN');
        await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
        const tz = (
          await db.query<{ name: string }>(
            "SELECT name FROM pg_timezone_names WHERE name LIKE 'Etc/GMT%' AND extract(hour from now() AT TIME ZONE name)=22 ORDER BY name LIMIT 1"
          )
        ).rows[0].name;
        await db.query(
          "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Alder Field Team','US','USD',$2)",
          [tenant, tz]
        );
        await db.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
          identity,
          email,
          await hashPassword(password)
        ]);
        await db.query(
          "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at) VALUES($1,$2,$3,'Office owner','owner','active',now())",
          [tenant, owner, identity]
        );
        await db.query(
          "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,$2,$3,'paid','month_to_month',tstzrange(now()-interval '3 days',null,'[)'),3900)",
          [tenant, plan, plan === 'Plus' ? 5 : 1]
        );
        if (plan !== 'Plus')
          await db.query(
            "INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount,pause_at_cap) VALUES($1,'receptionist',tstzrange(now()-interval '3 days',null,'[)'),9900,$2)",
            [tenant, pauseAtCap]
          );
        const service = await setBookableService(db, tenant, {
          commandId: randomUUID(),
          name: 'Service visit',
          unitPriceMinor: '6900',
          durationMinutes: 30,
          published: true,
          quantityAllowed: false
        });
        await db.query(
          "INSERT INTO booking_forms(tenant_id,id,name,slug,booking_type,approval_required,status,timezone,slot_interval_minutes) VALUES($1,$2,'Service call','service-call','service',false,'published',$3,30)",
          [tenant, form, tz]
        );
        await db.query(
          'INSERT INTO booking_form_versions(tenant_id,form_id,version,definition) VALUES($1,$2,1,$3)',
          [
            tenant,
            form,
            {
              pages: [
                {
                  heading: 'Service',
                  questions: imageQuestion
                    ? [{ id: imageQuestion, label: 'Damage photo', kind: 'images', required: true }]
                    : [{ id: randomUUID(), label: 'Gate access', kind: 'text', required: true }]
                }
              ],
              services: [service]
            }
          ]
        );
        await db.query('INSERT INTO booking_form_services(tenant_id,form_id,service_id) VALUES($1,$2,$3)', [
          tenant,
          form,
          service.id
        ]);
        await db.query(
          "INSERT INTO booking_work_windows(tenant_id,form_id,member_id,iso_weekday,local_start,local_end) VALUES($1,$2,$3,extract(isodow from (now() AT TIME ZONE $4)+interval '1 day'),'09:00','09:30')",
          [tenant, form, owner, tz]
        );
        for (const addr of [from, other]) {
          const client = randomUUID(),
            contact = randomUUID();
          await db.query(
            "INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,'Avery','person')",
            [tenant, client]
          );
          await db.query(
            "INSERT INTO contacts(tenant_id,id,client_id,display_name,communication_preferences) VALUES($1,$2,$3,'Avery','{\"smsAllowed\":true}')",
            [tenant, contact, client]
          );
          await db.query(
            "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'phone',$3,true),($1,$2,'email',$4,true)",
            [tenant, contact, addr, client + '@example.test']
          );
          await db.query(
            "INSERT INTO properties(tenant_id,client_id,address_line,city,postal_code,country_code,location) VALUES($1,$2,'24 Alder Street','Boston','02110','US',ST_SetSRID(ST_MakePoint(-71.06,42.36),4326)::geography)",
            [tenant, client]
          );
        }
        await db.query('COMMIT');
        const session = await fetch(origin + '/v1/session/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tenantId: tenant, email, password })
        });
        assert.equal(session.status, 200);
        const token = (await session.json()).accessToken;
        await gql(token, 'mutation($i:AgentConfigInput!){configureReceptionistLine(input:$i){number}}', {
          i: {
            number,
            formId: form,
            timezone: tz,
            pauseAtCap,
            fallback: 'Our line is paused. Leave a message with the office.',
            voice: 'marin',
            voiceEnabled: true,
            smsEnabled: true,
            recoveryEnabled: true,
            recordCalls: true,
            allowCancel: true,
            allowReschedule: true,
            callbackOwner: owner
          }
        });
        await gql(token, 'mutation($i:AgentMenuInput!){configureGreetingMenu(input:$i)}', {
          i: {
            priority: 1,
            audience: 'known',
            days: [1, 2, 3, 4, 5, 6, 7],
            start: '18:00',
            end: '07:00',
            greeting: 'Welcome back after hours. Press one to request service.',
            digit: '1',
            action: 'booking'
          }
        });
        await gql(token, 'mutation($i:AgentRuleInput!){setReceptionistRule(input:$i)}', {
          i: { keyword: 'human', action: 'transfer_call', destination: transferDestination }
        });
        await db.query('UPDATE receptionist_cycles SET used_count=$2 WHERE tenant_id=$1', [tenant, used]);
        const key = (await db.query('SELECT secret FROM comms_simulator_keys WHERE tenant_id=$1', [tenant]))
          .rows[0].secret;
        return { tenant, number, from, other, token, key, owner };
      } catch (e) {
        await db.query('ROLLBACK');
        throw e;
      } finally {
        db.release();
      }
    }
    const [a, b, c] = await Promise.all([
      seed(1, 'Core', 99, true),
      seed(2, 'Core', 100, false),
      seed(3, 'Plus', 299, false, undefined, answeringNumber)
    ]);
    const offer = (a: Account, from = a.from, sid = callSid()) =>
      offerVoice(a.tenant, a.key, a.number, from, sid);
    const end = async (a: Account, sid: string) => {
      const r = await simCallback(a.key, providerPath(a.tenant, 'terminal'), {
        CallSid: sid,
        CallStatus: 'completed',
        To: a.number,
        From: a.from
      });
      assert.equal(r.status, 204, await r.text());
    };
    const usage = async (a: Account) =>
      (await gql(a.token, '{receptionistUsage{used allowance overageMinor pauseAtCap unlimited}}'))
        .receptionistUsage;
    testContext.diagnostic(
      'Three isolated accounts configured with live booking forms and scoped provider numbers.'
    );
    // Carriers retry the same signed inbound webhook while the original is still executing.
    const firstSid = callSid();
    const [first, ...retries] = await Promise.all(
      Array.from({ length: 6 }, () => offer(a, a.from, firstSid))
    );
    assert(first.id && first.ticket);
    assert(retries.every((replay) => replay.id === first.id && replay.ticket === first.ticket));
    assert.match(first.xml, /Welcome back after hours/);
    assert(first.ticket && first.id);
    assert.equal((await offer(a, a.from, first.sid)).id, first.id);
    const call = await streamSandbox(a.tenant, a.key, first);
    assert.match(first.xml, /consent to recording/);
    call.digit('*');
    call.digit('1');
    await call.say('request');
    await call.say('confirm');
    await call.say('human');
    const audio = await call.close();
    assert(audio > 0, 'The caller should receive streamed PCMU audio');
    await end(a, first.sid);
    await end(a, first.sid);
    const timeline = (
      await gql(
        a.token,
        'query($id:ID!){receptionistConversation(id:$id){conversation{recognized requestId visitId state outcome} turns{speaker text} callbacks{id assignee reason} transferState}}',
        { id: first.id }
      )
    ).receptionistConversation;
    assert(
      timeline.conversation.recognized && timeline.conversation.requestId && timeline.conversation.visitId,
      JSON.stringify(timeline)
    );
    assert.equal(timeline.conversation.state, 'completed');
    assert.equal(timeline.conversation.outcome, 'callback_requested');
    assert.equal(timeline.transferState, 'unavailable');
    assert.equal(timeline.callbacks.length, 1);
    assert.equal(timeline.callbacks[0].assignee, a.owner);
    assert(timeline.turns.some((turn: { text: string }) => turn.text.includes('Key 1: booking')));
    assert(timeline.turns.some((turn: { text: string }) => turn.text.includes('Yes, please book')));
    const recording = await fetch(origin + '/v1/receptionist/' + first.id + '/recording.wav', {
      headers: { authorization: 'Bearer ' + a.token }
    });
    assert.equal(recording.status, 200);
    const wav = Buffer.from(await recording.arrayBuffer());
    assert.equal(wav.subarray(0, 4).toString(), 'RIFF');
    assert(wav.length > 40000);
    assert.equal((await usage(a)).used, 100);
    await gql(a.token, '{ searchMessageThreads {id} }', {}, true);
    await gql(a.token, '{ communicationInbox {id} }');
    testContext.diagnostic(
      'Call 100 booked the offered slot and an unanswered transfer produced a callback.'
    );
    const paused = await Promise.all([offer(a), offer(a)]);
    assert(paused.every((x) => !x.path && x.xml.includes('Our line is paused.')));
    assert.equal((await usage(a)).used, 100);
    await Promise.all(
      [b, c].map(async (ac) => {
        const calls = await Promise.all([offer(ac), offer(ac)]);
        await Promise.all(
          calls.map(async (opt) => {
            const s = await streamSandbox(ac.tenant, ac.key, opt);
            await s.say('hello');
            assert((await s.close()) > 0);
            await end(ac, opt.sid);
            await end(ac, opt.sid);
          })
        );
      })
    );
    assert.equal((await usage(b)).used, 102);
    assert.equal((await usage(b)).overageMinor, 158);
    const plusUsage = await usage(c);
    assert.equal(plusUsage.used, 301);
    assert.equal(plusUsage.allowance, 300);
    assert.equal(plusUsage.overageMinor, 79);
    assert.equal(plusUsage.unlimited, false);
    const connected = await offer(c);
    const humanCall = await streamSandbox(c.tenant, c.key, connected);
    await humanCall.say('human');
    await humanCall.close();
    assert.equal(
      (
        await fixture.query(
          'SELECT state FROM receptionist_transfers WHERE tenant_id=$1 AND conversation_id=$2',
          [c.tenant, connected.id]
        )
      ).rows[0]?.state,
      'answered'
    );
    for (let replay = 0; replay < 2; replay++) {
      const ack = await simCallback(c.key, providerPath(c.tenant, 'transfer', connected.id), {
        CallSid: connected.sid,
        DialCallStatus: 'completed',
        To: c.number
      });
      assert.equal(ack.status, 200, await ack.text());
      await end(c, connected.sid);
    }
    const handoff = (
      await gql(
        c.token,
        'query($id:ID!){receptionistConversation(id:$id){conversation{state outcome} turns{text} callbacks{id} transferState}}',
        { id: connected.id }
      )
    ).receptionistConversation;
    assert.equal(handoff.transferState, 'answered');
    assert.equal(handoff.conversation.outcome, 'transferred');
    assert.equal(handoff.conversation.state, 'completed');
    assert.deepEqual(handoff.callbacks, []);
    assert.equal(
      handoff.turns.filter((turn: { text: string }) => turn.text === 'Transferred to a team member.').length,
      1
    );
    assert.equal(
      (
        await fixture.query(
          'SELECT id FROM communication_messages WHERE tenant_id=$1 AND alert_member_id IS NOT NULL',
          [c.tenant]
        )
      ).rowCount,
      0
    );
    assert.equal((await usage(c)).used, 302);
    testContext.diagnostic(
      'Concurrent calls and duplicate terminal callbacks preserved the Core and Plus pause and overage rules.'
    );
    async function missed(addr: string) {
      const x = await offer(b, addr);
      await end(b, x.sid);
      await end(b, x.sid);
      await drainCommunicationTexts(worker, b.tenant);
    }
    await missed(b.from);
    await missed(b.from);
    const stop = await simCallback(b.key, providerPath(b.tenant, 'sms'), {
      To: b.number,
      From: b.from,
      MessageSid: 'SM' + randomUUID().replaceAll('-', ''),
      Body: 'STOP'
    });
    assert.equal(stop.status, 200);
    await fixture.query(
      "UPDATE missed_call_recoveries SET reserved_at=reserved_at-interval '25 hours' WHERE tenant_id=$1",
      [b.tenant]
    );
    await missed(b.from);
    await missed(b.other);
    const mail = (
      await fixture.query(
        'SELECT recipient,count(*)::int n FROM comms_sim_sms_mailbox WHERE tenant_id=$1 GROUP BY recipient ORDER BY recipient',
        [b.tenant]
      )
    ).rows;
    assert.deepEqual(mail, [
      { recipient: b.from, n: 1 },
      { recipient: b.other, n: 1 }
    ]);
    assert.equal((await usage(b)).used, 102);
    const testVerification = (
      await gql(a.token, 'mutation($number:String!){beginReceptionistTestNumber(number:$number){code}}', {
        number: a.from
      })
    ).beginReceptionistTestNumber.code;
    const signedText = (from: string, body: string) =>
      simCallback(a.key, providerPath(a.tenant, 'sms'), {
        MessageSid: 'SM' + randomUUID().replaceAll('-', ''),
        To: a.number,
        From: from,
        Body: body
      });
    assert.equal((await signedText(a.from, testVerification)).status, 200);
    const modify = await offer(a);
    assert(modify.id && modify.ticket);
    const ms = await streamSandbox(a.tenant, a.key, modify);
    await ms.say('verify');
    let challenge = '';
    for (let i = 0; i < 60 && !challenge; i++) {
      const r = (
        await fixture.query(
          "SELECT result->>'instructions' text FROM receptionist_tool_results WHERE tenant_id=$1 AND conversation_id=$2 AND kind='verify_caller'",
          [a.tenant, modify.id]
        )
      ).rows[0];
      challenge = r?.text?.match(/CALL [A-F0-9]{10}/)?.[0] ?? '';
      if (!challenge) await pause(100);
    }
    assert(challenge, 'The live stream should issue a telephone challenge.');
    assert.equal((await signedText(a.other, challenge)).status, 200);
    assert.equal(
      (
        await fixture.query(
          'SELECT possession_verified_at FROM receptionist_conversations WHERE tenant_id=$1 AND id=$2',
          [a.tenant, modify.id]
        )
      ).rows[0].possession_verified_at,
      null
    );
    assert.equal((await signedText(a.from, challenge)).status, 200);
    await fixture.query(
      "INSERT INTO booking_work_windows(tenant_id,form_id,member_id,iso_weekday,local_start,local_end) SELECT tenant_id,form_id,member_id,iso_weekday,'10:00','10:30' FROM booking_work_windows WHERE tenant_id=$1 LIMIT 1",
      [a.tenant]
    );
    await ms.say('list');
    await ms.say('options');
    await ms.say('move');
    await ms.say('cancel');
    assert((await ms.close()) > 0);
    await end(a, modify.sid);
    const cancelled = (
      await fixture.query(
        `SELECT s.local_day,s.starts_at,v.job_id FROM schedule_items s JOIN visits v ON(v.tenant_id,v.schedule_item_id)=(s.tenant_id,s.id) WHERE v.tenant_id=$1 AND v.id=$2`,
        [a.tenant, timeline.conversation.visitId]
      )
    ).rows[0];
    assert.equal(cancelled.local_day, null);
    assert.equal(cancelled.starts_at, null);
    const changes = (
      await fixture.query(
        'SELECT note,prior_start,new_start FROM receptionist_visit_changes WHERE tenant_id=$1 AND visit_id=$2 ORDER BY created_at',
        [a.tenant, timeline.conversation.visitId]
      )
    ).rows;
    assert.equal(changes.length, 2);
    assert.match(changes[0].note, /verified caller moved/);
    assert.equal(changes[0].new_start.valueOf() - changes[0].prior_start.valueOf(), 3600000);
    assert.match(changes[1].note, /verified caller cancelled/);
    assert.equal((await usage(a)).used, 100);
    const none = await fetch(origin + '/v1/receptionist/' + modify.id + '/recording.wav', {
      headers: { authorization: 'Bearer ' + a.token }
    });
    assert.equal(none.status, 404);
    const visibleNotes = (
      await gql(a.token, 'query($parent:WorkParent!){fieldNotes(parent:$parent){id body authorId}}', {
        parent: { kind: 'job', id: cancelled.job_id }
      })
    ).fieldNotes;
    assert.equal(visibleNotes.filter((n: { authorId: string }) => n.authorId === modify.id).length, 2);
    testContext.diagnostic(
      'A phone-verified test caller rescheduled and cancelled its visit. Both changes appear on the job, and the unconsented call has no audio recording.'
    );
    const smsAccount = await seed(6, 'Plus', 0, false);
    await fixture.query("UPDATE booking_work_windows SET local_end='12:00' WHERE tenant_id=$1", [
      smsAccount.tenant
    ]);
    const staffPhone = smsAccount.number.slice(0, -3) + '811';
    const responder = randomUUID(),
      responderIdentity = randomUUID(),
      responderEmail = responderIdentity + '@example.test',
      responderPassword = randomUUID();
    await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      responderIdentity,
      responderEmail,
      await hashPassword(responderPassword)
    ]);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at) VALUES($1,$2,$3,'On call','field_crew','active',now())",
      [smsAccount.tenant, responder, responderIdentity]
    );
    const responderLogin = await fetch(origin + '/v1/session/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tenantId: smsAccount.tenant,
        email: responderEmail,
        password: responderPassword
      })
    });
    const responderToken = (await responderLogin.json()).accessToken;
    assert(responderToken);
    await gql(responderToken, 'mutation($n:String!){setMyReceptionistAlertPhone(number:$n)}', {
      n: staffPhone
    });
    await gql(smsAccount.token, 'mutation($i:AgentRuleInput!){setReceptionistRule(input:$i)}', {
      i: { keyword: 'urgent', action: 'alert_staff', memberId: responder }
    });
    const options = await gql(
      smsAccount.token,
      '{receptionistRules{keyword memberId} receptionistAlertMembers(search:"On call"){id canText}}'
    );
    assert.equal(
      options.receptionistRules.find((r: { keyword: string }) => r.keyword === 'urgent').memberId,
      responder
    );
    assert.deepEqual(options.receptionistAlertMembers, [{ id: responder, canText: true }]);
    async function reply(body: string, repeat = false) {
      const input = {
        MessageSid: 'SM' + randomUUID().replaceAll('-', ''),
        To: smsAccount.number,
        From: smsAccount.from,
        Body: body
      };
      const send = () => simCallback(smsAccount.key, providerPath(smsAccount.tenant, 'sms'), input);
      const response = await send();
      assert.equal(response.status, 200, await response.text());
      if (repeat) assert.equal((await send()).status, 200);
      await drainCommunicationTexts(worker, smsAccount.tenant);
      return (
        await fixture.query(
          'SELECT body FROM comms_sim_sms_mailbox WHERE tenant_id=$1 AND recipient=$2 ORDER BY received_at DESC LIMIT 1',
          [smsAccount.tenant, smsAccount.from]
        )
      ).rows[0]?.body as string;
    }
    assert.match(await reply('Please book a service appointment'), /What work/);
    assert.match(await reply('Gutter cleaning'), /street address/);
    assert.match(await reply('24 Alder Street'), /postal code/);
    assert.match(await reply('02110'), /Gate access/);
    assert.match(await reply('Ring the side door'), /available time/);
    assert.match(await reply('CONFIRM', true), /booked/);
    const smsBooking = (
      await fixture.query(
        "SELECT id,booking_visit_id FROM receptionist_conversations WHERE tenant_id=$1 AND channel='sms' AND booking_visit_id IS NOT NULL",
        [smsAccount.tenant]
      )
    ).rows;
    assert.equal(smsBooking.length, 1);
    const booked = (
      await fixture.query(
        `SELECT j.id,j.client_id,j.property_id FROM visits v JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id)
      WHERE v.tenant_id=$1 AND v.id=$2`,
        [smsAccount.tenant, smsBooking[0].booking_visit_id],
      )
    ).rows[0];
    const quote = (
      await gql(smsAccount.token, 'mutation($i:CreateQuoteInput!){createQuote(input:$i){id}}', {
        i: { requestId: randomUUID(), clientId: booked.client_id, propertyId: booked.property_id },
      })
    ).createQuote;
    const today = new Date().toISOString().slice(0, 10);
    const invoice = (
      await gql(smsAccount.token, 'mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}', {
        i: {
          commandId: randomUUID(),
          clientId: booked.client_id,
          issuedOn: today,
          currency: 'USD',
          lines: [{ description: 'Service', quantity: '1', unitPriceMinor: '4200', taxable: false }],
        },
      })
    ).issueFinancialInvoice;
    await gql(smsAccount.token, 'mutation($i:FinancialRecordPayment!){recordFinancialPayment(input:$i)}', {
      i: {
        commandId: randomUUID(),
        invoiceId: invoice.id,
        method: 'cash',
        receivedOn: today,
        amountMinor: '1200',
      },
    });
    const screen = (
      await gql(smsAccount.token, 'mutation($i:IncomingCallInput!){receiveInboundVoipCall(input:$i)}', {
        i: {
          providerCallSid: callSid(),
          fromE164: smsAccount.from,
          toE164: smsAccount.number,
        },
      })
    ).receiveInboundVoipCall;
    assert.equal(screen.client.id, booked.client_id);
    assert.ok(screen.jobs.some((row: { id: string }) => row.id === booked.id));
    assert.ok(screen.quotes.some((row: { id: string }) => row.id === quote.id));
    assert.deepEqual(screen.unpaid, [{ currency: 'USD', amount_minor: '3000' }]);
    const voicemail = (
      await gql(smsAccount.token, 'mutation($i:VoicemailInput!){recordVoipVoicemail(input:$i)}', {
        i: {
          callId: screen.call.id,
          audioRef: 'sim:parity-voicemail',
          durationSeconds: 7,
        },
      })
    ).recordVoipVoicemail;
    assert.equal(voicemail.transcription_status, 'completed');
    assert.ok(voicemail.transcript.trim());
    const reviewed = (
      await gql(smsAccount.token, 'query($id:ID!){receptionistConversation(id:$id){summary}}', {
        id: smsBooking[0].id
      })
    ).receptionistConversation.summary;
    assert.match(reviewed, /Service request recorded/);
    assert.match(reviewed, /Appointment booked/);
    for (const action of ['reschedule', 'cancel']) {
      const challenge = await reply(action + ' my appointment');
      const code = challenge.match(/CALL [0-9A-F]{10}/)?.[0];
      assert(code, challenge);
      assert.match(await reply(code), /Which appointment/);
      const response = await reply('1');
      if (action === 'reschedule') {
        assert.match(response, /Choose a new time/);
        assert.match(await reply('1'), /Move the visit/);
      } else assert.match(response, /Cancel the visit/);
      assert.match(await reply('CONFIRM', true), action === 'cancel' ? /cancelled/ : /moved/);
    }
    assert.match(await reply('This is urgent', true), /follow up/);
    const alerts = await fixture.query(
      'SELECT body FROM comms_sim_sms_mailbox WHERE tenant_id=$1 AND recipient=$2',
      [smsAccount.tenant, staffPhone]
    );
    assert.equal(alerts.rowCount, 1);
    assert.match(alerts.rows[0].body, /urgent Receptionist/);
    const privateHistory = (await gql(smsAccount.token, '{communicationInbox{remote}}')).communicationInbox;
    assert(
      !privateHistory.some((r: { remote: string }) => r.remote === staffPhone),
      'Staff alerts should stay out of customer history.'
    );
    const smsThread = await fixture.query(
      'SELECT id FROM communication_threads WHERE tenant_id=$1 AND remote_address=$2',
      [smsAccount.tenant, smsAccount.from]
    );
    // Legitimate retained history predating the current exchange, including legacy archived bodies.
    await fixture.query(
      "INSERT INTO communication_messages(tenant_id,thread_id,source,channel,direction,body_ciphertext,command_key,recorded_at) SELECT $1,$2,'transactional','sms','outbound','\\x00','archived:'||n,now()-interval '1 year'+n*interval '1 minute' FROM generate_series(1,505) n",
      [smsAccount.tenant, smsThread.rows[0].id]
    );
    const historyPage = async (before?: string) =>
      (
        await gql(
          smsAccount.token,
          'query($id:ID!,$b:ID){visibleThreadMessages(id:$id,human:false,before:$b,limit:3){id body}}',
          { id: smsThread.rows[0].id, b: before }
        )
      ).visibleThreadMessages;
    const latest = await historyPage(),
      priorPage = await historyPage(latest[0].id);
    assert.equal(latest.length, 3);
    assert.match(latest.at(-1).body, /follow up/);
    assert.equal(new Set([...latest, ...priorPage].map((r: { id: string }) => r.id)).size, 6);
    const full = (
      await gql(smsAccount.token, 'query($id:ID!){visibleThreadMessages(id:$id,human:false){id body}}', {
        id: smsThread.rows[0].id
      })
    ).visibleThreadMessages;
    assert.equal(full.length, 500);
    assert.match(full.at(-1).body, /follow up/);
    await gql(smsAccount.token, 'mutation($n:String!){registerStaffNumber(number:$n)}', {
      n: smsAccount.number
    });
    const manage = (u: boolean, a: boolean) =>
      gql(
        smsAccount.token,
        'mutation($id:ID!,$u:Boolean!,$a:Boolean!){updateThreadIdentity(id:$id,unread:$u,archived:$a)}',
        { id: smsThread.rows[0].id, u, a }
      );
    await manage(false, false);
    assert.equal(
      (await gql(smsAccount.token, '{searchMessageThreads(unread:true){id}}')).searchMessageThreads.length,
      0
    );
    await manage(true, true);
    assert.equal(
      (await gql(smsAccount.token, '{searchMessageThreads(archived:true,unread:true){id}}'))
        .searchMessageThreads[0].id,
      smsThread.rows[0].id
    );
    await manage(true, false);
    assert.equal(
      (await gql(smsAccount.token, '{myReceptionistCallbacks{id}}')).myReceptionistCallbacks.length,
      0
    );
    const mine = (await gql(responderToken, '{myReceptionistCallbacks{id reason remote}}'))
      .myReceptionistCallbacks;
    assert.equal(mine[0].remote, smsAccount.from);
    assert.match(mine[0].reason, /urgent/);
    await gql(responderToken, 'mutation($id:ID!){finishMyReceptionistCallback(id:$id)}', { id: mine[0].id });
    assert.equal(
      (await gql(responderToken, '{myReceptionistCallbacks{id}}')).myReceptionistCallbacks.length,
      0
    );
    testContext.diagnostic(
      'Signed SMS booked, verified, moved and cancelled real work, replayed commands, privately alerted staff and paged backwards through the newest replies.'
    );
    const threadKey = smsThread.rows[0].id,
      findClient = async (phone: string) =>
        (
          await fixture.query(
            "SELECT c.client_id FROM contacts c JOIN contact_methods m ON(m.tenant_id,m.contact_id)=(c.tenant_id,c.id) WHERE c.tenant_id=$1 AND m.kind='phone' AND m.normalized_value=$2",
            [smsAccount.tenant, phone]
          )
        ).rows[0].client_id;
    const current = await findClient(smsAccount.from),
      otherClient = await findClient(smsAccount.other);
    const staffSend = (body: string, denied = false) =>
      gql(
        smsAccount.token,
        'mutation($i:StaffTextInput!){sendStaffText(input:$i){id}}',
        { i: { commandId: randomUUID(), threadId: threadKey, body } },
        denied
      );
    const waiting = (await staffSend('Pending private customer reply')).sendStaffText.id;
    const assign = (client: string) =>
      gql(smsAccount.token, 'mutation($id:ID!,$c:ID!){updateThreadIdentity(id:$id,clientId:$c)}', {
        id: threadKey,
        c: client
      });
    await assign(otherClient);
    await staffSend('Do not send with another contact consent', true);
    assert.equal(
      (
        await fixture.query('SELECT state FROM comms_sms_queue WHERE tenant_id=$1 AND message_id=$2', [
          smsAccount.tenant,
          waiting
        ])
      ).rows[0].state,
      'suppressed'
    );
    await assign(current);
    const document = randomUUID();
    const job = (
      await fixture.query('SELECT job_id FROM visits WHERE tenant_id=$1 AND id=$2', [
        smsAccount.tenant,
        smsBooking[0].booking_visit_id
      ])
    ).rows[0].job_id;
    await fixture.query(
      "INSERT INTO communication_messages(tenant_id,id,thread_id,source,channel,direction,body_ciphertext,command_key,job_id,sent_at) VALUES($1,$2,$3,'transactional','email','outbound','\\x00','historical-delivery',$4,now())",
      [smsAccount.tenant, document, threadKey, job]
    );
    await fixture.query(
      "INSERT INTO message_delivery_events(tenant_id,message_id,event_type,provider_event_key,occurred_at) VALUES($1,$2,'opened','historical-open',now()),($1,$2,'bounced','historical-bounce',now()+interval '1 second')",
      [smsAccount.tenant, document]
    );
    const event = (
      await gql(
        smsAccount.token,
        'query($id:ID!){visibleThreadMessages(id:$id,human:false,limit:1){id delivery openCount lastOpenedAt bouncedAt work{kind path}}}',
        { id: threadKey }
      )
    ).visibleThreadMessages[0];
    assert.equal(event.id, document);
    assert.equal(event.delivery, 'bounced');
    assert.equal(event.openCount, 1);
    assert(event.lastOpenedAt && event.bouncedAt);
    assert.deepEqual(event.work, [{ kind: 'job', path: '/jobs/' + job }]);
    await gql(smsAccount.token, 'mutation($id:ID!){removeCustomerThread(id:$id)}', { id: threadKey });
    assert(
      !(await gql(smsAccount.token, '{searchMessageThreads{id}}')).searchMessageThreads.some(
        (x: { id: string }) => x.id === threadKey
      )
    );
    assert.equal(
      (
        await fixture.query(
          "SELECT count(*)::int n FROM audit_events WHERE tenant_id=$1 AND object_id=$2 AND event_type='communication_thread.deleted'",
          [smsAccount.tenant, threadKey]
        )
      ).rows[0].n,
      1
    );
    assert.equal(
      (
        await fixture.query(
          "SELECT count(*)::int n FROM message_delivery_events WHERE tenant_id=$1 AND message_id=$2 AND event_type IN('opened','bounced')",
          [smsAccount.tenant, document]
        )
      ).rows[0].n,
      2
    );
    await reply('Hello again');
    const reopened = await historyPage();
    assert.equal(reopened.length, 1);
    assert.notEqual(reopened[0].id, document);
    const imgQuestion = randomUUID(),
      account = await seed(7, 'Plus', 0, false, imgQuestion),
      newCaller = account.number.slice(0, -3) + '788';
    async function intakeText(body: string, picture = false, from = newCaller) {
      const sid = 'SM' + randomUUID().replaceAll('-', ''),
        extra: Record<string, string> = {};
      if (picture) {
        const mid = randomUUID(),
          bytes = await readFile(new URL('./fixtures/inspection-flower.jpg', import.meta.url));
        await fixture.query(
          "INSERT INTO comms_sim_inbound_media(tenant_id,id,message_sid,media_type,bytes) VALUES($1,$2,$3,'image/jpeg',$4)",
          [account.tenant, mid, sid, bytes]
        );
        Object.assign(extra, { NumMedia: '1', MediaContentType0: 'image/jpeg', MediaUrl0: 'sim:' + mid });
      }
      const result = await simCallback(account.key, providerPath(account.tenant, 'sms'), {
        To: account.number,
        From: from,
        MessageSid: sid,
        Body: body,
        ...extra
      });
      assert.equal(result.status, 200, await result.text());
      await drainCommunicationTexts(worker, account.tenant);
      return (
        await fixture.query(
          'SELECT body FROM comms_sim_sms_mailbox WHERE tenant_id=$1 AND recipient=$2 ORDER BY received_at DESC LIMIT 1',
          [account.tenant, from]
        )
      ).rows[0].body as string;
    }
    for (const text of [
      'Request service',
      'Tree inspection',
      'June Sample',
      'june@example.test',
      '20 New St',
      '02110',
      'Boston',
      'US',
      '42.36, -71.06'
    ])
      await intakeText(text);
    assert.match(await intakeText('', true), /request was submitted/);
    const persisted = (
      await fixture.query(
        "SELECT r.summary,u.question_id,length(b.content) size FROM requests r JOIN request_uploads u ON(u.tenant_id,u.request_id)=(r.tenant_id,r.id) JOIN intake_image_content b ON(b.tenant_id,b.id)=(u.tenant_id,u.asset_id) WHERE r.tenant_id=$1 AND r.origin='receptionist'",
        [account.tenant]
      )
    ).rows;
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].summary, 'Tree inspection');
    assert.equal(persisted[0].question_id, imgQuestion);
    assert(persisted[0].size > 0);
    await gql(account.token, 'mutation($n:String!){registerStaffNumber(number:$n)}', { n: account.number });
    const threadedPhoto = (
      await fixture.query(
        'SELECT m.thread_id,mm.asset_id FROM communication_messages m JOIN message_media mm ON(mm.tenant_id,mm.message_id)=(m.tenant_id,m.id) WHERE m.tenant_id=$1',
        [account.tenant]
      )
    ).rows[0];
    const readImage = () =>
      fetch(origin + '/v1/messages/' + threadedPhoto.thread_id + '/media/' + threadedPhoto.asset_id, {
        headers: { authorization: 'Bearer ' + account.token }
      });
    assert.equal((await readImage()).status, 200);
    await gql(account.token, 'mutation($id:ID!){removeCustomerThread(id:$id)}', {
      id: threadedPhoto.thread_id
    });
    await intakeText('hello again');
    assert.equal((await readImage()).status, 404);
    await fixture.query(
      'UPDATE booking_forms SET service_area=ST_Multi(ST_MakeEnvelope(-73.25,44.45,-73.20,44.5,4326)) WHERE tenant_id=$1',
      [account.tenant]
    );
    const caller = account.number.slice(0, -3) + '789';
    const textAddress = (body: string, picture = false) => intakeText(body, picture, caller);
    for (const text of [
      'Book a visit',
      'Tree pruning',
      'Wren Sample',
      'wren@example.test',
      'Street',
      '05401',
      'Burlington'
    ])
      await textAddress(text);
    const choices = await textAddress('US');
    assert.match(choices, /1\. 1 Main Street/);
    assert.match(choices, /2\. 20 Pine Street/);
    assert.match(await textAddress('9'), /listed address number/);
    assert.match(await textAddress('2'), /Damage photo/);
    assert.match(await textAddress('', true), /available time/);
    assert.match(await textAddress('CONFIRM'), /booked/);
    const selected = await fixture.query(
      `SELECT p.address_line,ST_Y(p.location::geometry) latitude,ST_X(p.location::geometry) longitude,r.summary,c.booking_visit_id
      FROM receptionist_conversations c JOIN requests r ON(r.tenant_id,r.id)=(c.tenant_id,c.intake_request_id) JOIN properties p ON(p.tenant_id,p.id)=(r.tenant_id,r.property_id)
      WHERE c.tenant_id=$1 AND c.remote_address=$2 AND c.channel='sms'`,
      [account.tenant, caller]
    );
    assert.equal(selected.rowCount, 1);
    assert.equal(selected.rows[0].address_line, '20 Pine Street');
    assert.equal(selected.rows[0].latitude, 44.47914);
    assert.equal(selected.rows[0].longitude, -73.21731);
    assert(selected.rows[0].booking_visit_id);
    const outside = account.number.slice(0, -3) + '790';
    const outsideText = (body: string) => intakeText(body, false, outside);
    for (const text of [
      'Request service',
      'Storm repairs',
      'Drew Sample',
      'drew@example.test',
      '115 State Street',
      '05602',
      'Montpelier'
    ])
      await outsideText(text);
    assert.match(await outsideText('US'), /1\. 115 State Street/);
    assert.match(await outsideText('1'), /outside the service area.*HUMAN/);
    assert.match(await outsideText('HUMAN'), /assigned to call you back/);
    const outsideFollowup = await fixture.query(
      `SELECT c.intake_request_id,c.booking_visit_id,task.reason FROM receptionist_conversations c JOIN receptionist_callbacks task ON(task.tenant_id,task.conversation_id)=(c.tenant_id,c.id) WHERE c.tenant_id=$1 AND c.remote_address=$2`,
      [account.tenant, outside]
    );
    assert.equal(outsideFollowup.rowCount, 1);
    assert.equal(outsideFollowup.rows[0].intake_request_id, null);
    assert.equal(outsideFollowup.rows[0].booking_visit_id, null);
    assert.match(outsideFollowup.rows[0].reason, /115 State Street/);
    testContext.diagnostic(
      'A new SMS customer selected a numbered address and booked without supplying coordinates. An out-of-area address produced a callback with the address and no booking.'
    );
    const forgery = await fetch(origin + providerPath(a.tenant, 'call'), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-fsm-telephony-signature': 'wrong' },
      body: new URLSearchParams({ From: a.from, To: a.number, CallSid: callSid() })
    });
    assert.equal(forgery.status, 403);
  } finally {
    if (before === undefined) delete process.env.FSM_API_ORIGIN;
    else process.env.FSM_API_ORIGIN = before;
    if (mode === undefined) delete process.env.FSM_TELEPHONY_MODE;
    else process.env.FSM_TELEPHONY_MODE = mode;
    if (placesMode === undefined) delete process.env.FSM_PLACES_MODE;
    else process.env.FSM_PLACES_MODE = placesMode;
    if (answeredNumbers === undefined) delete process.env.FSM_TELEPHONY_SIM_ANSWERED_NUMBERS;
    else process.env.FSM_TELEPHONY_SIM_ANSWERED_NUMBERS = answeredNumbers;
    if (server) await server.close();
    await Promise.all([appPool.end(), identityPool.end(), worker.end(), fixture.end()]);
  }
});
