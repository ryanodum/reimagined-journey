import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { offerVoice, streamSandbox, callSid } from '../../packages/connectors/src/voice-sandbox.ts';
import { readFaqHTML } from '../../packages/connectors/src/receptionist-faq.ts';
import { test } from 'node:test';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { providerPath, simCallback } from '../../packages/connectors/src/telephony.ts';
import { drainCommunicationTexts } from '../../services/worker/src/communications.ts';
test('AP105/AP071 verified business routing and AP067/068/070 answering across signed calls, texts, scopes and actual PCMU streams', async () => {
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    worker = new Pool({
      connectionString: process.env.FSM_TEST_DATABASE_URL,
      options: '-c role=fsm_worker_runtime'
    }),
    appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const t = randomUUID(),
    id = randomUUID(),
    member = randomUUID(),
    email = id + '@example.test',
    pass = randomUUID(),
    exchange = '+1' + (200 + (Number.parseInt(t.slice(0, 7), 16) % 770)) + '555',
    n = exchange + String(1000 + (Number.parseInt(t.slice(9, 13), 16) % 8000)),
    from = exchange + '0199',
    previous = process.env.FSM_API_ORIGIN;
  let app: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    await fixture.query(
      "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Message office','US','USD','UTC')",
      [t]
    );
    await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      id,
      email,
      await hashPassword(pass)
    ]);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at) VALUES($1,$2,$3,'Dispatcher','owner','active',now())",
      [t, member, id]
    );
    await fixture.query(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Grow',1,'paid','month_to_month',tstzrange(now()-interval '4 days',null,'[)'),19000)",
      [t]
    );
    app = await buildServer({ appPool, identityPool });
    const host = await app.listen({ host: '127.0.0.1', port: 0 });
    process.env.FSM_API_ORIGIN = host;
    const session = await fetch(host + '/v1/session/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: t, email, password: pass })
    });
    assert.equal(session.status, 200);
    const token = (await session.json()).accessToken;
    async function gql(q: string, vars: Record<string, unknown> = {}, error?: string) {
      const resp = await fetch(host + '/api/graphql/2026-11-01', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ query: q, variables: vars })
      });
      const body = await resp.json();
      assert.equal(resp.status, 200, JSON.stringify(body));
      if (error) {
        assert.equal(body.errors?.[0].extensions.code, error, JSON.stringify(body));
        return;
      }
      assert.equal(body.errors, undefined, JSON.stringify(body));
      return body.data;
    }

    const gqlConfig = 'mutation($i:AgentConfigInput!){configureReceptionistLine(input:$i){number}}';
    const configure = {
      number: n,
      timezone: 'UTC',
      pauseAtCap: true,
      fallback: 'Please call the team.',
      voice: 'marin',
      voiceEnabled: true,
      smsEnabled: true,
      recoveryEnabled: false
    };
    const staffId = (await gql('mutation($n:String!){registerStaffNumber(number:$n)}', { n }))
      .registerStaffNumber;
    const key = (await fixture.query('SELECT secret FROM comms_simulator_keys WHERE tenant_id=$1', [t]))
      .rows[0].secret;
    const inbound = (to: string, src: string, extra: Record<string, string> = {}) =>
      simCallback(key, providerPath(t, 'call'), { To: to, From: src, CallSid: callSid(), ...extra });
    const route =
      'mutation($id:ID!,$r:String!,$n:String){configureInboundCallRoute(numberId:$id,route:$r,forward:$n)}';
    const forward = exchange + '0177',
      external = exchange + '0166',
      line = staffId;
    await gql(route, { id: line, r: 'forward', n: forward }, 'INVALID_INPUT');
    await gql(route, { id: line, r: 'receptionist' }, 'FORBIDDEN');
    const begin =
      'mutation($l:ID!,$n:String!,$p:String!){beginLineVerification(lineId:$l,number:$n,purpose:$p)}';
    const verify = 'mutation($id:ID!,$c:String!){verifyForwardedLine(id:$id,code:$c)}';
    const prove = async (number: string, purpose: string) => {
      const id = (await gql(begin, { l: line, n: number, p: purpose })).beginLineVerification;
      await gql(begin, { l: line, n: number, p: purpose }, 'CONFLICT');
      const code = (
        await fixture.query(
          'SELECT announcement FROM receptionist_sim_verification_calls WHERE tenant_id=$1 AND destination=$2 ORDER BY created_at DESC LIMIT 1',
          [t, number]
        )
      ).rows[0].announcement;
      assert.equal((await gql(verify, { id, c: '000000' })).verifyForwardedLine, false);
      assert.equal((await gql(verify, { id, c: code })).verifyForwardedLine, true);
    };
    await gql(begin, { l: line, n, p: 'outbound' }, 'INVALID_INPUT');
    assert.equal((await gql('{telephoneRoutingAvailable}')).telephoneRoutingAvailable, true);
    await prove(forward, 'outbound');
    await gql(route, { id: line, r: 'forward', n: forward });
    assert.match(await (await inbound(n, from)).text(), new RegExp('<Dial[^>]*>\\' + forward + '<'));
    assert.match(await (await inbound(n, forward)).text(), /Reject/);
    await fixture.query("UPDATE subscriptions SET plan='Core' WHERE tenant_id=$1", [t]);
    assert.match(await (await inbound(n, from)).text(), /Reject/);
    await fixture.query(
      "INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount,pause_at_cap) VALUES($1,'receptionist',tstzrange(now()-interval '1 day',null,'[)'),9900,true)",
      [t]
    );
    assert.equal((await gql('{telephoneRoutingAvailable}')).telephoneRoutingAvailable, false);
    await gql(gqlConfig, { i: configure });
    await prove(external, 'inbound');
    assert.match(await (await inbound(n, from, { ForwardedFrom: external })).text(), /<Connect><Stream/);
    for (const bad of [n, exchange + '0112'])
      assert.match(await (await inbound(n, from, { ForwardedFrom: bad })).text(), /Reject/);
    const lines = (
      await gql('{telephoneRoutingLines(purpose:"inbound"){destinations{number observed}}}')
    ).telephoneRoutingLines;
    assert.equal(lines[0].destinations[0].observed, true);
    const voice =
      'mutation($v:String!,$a:String!,$d:Int!){configureAgentVoice(voice:$v,ambient:$a,delaySeconds:$d){voice ambient delaySeconds}}';
    await gql(voice, { v: 'cedar', a: 'office', d: 4 });
    const offered = await offerVoice(t, key, n, from);
    assert.match(offered.xml, /<Pause length="4"/);
    const readMedia = async (o: typeof offered, disconnect = false) => {
      const connection = await streamSandbox(t, key, o);
      await connection.say('hello');
      if (disconnect) {
        for (let i = 0; i < 300 && connection.audioBytes() === 0; i++)
          await new Promise((r) => setTimeout(r, 15));
        await new Promise((r) => setTimeout(r, 180));
        connection.end();
      } else await connection.close();
      assert(connection.audioBytes() > 800);
      return connection.audioDigest();
    };
    const original = await readMedia(offered, true);
    await gql(voice, { v: 'marin', a: 'none', d: 0 });
    const reconnect = await offerVoice(t, key, n, from, offered.sid);
    assert.equal(reconnect.id, offered.id);
    assert.match(reconnect.xml, /<Pause length="4"/);
    assert.match(reconnect.xml, /<Say voice="Polly.Matthew"/);
    assert.equal(await readMedia(reconnect), original);
    const next = await offerVoice(t, key, n, from);
    assert.doesNotMatch(next.xml, /<Pause/);
    assert.match(next.xml, /<Say voice="Polly.Joanna"/);
    assert.notEqual(await readMedia(next), original);
    await gql(voice, { v: 'cedar', a: 'sea', d: 4 }, 'INVALID_INPUT');
    const foreign = randomUUID(),
      foreignIdentity = randomUUID(),
      foreignMember = randomUUID();
    await fixture.query(
      "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Other office','US','USD','UTC')",
      [foreign]
    );
    await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      foreignIdentity,
      foreignIdentity + '@example.test',
      await hashPassword(pass)
    ]);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at) VALUES($1,$2,$3,'Other owner','owner','active',now())",
      [foreign, foreignMember, foreignIdentity]
    );
    await fixture.query(
      "INSERT INTO receptionist_knowledge(tenant_id,kind,body,revision,active,approved_by) VALUES($1,'policy','Slate: foreign tenant private diagnostic.',1,true,$2)",
      [foreign, foreignMember]
    );
    const site = randomUUID(),
      rel = randomUUID(),
      page = randomUUID(),
      sub = 'work' + t.replaceAll('-', ''),
      url = 'https://' + sub + '.fieldwork.localhost/faq';
    await fixture.query(
      "INSERT INTO business_sites(tenant_id,id,subdomain,story) VALUES($1,$2,$3,'Service office')",
      [t, site, sub]
    );
    await fixture.query(
      "INSERT INTO site_releases(tenant_id,id,site_id,revision,state,published_at) VALUES($1,$2,$3,1,'live',now())",
      [t, rel, site]
    );
    await fixture.query(
      "INSERT INTO site_pages(tenant_id,id,release_id,slug,position,navigation_label,title,description) VALUES($1,$2,$3,'faq',0,'FAQ','FAQ','Questions')",
      [t, page, rel]
    );
    await fixture.query(
      "INSERT INTO site_sections(tenant_id,page_id,section_type,position,content) VALUES($1,$2,'faq',0,$3)",
      [
        t,
        page,
        JSON.stringify({
          items: [{ title: 'Do you repair slate roofs?', body: 'We repair heritage slate roofs.' }]
        })
      ]
    );
    const faq = (await gql('mutation($u:String!){importReceptionistWebsiteFAQ(url:$u)}', { u: url }))
      .importReceptionistWebsiteFAQ[0];
    const publish = 'mutation($id:ID!,$a:Boolean!){setReceptionistKnowledgePublished(id:$id,active:$a)}';
    const incoming = (sender: string, body: string, sid = 'SM' + randomUUID().replaceAll('-', '')) =>
      simCallback(key, providerPath(t, 'sms'), { To: n, From: sender, Body: body, MessageSid: sid });
    const checkText = async (sender: string, body: string, sid?: string) => {
      const response = await incoming(sender, body, sid);
      assert.equal(response.status, 200, await response.text());
      await drainCommunicationTexts(worker, t);
      return (
        await fixture.query(
          'SELECT body FROM comms_sim_sms_mailbox WHERE tenant_id=$1 AND recipient=$2 ORDER BY received_at DESC LIMIT 1',
          [t, sender]
        )
      ).rows[0]?.body;
    };
    assert.doesNotMatch(await checkText(from, 'Do you repair slate roofs?'), /heritage/);
    await gql(publish, { id: faq, a: true });
    assert.doesNotMatch(await checkText(from, 'Do you repair slate roofs?'), /heritage/);
    const newCaller = exchange + '0181',
      sid = 'SM' + randomUUID().replaceAll('-', '');
    assert.match(await checkText(newCaller, 'Do you repair slate roofs?', sid), /heritage slate roofs/);
    const followUp = await checkText(newCaller, 'What about those?');
    assert.match(followUp, /heritage slate roofs/);
    assert.doesNotMatch(followUp, /foreign tenant/);
    assert.equal(
      (
        await fixture.query(
          "SELECT count(*)::int AS count FROM receptionist_conversations c JOIN receptionist_charges m ON(m.tenant_id,m.conversation_id)=(c.tenant_id,c.id) WHERE c.tenant_id=$1 AND c.remote_address=$2 AND c.channel='sms'",
          [t, newCaller]
        )
      ).rows[0].count,
      1
    );
    await incoming(newCaller, 'Do you repair slate roofs?', sid);
    const count = await fixture.query(
      'SELECT count(*)::int n FROM communication_messages WHERE tenant_id=$1 AND command_key=$2',
      [t, 'reply:' + sid]
    );
    assert.equal(count.rows[0].n, 1);
    const testConversation = (
      await gql(
        'mutation($id:ID!){receiveReceptionistText(commandId:$id,body:"Do you repair slate roofs?")}',
        { id: randomUUID() }
      )
    ).receiveReceptionistText;
    const testText = (
      await gql('query($id:ID!){receptionistConversation(id:$id){turns{text speaker}}}', {
        id: testConversation
      })
    ).receptionistConversation;
    assert(
      testText.turns.some(
        (v: { text: string; speaker: string }) =>
          v.speaker === 'assistant' && v.text.includes('heritage')
      )
    );
    await gql(publish, { id: faq, a: false });
    assert.doesNotMatch(await checkText(exchange + '0182', 'Do you repair slate roofs?'), /heritage/);
    await incoming(newCaller, 'STOP');
    const before = (
      await fixture.query(
        'SELECT count(*)::int n FROM comms_sim_sms_mailbox WHERE tenant_id=$1 AND recipient=$2',
        [t, newCaller]
      )
    ).rows[0].n;
    await checkText(newCaller, 'Do you repair slate roofs?');
    assert.equal(
      (
        await fixture.query(
          'SELECT count(*)::int n FROM comms_sim_sms_mailbox WHERE tenant_id=$1 AND recipient=$2',
          [t, newCaller]
        )
      ).rows[0].n,
      before
    );
    assert.equal(
      (await gql('{communicationAccess{human receptionist}}')).communicationAccess.human,
      false
    );
    await gql('{searchMessageThreads{remote}}', {}, 'FORBIDDEN');
    await gql(route, { id: line, r: 'forward', n: forward }, 'FORBIDDEN');
  } finally {
    if (previous === undefined) delete process.env.FSM_API_ORIGIN;
    else process.env.FSM_API_ORIGIN = previous;
    if (app) await app.close();
    await Promise.all([fixture.end(), appPool.end(), identityPool.end(), worker.end()]);
  }
});

