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
    mode = process.env.FSM_TELEPHONY_MODE;
  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    server = await buildServer({ appPool, identityPool });
    const origin = await server.listen({ host: '127.0.0.1', port: 0 });
    process.env.FSM_API_ORIGIN = origin;
    process.env.FSM_TELEPHONY_MODE = 'simulator';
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
      pauseAtCap: boolean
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
                  questions: [{ id: randomUUID(), label: 'Gate access', kind: 'text', required: true }]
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
          i: { keyword: 'human', action: 'transfer_call', destination: '+16175550199' }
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
      seed(3, 'Plus', 101, false)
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
    assert.equal((await usage(c)).used, 103);
    assert.equal((await usage(c)).overageMinor, 0);
    assert.equal((await usage(c)).unlimited, true);
    testContext.diagnostic(
      'Concurrent calls and duplicate terminal callbacks preserved the pause, overage and unlimited subscription boundaries.'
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
    if (server) await server.close();
    await Promise.all([appPool.end(), identityPool.end(), worker.end(), fixture.end()]);
  }
});
