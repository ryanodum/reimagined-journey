import assert from 'node:assert/strict';
import { randomUUID as uuid, randomBytes, createHash } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';

import { offerVoice, streamSandbox } from '../../packages/connectors/src/voice-sandbox.ts';
import { phoneOrigin, signPhone } from '../../packages/connectors/src/telephony.ts';
import { totpCode } from '../../packages/domains/src/account-security.ts';
import { drainAutomation } from '../../services/worker/src/automations.ts';

test('Fix Pack 4 enterprise workflows', async (suite) => {
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  const appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
  const identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const api = await buildServer({ appPool, identityPool });
  const origin = await api.listen({ host: '127.0.0.1', port: 0 });
  const oldOrigin = process.env.FSM_API_ORIGIN;
  process.env.FSM_API_ORIGIN = origin;
  suite.after(async () => {
    if (oldOrigin) process.env.FSM_API_ORIGIN = oldOrigin;
    else delete process.env.FSM_API_ORIGIN;
    await api.close();
    await Promise.all([fixture.end(), appPool.end(), identityPool.end()]);
  });
  const tenant = uuid(),
    client = uuid(),
    site = uuid(),
    job = uuid(),
    secondJob = uuid();
  const query = (sql: string, args: unknown[] = []) => fixture.query(sql, [tenant, ...args]);
  await query(
    "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Commercial Services','US','USD','UTC')",
  );
  await query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now(),null,'[)'),49900)",
  );
  const password = 'Test ' + uuid(),
    hash = await hashPassword(password);
  async function member(role: string) {
    const id = uuid(),
      email = id + '@example.test';
    await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [id, email, hash]);
    await query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$2,$3,$3,'active')",
      [id, role],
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
    second = await member('crew_lead');
  await query(
    "INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,'Contract customer','person')",
    [client],
  );
  await query(
    "INSERT INTO properties(tenant_id,id,client_id,address_line,city,region,country_code) VALUES($1,$2,$3,'10 Main','Denver','CO','US')",
    [site, client],
  );
  for (const [n, j] of [job, secondJob].entries()) {
    await query(
      "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency) VALUES($1,$2,$3,$4,$5,'one_off','Construction','active','USD')",
      [j, client, site, n + 1],
    );
  }
  async function graph(q: string, variables: object = {}, token = owner.token, error?: string) {
    const r = await api.inject({
      method: 'POST',
      url: GRAPHQL_PATH,
      headers: { authorization: 'Bearer ' + token },
      payload: { query: q, variables },
    });
    assert.equal(r.statusCode, 200, r.body);
    const body = r.json();
    if (error) assert.equal(body.errors?.[0]?.extensions?.code, error, r.body);
    else assert(!body.errors, r.body);
    return body.data;
  }
  async function mutation(
    op: string,
    type: string,
    input: object,
    fields = 'id',
    token = owner.token,
    error?: string,
  ) {
    return (await graph(`mutation($i:${type}!){${op}(input:$i){${fields}}}`, { i: input }, token, error))?.[
      op
    ];
  }
  const cmd = (op: string, type: string, input: object, fields = 'id', token = owner.token, error?: string) =>
    mutation(op, type, { commandId: uuid(), ...input }, fields, token, error);

  const contact = uuid(),
    address = contact + '@example.test',
    phone = '+16175550828',
    headers = { authorization: 'Bearer ' + owner.token };
  await query(
    "INSERT INTO contacts(tenant_id,id,client_id,display_name,hub_access) VALUES($1,$2,$3,'Customer signer',true)",
    [contact, client],
  );
  await query(
    "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true),($1,$2,'phone',$4,true)",
    [contact, address, phone],
  );
  async function hubToken() {
    const mail = (
      await query(
        'SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2 ORDER BY delivered_at DESC LIMIT 1',
        [address],
      )
    ).rows[0];
    const proof = /#verify=([^\s]+)/.exec(mail?.body_text)?.[1];
    assert.ok(proof, 'customer received an emailed grant');
    const r = await api.inject({ method: 'POST', url: '/hub/access/exchange', payload: { token: proof } });
    assert.equal(r.statusCode, 200, r.body);
    return r.json().sessionToken;
  }
  async function sign(key: string, kind: string) {
    const token = await hubToken();
    const hubHeaders = { authorization: 'Bearer ' + token };
    const overview = await api.inject({ url: '/hub/overview', headers: hubHeaders });
    assert.ok(
      overview.json().waivers?.some((v: { id: string }) => v.id === key),
      overview.body,
    );
    const r = await api.inject({
      method: 'POST',
      url: '/hub/waivers/sign',
      headers: hubHeaders,
      payload: { id: key, kind, name: 'Jo Owner', consent: true },
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().status, 'signed');
  }
  await suite.test('template snapshot, emailed Hub grant, consent and signed immutability', async () => {
    const tpl = await cmd('saveWaiverTemplate', 'WaiverTemplateInput', {
      name: 'Site access',
      body: 'I authorize access to the service site.',
      requireSignature: true,
      active: true,
    });
    const w = await cmd('sendServiceWaiver', 'SendWaiverInput', {
      templateId: tpl.id,
      jobId: job,
      contactId: contact,
    });
    await sign(w.id, 'service');
    await assert.rejects(
      () =>
        query("UPDATE signed_service_waivers SET body_snapshot='changed' WHERE tenant_id=$1 AND id=$2", [
          w.id,
        ]),
      /immutable/,
    );
  });
  await suite.test(
    'SOV priced draw rolls forward once and preserves a downloadable application and signed lien waiver',
    async () => {
      const p = await cmd('createCommercialProject', 'CommercialProjectInput', {
        projectNumber: 'A1',
        name: 'Shop',
        contractValueMinor: '100000',
        currency: 'USD',
        clientId: client,
        retainageBps: 1000,
      });
      const line = await cmd('saveSovLine', 'SovLineInput', {
        projectId: p.id,
        position: 1,
        code: '01',
        description: 'Concrete',
        scheduled: '100000',
        stored: '5000',
        percentBps: 3000,
      });
      assert.ok(line.id);
      const draw = {
        commandId: uuid(),
        projectId: p.id,
        useSov: true,
        issuedOn: '2026-12-01',
        dueOn: '2026-12-31',
      };
      const r = await cmd('issueProjectProgressInvoice', 'ProjectProgressInput', draw, 'id totalMinor');
      assert.equal(r.totalMinor, '27000');
      assert.equal((await cmd('issueProjectProgressInvoice', 'ProjectProgressInput', draw)).id, r.id);
      assert.equal(
        (
          await query('SELECT previous_billed_minor FROM project_sov_lines WHERE tenant_id=$1 AND id=$2', [
            line.id,
          ])
        ).rows[0].previous_billed_minor,
        '30000',
      );
      const w = await cmd('createProjectLienWaiver', 'ProjectWaiverInput', {
        projectId: p.id,
        invoiceId: r.id,
        waiverKind: 'conditional_progress',
        throughDate: draw.issuedOn,
        amountMinor: '27000',
      });
      await cmd('signProjectLienWaiver','ProjectWaiverSignature',{waiverId:w.id,signedByName:'Contractor officer',signatureData:'Contractor officer'});
      await query("UPDATE commercial_projects SET name='Renamed project' WHERE tenant_id=$1 AND id=$2",[p.id]);
      await cmd('sendLienWaiver', 'SendLienInput', { waiverId: w.id, contactId: contact });
      const customer={authorization:'Bearer '+await hubToken()};
      const record=(await api.inject({url:'/hub/overview',headers:customer})).json().waivers.find((x:{id:string})=>x.id===w.id);
      assert.equal(record.signer_name,'Contractor officer');
      assert.match(record.body,/For Shop,/);
      assert.ok(record.invoice_number);
      assert.equal((await api.inject({url:'/hub/waivers/'+w.id+'/pdf',headers:customer})).statusCode,200);
      assert.notEqual((await api.inject({method:'POST',url:'/hub/waivers/sign',headers:customer,
        payload:{id:w.id,kind:'lien',name:'Customer',consent:true}})).statusCode,200);
      for (const [kind, id] of [
        ['aia', r.id],
        ['lien', w.id],
      ]) {
        const pdf = await api.inject({ url: '/v1/projects/' + kind + '/' + id + '/pdf', headers });
        assert.equal(pdf.statusCode, 200, pdf.body.slice(0, 100));
        assert.equal(pdf.rawPayload.subarray(0, 5).toString(), '%PDF-');
      }
    },
  );
  await suite.test(
    'tenant-scoped live call and SMS events, attribution, controls, IVR and playback',
    async () => {
      const results = await graph('query($i:NumberSearchInput!){searchAvailableNumbers(input:$i)}', {
        i: { country: 'US', area: '617' },
      });
      const number = results.searchAvailableNumbers[0];
      const settings = await mutation('configureVoipSettings', 'VoipConfigInput', {
        mode: 'simulator',
        record: true,
      });
      assert.ok(settings.id);
      const line = await cmd('provisionPhoneNumber', 'ProvisionNumberInput', { number, country: 'US' });
      const group = await mutation('saveRingGroup', 'RingGroupInput', {
        name: 'Dispatch',
        phoneNumberId: line.id,
        memberIds: [owner.id],
      });
      await mutation('saveCallTrackingSource', 'TrackingSourceInput', {
        phoneNumberId: line.id,
        name: 'Spring calls',
        leadSource: 'Print',
        utmCampaign: 'Spring',
      });
      await graph('mutation($i:AgentMenuInput!){configureGreetingMenu(input:$i)}', {
        i: {
          priority: 2,
          audience: 'all',
          days: [1, 2, 3, 4, 5, 6, 7],
          start: '00:00',
          end: '00:00',
          greeting: 'Press 2 for Dispatch',
          options: [{ digit: '2', action: 'ring_group', ringGroupId: group.id }],
        },
      });
      assert.equal(
        (await query("SELECT ring_group_id FROM receptionist_ivr_options WHERE tenant_id=$1 AND digit='2'"))
          .rows[0].ring_group_id,
        group.id,
      );
      const controller = new AbortController(),
        events: { type: string; data: any }[] = [];
      let heartbeat = false;
      const stream = await fetch(origin + '/v1/events/stream', { headers, signal: controller.signal });
      assert.equal(stream.status, 200);
      const consume = (async () => {
        const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = '';
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += value;
            let i;
            while ((i = buffer.indexOf('\n\n')) >= 0) {
              const event = buffer.slice(0, i);
              if (event === ': heartbeat') heartbeat = true;
              buffer = buffer.slice(i + 2);
              const match = /^event: (\w+)\ndata: ([^\n]+)$/m.exec(event);
              if (match) events.push({ type: match[1], data: JSON.parse(match[2]) });
            }
          }
        } catch (e) {
          if (!controller.signal.aborted) throw e;
        }
      })();
      const waitFor = async (check: () => boolean) => {
        for (let i = 0; i < 120 && !check(); i++) await new Promise((r) => setTimeout(r, 25));
        assert.ok(check(), JSON.stringify(events));
      };
      try {
        await waitFor(() => events.some((e) => e.type === 'sms'));
        const other = uuid();
        await fixture.query(
          "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Other','US','USD')",
          [other],
        );
        const otherNumber = (
          await fixture.query(
            "INSERT INTO phone_numbers(tenant_id,e164,provider,provider_number_id,country,registration_state,inbound_target,provisioned_for) VALUES($1,'+16175559901','simulator',$2,'US','verified','ring_group','both') RETURNING id",
            [other, uuid()],
          )
        ).rows[0].id;
        await fixture.query(
          "INSERT INTO voip_calls(tenant_id,phone_number_id,provider_call_sid,from_e164,to_e164,state,direction) VALUES($1,$2,'private-other','+16175550000','+16175559901','ringing','inbound')",
          [other, otherNumber],
        );
        const key = (await query('SELECT secret FROM comms_simulator_keys WHERE tenant_id=$1')).rows[0]
          .secret;
        const callback = async (path: string, fields: Record<string, string>) => {
          const body = new URLSearchParams(fields);
          return api.inject({
            method: 'POST',
            url: path,
            headers: {
              'content-type': 'application/x-www-form-urlencoded',
              'x-fsm-telephony-signature': signPhone(key, phoneOrigin() + path, body, 'simulator'),
            },
            payload: body.toString(),
          });
        };
        const inbound = await callback('/webhooks/telephony/' + tenant + '/call', {
          CallSid: 'CA-office',
          To: number,
          From: phone,
        });
        assert.match(inbound.body, /record="record-from-answer"/);
        await waitFor(() => events.some((e) => e.type === 'call' && e.data?.client?.id === client));
        const call = events.find((e) => e.data?.client?.id === client)!.data.call;
        assert.equal(call.ring_group_id, group.id);
        await mutation('answerVoipCall', 'CallActionInput', { callId: call.id });
        for (const [action, state, extra] of [
          ['hold', 'on_hold', {}],
          ['resume', 'active', {}],
          ['mute', 'muted', {}],
          ['dtmf', 'muted', { digits: '12#' }],
          ['transfer', 'transferred', { memberId: second.id }],
        ] as const)
          assert.equal(
            (
              await mutation(
                'controlVoipCall',
                'VoipControlInput',
                { callId: call.id, action, ...extra },
                'id state',
              )
            ).state,
            state,
          );
        await callback('/webhooks/voip/' + tenant + '/status', {
          CallSid: 'CA-office',
          RecordingUrl: 'sim:/recording',
          CallStatus: 'completed',
        });
        const audio = await api.inject({ url: '/v1/voip/calls/' + call.id + '/recording', headers });
        assert.equal(audio.rawPayload.subarray(0, 4).toString(), 'RIFF');
        const inboundSms = await callback('/webhooks/telephony/' + tenant + '/sms', {
          MessageSid: 'SM' + uuid().replaceAll('-', ''),
          From: phone,
          To: number,
          Body: 'Front gate is open.',
        });
        assert.equal(inboundSms.statusCode, 200, inboundSms.body);
        await waitFor(() => events.some((e) => e.type === 'sms' && e.data.unread === 1));
        assert.ok(!JSON.stringify(events).includes('private-other'));
        const noSession = await api.inject({ url: '/v1/voip/calls/' + call.id + '/recording' });
        assert.equal(noSession.statusCode, 401);
        for (const [from, linkExisting] of [
          ['+16175550830', true],
          ['+16175550831', false],
        ] as const) {
          const sid = 'CA' + uuid().replaceAll('-', '');
          const unknown = await callback('/webhooks/telephony/' + tenant + '/call', {
            CallSid: sid,
            To: number,
            From: from,
          });
          assert.equal(unknown.statusCode, 200, unknown.body);
          const pending = () =>
            events.find((e) => e.type === 'call' && e.data?.call?.provider_call_sid === sid);
          await waitFor(() => !!pending());
          assert.equal(pending()!.data.client, null);
          const id = pending()!.data.call.id;
          await cmd('linkVoipCaller', 'LinkVoipCallerInput', {
            callId: id,
            ...(linkExisting ? { clientId: client } : { name: 'New caller' }),
          });
          await waitFor(() =>
            events.some(
              (e) =>
                e.data?.call?.provider_call_sid === sid &&
                e.data?.client?.display_name === (linkExisting ? 'Contract customer' : 'New caller'),
            ),
          );
          await mutation('declineVoipCall', 'CallActionInput', { callId: id });
        }
        const ivrNumber = '+16175550173';
        await graph('mutation($i:AgentConfigInput!){configureReceptionistLine(input:$i){number}}', {
          i: {
            number: ivrNumber,
            timezone: 'UTC',
            pauseAtCap: false,
            fallback: 'Please leave a message',
            voice: 'marin',
            voiceEnabled: true,
            smsEnabled: false,
            recoveryEnabled: false,
          },
        });
        const offer = await offerVoice(tenant, key, ivrNumber, phone);
        assert.match(offer.xml, /Press 2 for Dispatch/);
        const media = await streamSandbox(tenant, key, offer);
        try {
          media.digit('2');
          await waitFor(() =>
            events.some(
              (e) =>
                e.type === 'call' &&
                e.data?.call?.provider_call_sid === offer.sid &&
                e.data.call.ring_group_id === group.id,
            ),
          );
        } finally {
          await media.close();
        }
        const lead = (
          await query(
            'SELECT s.name,a.utm_campaign FROM clients c JOIN lead_sources s ON(s.tenant_id,s.id)=(c.tenant_id,c.lead_source_id) JOIN client_attributions a ON(a.tenant_id,a.client_id)=(c.tenant_id,c.id) WHERE c.tenant_id=$1 AND c.id=$2',
            [client],
          )
        ).rows[0];
        assert.deepEqual(lead, { name: 'Print', utm_campaign: 'Spring' });
        const result = await graph('query($i:ReportSelection!){runBuiltInReport(input:$i)}', {
          i: { dataset: 'lead-sources', columns: ['label', 'trackedCalls'] },
        });
        assert.match(JSON.stringify(result), /Print/);
        assert.match(JSON.stringify(result), /"trackedCalls":(?:3|"3")/);
        const history = await graph('query($id:ID!){clientTimeline(clientId:$id){id kind}}', { id: client });
        assert.ok(history.clientTimeline.some((h: { id: string }) => h.id === call.id));
        const deadline = Date.now() + 30000;
        while (!heartbeat && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
        assert.ok(heartbeat, 'stream survived the HTTP socket idle timeout and sent a heartbeat');
      } finally {
        controller.abort();
        await consume;
      }
      assert.equal((await api.inject({ url: '/v1/events/stream' })).statusCode, 401);
    },
  );
  await suite.test('TOTP enrollment, RFC vector, login and replay rejection', async () => {
    const raw = Buffer.from('12345678901234567890');
    assert.equal(totpCode(raw, 1), '287082');
    const start = await api.inject({
      method: 'POST',
      url: '/v1/security/totp/enroll',
      headers,
      payload: { password },
    });
    assert.equal(start.statusCode, 200, start.body);
    const bits = Array.from(String(start.json().secret), (c) =>
      'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0'),
    ).join('');
    const key = Buffer.from(bits.match(/.{8}/g)!.map((x) => parseInt(x, 2)));
    const step = Math.floor(Date.now() / 30000);
    const verify = await api.inject({
      method: 'POST',
      url: '/v1/security/totp/verify',
      headers,
      payload: { code: totpCode(key, step - 1) },
    });
    assert.equal(verify.statusCode, 200, verify.body);
    const login = async () => {
      const r = await api.inject({
        method: 'POST',
        url: '/v1/session/login',
        payload: { tenantId: tenant, email: owner.id + '@example.test', password },
      });
      assert.equal(r.statusCode, 202, r.body);
      return r.json().handle;
    };
    const confirm = async (handle: string) =>
      api.inject({
        method: 'POST',
        url: '/v1/security/confirm-login',
        payload: { handle, code: totpCode(key, step) },
      });
    const first = await confirm(await login());
    assert.equal(first.statusCode, 200, first.body);
    assert.ok(first.json().accessToken);
    assert.equal((await confirm(await login())).statusCode, 403);
  });
  await suite.test(
    'OAuth REST reads and writes share grant scope, row isolation and rate budget',
    async () => {
      const app = uuid(),
        grant = uuid(),
        bearer = 'fw_a.' + tenant + '.' + randomBytes(32).toString('base64url');
      const tools = [
        'upsert_client',
        'search_clients',
        'search_jobs',
        'search_quotes',
        'search_invoices',
        'create_quote',
      ];
      const scopes = [
        ...tools,
        'api:read',
        'manage_clients',
        'manage_jobs',
        'manage_invoices',
        'manage_quotes',
        'create_job',
        'issue_invoice',
        'read_inventory',
        'read_memberships',
      ];
      await query(
        "INSERT INTO oauth_apps(id,developer_id,registered_tenant,slug,display_name,visibility,allowed_scopes,redirect_uris) VALUES($2,$3,$1,$2::uuid::text,'Test partner','private',$4,'{}')",
        [app, owner.id, scopes],
      );
      await query('INSERT INTO oauth_grants(tenant_id,id,app_id,member_id,scopes) VALUES($1,$2,$3,$4,$5)', [
        grant,
        app,
        owner.id,
        scopes,
      ]);
      await query(
        'INSERT INTO assistant_grants(tenant_id,member_id,oauth_grant_id,external_app,selected_tools) VALUES($1,$2,$3,$4,$5)',
        [owner.id, grant, app, tools],
      );
      await query(
        "INSERT INTO oauth_tokens(tenant_id,grant_id,family_id,kind,token_digest,expires_at) VALUES($1,$2,$3,'access',$4,now()+interval '1 hour')",
        [grant, uuid(), createHash('sha256').update(bearer).digest()],
      );
      const request = async (
        path: string,
        data?: object,
        method: 'GET' | 'POST' | 'PATCH' | 'DELETE' = data ? 'POST' : 'GET',
      ) =>
        api.inject({
          url: '/api/v1/' + path,
          method,
          headers: { authorization: 'Bearer ' + bearer },
          ...(data ? { payload: data } : {}),
        });
      for (const [path, data] of [
        ['clients', { requestId: uuid(), displayName: 'REST client', kind: 'person' }],
        [
          'jobs',
          { requestId: uuid(), title: 'REST job', kind: 'one_off', clientId: client, propertyId: site },
        ],
        [
          'invoices',
          {
            commandId: uuid(),
            clientId: client,
            currency: 'USD',
            issuedOn: '2026-12-01',
            dueOn: '2026-12-31',
            lines: [{ description: 'Work', quantity: '1', unitPriceMinor: '700', taxable: false }],
          },
        ],
      ] as const) {
        const wrote = await request(path, data);
        assert.equal(wrote.statusCode, 201, wrote.body);
        const list = await request(path + '?limit=10&id=' + wrote.json().data.id);
        assert.equal(list.statusCode, 200, list.body);
        assert.equal(list.json().data[0].id, wrote.json().data.id);
        assert.equal(list.headers['api-version'], '2026-11-01');
        assert.ok(list.headers['x-ratelimit-remaining']);
        const url = path + '/' + wrote.json().data.id;
        const detail = await request(url);
        assert.equal(detail.statusCode, 200, detail.body);
        const version = Number(detail.json().data.version ?? detail.json().data.revision);
        const patch =
          path === 'clients'
            ? { requestId: uuid(), expectedRevision: version, displayName: 'Edited customer', kind: 'person' }
            : path === 'jobs'
              ? { requestId: uuid(), expectedVersion: version, status: 'closed' }
              : {
                  commandId: uuid(),
                  expectedRevision: version,
                  action: 'write_off',
                  effectiveOn: '2026-12-07',
                  reason: 'Balance adjustment',
                };
        const changed = await request(url, patch, 'PATCH');
        assert.equal(changed.statusCode, 200, path + ' ' + changed.body);
        if (path === 'invoices') {
          const reopened = await request(
            url,
            { ...patch, commandId: uuid(), expectedRevision: version + 1, action: 'reopen' },
            'PATCH',
          );
          assert.equal(reopened.statusCode, 200, reopened.body);
        }
        const remove =
          path === 'clients'
            ? { requestId: uuid(), expectedRevision: version + 1 }
            : path === 'jobs'
              ? { requestId: uuid(), expectedVersion: version + 1 }
              : {
                  commandId: uuid(),
                  expectedRevision: version + 2,
                  effectiveOn: '2026-12-07',
                  reason: 'Corrected billing',
                };
        const removed = await request(url, remove, 'DELETE');
        assert.equal(removed.statusCode, 200, removed.body);
      }
      const foreign = uuid(),
        fid = uuid();
      await fixture.query(
        "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Separate','US','USD')",
        [foreign],
      );
      await fixture.query(
        "INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,'Private','person')",
        [foreign, fid],
      );
      assert.ok(!JSON.stringify((await request('clients?id=' + fid)).json()).includes('Private'));
      await query("UPDATE members SET role_key='field_crew' WHERE tenant_id=$1 AND id=$2", [owner.id]);
      assert.equal(
        (
          await request('invoices', {
            commandId: uuid(),
            clientId: client,
            currency: 'USD',
            issuedOn: '2026-12-01',
            lines: [{ description: 'Work', quantity: '1', unitPriceMinor: '500', taxable: false }],
          })
        ).statusCode,
        403,
      );
      await query("UPDATE members SET role_key='owner' WHERE tenant_id=$1 AND id=$2", [owner.id]);
      await query(
        "UPDATE oauth_grants SET scopes=array_remove(scopes,'create_job') WHERE tenant_id=$1 AND id=$2",
        [grant],
      );
      assert.equal(
        (
          await request('jobs', {
            requestId: uuid(),
            clientId: client,
            propertyId: site,
            title: 'Denied',
            kind: 'one_off',
          })
        ).statusCode,
        403,
      );
    },
  );
  await suite.test(
    'before-renewal reminders use the renewal date and expand customer-facing variables',
    async () => {
      const offer = uuid(),
        membership = uuid();
      await query(
        "INSERT INTO membership_offers(tenant_id,id,code,revision,name,renewal_period,currency,fee_minor) VALUES($1,$2,'annual',1,'Annual plan','1 year','USD',12900)",
        [offer],
      );
      await query(
        "INSERT INTO service_memberships(tenant_id,id,client_id,offer_id,starts_on,renews_on,state) VALUES($1,$2,$3,$4,current_date-1,current_date+3,'active')",
        [membership, client, offer],
      );
      await mutation('publishAutomation', 'AutomationRule', {
        stableKey: uuid(),
        expectedVersion: 0,
        name: 'Renewal reminder',
        enabled: true,
        objectKind: 'membership',
        trigger: 'active',
        days: 3,
        delayDirection: 'before',
        conditions: [{ field: 'value_minor', comparison: 'equals', operand: '12900' }],
        actions: [
          {
            action: 'send_notice',
            subject: '{{business}} renewal {{date}}',
            body: '{{client}} · {{document}} · {{amount}} · {{link}}',
          },
        ],
      });
      const due = (
        await query(
          "SELECT (due_at AT TIME ZONE 'UTC')::date=(now() AT TIME ZONE 'UTC')::date ok FROM automation_executions WHERE tenant_id=$1 AND membership_id=$2 AND state='scheduled'",
          [membership],
        )
      ).rows[0];
      assert.ok(due?.ok);
      const worker = new Pool({
        connectionString: process.env.FSM_TEST_DATABASE_URL,
        options: '-c role=fsm_worker_runtime',
      });
      try {
        assert.ok(await drainAutomation(worker, tenant));
      } finally {
        await worker.end();
      }
      const notice = (
        await query('SELECT body,subject FROM automation_notices WHERE tenant_id=$1 AND client_id=$2', [
          client,
        ])
      ).rows[0];
      assert.match(notice.body, /Contract customer.*Annual plan.*129.00.*https?:/);
      assert.doesNotMatch(notice.subject, /\{\{/);
    },
  );
});