test('Public FAQ scraper extracts semantic accordions and FAQPage JSON-LD, excluding script content', () => {
  assert.deepEqual(
    readFaqHTML(
      '<script type="application/ld+json">{"@type":"FAQPage","mainEntity":[{"name":"Where?","acceptedAnswer":{"text":"<p>Boston</p>"}}]}</script><details><summary>Hours?</summary><p>8 to 5</p></details><script><details><summary>Hidden?</summary>Ignore</details></script>'
    ),
    ['Where?\nBoston', 'Hours?\n8 to 5']
  );
});

test('Twilio verification call submits a private spoken code to the verified-line challenge destination', async (ctx) => {
  const { TwilioTelephony } = await import('../../packages/connectors/src/telephony.ts');
  const t = randomUUID(),
    sid = 'AC' + '1'.repeat(32),
    previous = process.env.FSM_TWILIO_ACCOUNTS;
  process.env.FSM_TWILIO_ACCOUNTS = JSON.stringify({
    [t]: { accountSid: sid, authToken: 'local-contract-secret' }
  });
  try {
    const fake = ctx.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      assert.equal(url, 'https://api.twilio.com/2010-04-01/Accounts/' + sid + '/Calls.json');
      assert.equal(init.method, 'POST');
      const f = init.body as URLSearchParams;
      assert.equal(f.get('From'), '+12025550123');
      assert.equal(f.get('To'), '+12025550128');
      assert.match(f.get('Twiml') ?? '', /<Say>.*1, 2, 3, 4, 5, 6/);
      assert(!f.has('Record'));
      return new Response(JSON.stringify({ sid: 'CA' + '2'.repeat(32) }), { status: 201 });
    });
    await new TwilioTelephony().announceVerification(
      {} as import('pg').PoolClient,
      t,
      '+12025550123',
      '+12025550128',
      '123456'
    );
    assert.equal(fake.mock.callCount(), 1);
  } finally {
    if (previous === undefined) delete process.env.FSM_TWILIO_ACCOUNTS;
    else process.env.FSM_TWILIO_ACCOUNTS = previous;
  }
});
