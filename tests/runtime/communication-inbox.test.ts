import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { providerPath, simCallback } from '../../packages/connectors/src/telephony.ts';
import { drainCommunicationTexts } from '../../services/worker/src/communications.ts';
test('Shared staff messaging binds MMS to its thread, serves scoped assets, shares read state and rechecks STOP', async () => {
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
    exchange = '+1'+(200+Number.parseInt(t.slice(0,7),16)%770)+'555',
    n=exchange+String(1000+Number.parseInt(t.slice(9,13),16)%8000),
    from=exchange+'0199',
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
    const access = '{communicationAccess{history human receptionist}}';
    assert.deepEqual((await gql(access)).communicationAccess, {
      history: true,
      human: false,
      receptionist: false
    });
    await gql('mutation($n:String!){registerStaffNumber(number:$n)}', { n });
    assert((await gql(access)).communicationAccess.human);
    const key = (await fixture.query('SELECT secret FROM comms_simulator_keys WHERE tenant_id=$1', [t]))
      .rows[0].secret;
    const inboundSid = () => 'SM' + randomUUID().replaceAll('-', '');
    const incoming = async (sid: string, body: string, extra: Record<string, string> = {}) =>
      simCallback(key, providerPath(t, 'sms'), { MessageSid: sid, To: n, From: from, Body: body, ...extra });
    const bytes = await readFile(new URL('./fixtures/inspection-flower.jpg', import.meta.url)),
      sid = inboundSid();
    const simAsset = (
      await fixture.query(
        'INSERT INTO comms_sim_inbound_media(tenant_id,message_sid,media_type,bytes) VALUES($1,$2,$3,$4) RETURNING id',
        [t, sid, 'image/jpeg', bytes]
      )
    ).rows[0].id;
    const extra = { NumMedia: '1', MediaContentType0: 'image/jpeg', MediaUrl0: 'sim:' + simAsset };
    const received = await incoming(sid, 'Please review this flower bed.', extra);
    assert.equal(received.status, 200, await received.text());
    assert.equal((await incoming(sid, 'Please review this flower bed.', extra)).status, 200);
    const threads = (
      await gql('query($s:String){searchMessageThreads(search:$s,unread:true){id unread remote}}', {
        s: from
      })
    ).searchMessageThreads;
    assert.equal(threads.length, 1);
    const thread = threads[0].id;
    const messages = async (human: boolean) =>
      (
        await gql(
          'query($id:ID!,$human:Boolean!){visibleThreadMessages(id:$id,human:$human){id images body direction channel author}}',
          { id: thread, human }
        )
      ).visibleThreadMessages;
    const history = await messages(false);
    assert.equal(history.length, 0);
    const original = await messages(true);
    assert.equal(original.length, 1);
    assert.equal(original[0].channel, 'mms');
    const image = await fetch(host + `/v1/messages/${thread}/media/${original[0].images[0]}`, {
      headers: { authorization: 'Bearer ' + token }
    });
    assert.equal(image.status, 200);
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), bytes);
    const postImage = async (command: string, body: Buffer) =>
      fetch(host + `/v1/messages/${thread}/uploads/${command}`, {
        method: 'POST',
        headers: { 'content-type': 'image/jpeg', authorization: 'Bearer ' + token },
        body: new Uint8Array(body)
      });
    const uploadId = randomUUID(),
      upload = await postImage(uploadId, bytes);
    assert.equal(upload.status, 201, await upload.clone().text());
    const asset = (await upload.json()).assetId;
    assert.equal((await (await postImage(uploadId, bytes)).json()).assetId, asset);
    assert.equal((await postImage(randomUUID(), Buffer.from('not a real JPEG'))).status, 422);
    const command = {
      threadId: thread,
      commandId: randomUUID(),
      body: 'Thanks. The dispatcher will review it.',
      mediaIds: [asset]
    };
    const send = 'mutation($i:StaffTextInput!){sendStaffText(input:$i){id threadId}}';
    const msg = (await gql(send, { i: command })).sendStaffText;
    assert.equal((await gql(send, { i: command })).sendStaffText.id, msg.id);
    await gql(send, { i: { ...command, body: 'different' } }, 'CONFLICT');
    await gql(send, { i: { ...command, commandId: randomUUID(), body: 'x'.repeat(1601) } }, 'INVALID_INPUT');
    await gql(
      send,
      {
        i: { ...command, commandId: randomUUID(), mediaIds: Array.from({ length: 11 }, () => randomUUID()) }
      },
      'INVALID_INPUT'
    );
    await drainCommunicationTexts(worker, t);
    const mailbox = (
      await fixture.query('SELECT recipient,media_hashes FROM comms_sim_sms_mailbox WHERE tenant_id=$1', [t])
    ).rows;
    assert.deepEqual(mailbox, [
      { recipient: from, media_hashes: [createHash('sha256').update(bytes).digest('hex')] }
    ]);
    const outgoing = await messages(false);
    assert.equal(outgoing.length, 1);
    assert.equal(outgoing[0].author, 'Dispatcher');
    assert.equal(outgoing[0].body, command.body);
    assert.equal(
      (
        await fetch(host + `/v1/messages/${thread}/media/${original[0].images[0]}?history=1`, {
          headers: { authorization: 'Bearer ' + token }
        })
      ).status,
      404
    );
    await gql('mutation($id:ID!){updateThreadIdentity(id:$id,unread:false,archived:true)}', { id: thread });
    assert.equal((await gql('{searchMessageThreads(unread:true){id}}')).searchMessageThreads.length, 0);
    assert.equal((await gql('{searchMessageThreads(archived:true){id}}')).searchMessageThreads[0].id, thread);
    const queued = (
      await gql(send, {
        i: { threadId: thread, commandId: randomUUID(), body: 'A message queued before a permission change.' }
      })
    ).sendStaffText.id;
    await fixture.query(
      "INSERT INTO member_permissions(tenant_id,member_id,capability,action,effect,changed_by) VALUES($1,$2,'comms','send','deny',$2)",
      [t, member]
    );
    await drainCommunicationTexts(worker, t);
    assert.equal(
      (
        await fixture.query('SELECT state FROM comms_sms_queue WHERE tenant_id=$1 AND message_id=$2', [
          t,
          queued
        ])
      ).rows[0].state,
      'suppressed'
    );
    await fixture.query(
      "DELETE FROM member_permissions WHERE tenant_id=$1 AND member_id=$2 AND capability='comms' AND action='send'",
      [t, member]
    );
    const plain = await gql(send, {
      i: { threadId: thread, commandId: randomUUID(), body: 'An additional update.' }
    });
    assert(plain.sendStaffText.id);
    const deviceResp=await fetch(host+'/v1/field/snapshot',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({installKey:randomUUID(),platform:'ios',locale:'en'})});
    const deviceId=(await deviceResp.json()).deviceId;
    assert.ok(deviceId);
    const previewText=()=>gql('mutation($i:VoiceProposal!){previewMobileVoiceCommand(input:$i)}',{i:{deviceId,operation:'sendStaffText',arguments:{threadId:thread,body:'I will arrive at noon.'}}});
    const sendPreview=(previewId:string)=>gql('mutation($i:VoiceConfirmation!){executeMobileVoiceCommand(input:$i)}',{i:{deviceId,previewId,confirm:true}});
    const firstPreview=(await previewText()).previewMobileVoiceCommand;
    assert.deepEqual(await sendPreview(firstPreview.previewId),await sendPreview(firstPreview.previewId));
    const blocked=(await previewText()).previewMobileVoiceCommand;
    assert.equal((await incoming(inboundSid(), 'STOP')).status, 200);
    await gql('mutation($i:VoiceConfirmation!){executeMobileVoiceCommand(input:$i)}',{i:{deviceId,previewId:blocked.previewId,confirm:true}},'FORBIDDEN');
    await drainCommunicationTexts(worker, t);
    assert.equal(
      (
        await fixture.query('SELECT state FROM comms_sms_queue WHERE tenant_id=$1 AND message_id=$2', [
          t,
          plain.sendStaffText.id
        ])
      ).rows[0].state,
      'suppressed'
    );
    await gql(send, { i: { ...command, commandId: randomUUID(), mediaIds: [] } }, 'FORBIDDEN');
  } finally {
    if (previous === undefined) delete process.env.FSM_API_ORIGIN;
    else process.env.FSM_API_ORIGIN = previous;
    if (app) await app.close();
    await Promise.all([fixture.end(), appPool.end(), identityPool.end(), worker.end()]);
  }
});
