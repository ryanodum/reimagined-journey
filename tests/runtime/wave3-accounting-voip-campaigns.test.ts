import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as id, randomBytes, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { Pool, type PoolClient } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';
import { drainAccounting, drainAccountingPull } from '../../packages/domains/src/accounting-sync.ts';
import { drainAutomation, drainAutomationNotice } from '../../services/worker/src/automations.ts';
import { drainCampaignSteps } from '../../services/worker/src/campaign-steps.ts';
import { drainMarketing } from '../../services/worker/src/marketing.ts';
import { drainRetention } from '../../services/worker/src/retention.ts';
import { seedFieldDay } from '../../apps/mobile/tests/seed-field-day.ts';
import { providerPath, signPhone, phoneOrigin } from '../../packages/connectors/src/telephony.ts';
import { bookRail } from '../../packages/connectors/src/accounting.ts';

test('production accounting transports normalize invoice payments, refunds and edits', async (context) => {
  const cursor = '2026-12-01T00:00:00.000Z';
  const db = {
    query: async (sql: string) => ({
      rows: sql.includes('currency') ? [{ currency: 'USD' }] : [{ external_id: 'journal-1' }],
    }),
  } as PoolClient;
  const payment = {
    Id: 'pay-1',
    SyncToken: '2',
    TotalAmt: 12.5,
    TxnDate: '2026-12-02',
    Line: [{ Amount: 12.5, LinkedTxn: [{ TxnType: 'Invoice', TxnId: 'inv-1' }] }],
  };
  context.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer token');
    if (url.hostname.endsWith('intuit.com')) {
      const query = url.searchParams.get('query')!;
      assert.ok(query.includes(cursor));
      const entity = query.split(' ')[3];
      const rows: Record<string, unknown[]> = {
        Payment: [payment, { ...payment, Id: 'split', Line: [...payment.Line, ...payment.Line] }],
        RefundReceipt: [{ Id: '1', SyncToken: '0', TotalAmt: 3 }],
        JournalEntry: [
          { Id: 'journal-1', SyncToken: '3' },
          { Id: 'other', SyncToken: '2' },
        ],
      };
      if (query.includes('COUNT(*)')) return Response.json({QueryResponse:{totalCount:rows[entity]?.length ?? 0}});
      return Response.json({ QueryResponse: { [entity]: (rows[entity] ?? []).map(row => ({ ...(row as object), MetaData: { LastUpdatedTime: cursor } })) } });
    }
    assert.equal(new Headers(init.headers).get('Xero-tenant-id'), 'realm');
    assert.ok(new Headers(init.headers).get('If-Modified-Since'));
    const entity = url.pathname.split('/').at(-1)!;
    const common = { UpdatedDateUTC: cursor };
    const rows: Record<string, unknown[]> = {
      Invoices: [
        {
          ...common,
          InvoiceID: 'inv-1',
          Type: 'ACCREC',
          Status: 'PAID',
          LineItems: [{ Description: 'Service', LineAmount: 12.5 }],
          Total: 12.5,
        },
      ],
      Payments: [
        {
          ...common,
          PaymentID: 'pay-1',
          PaymentType: 'ACCRECPAYMENT',
          Amount: 12.5,
          Invoice: { InvoiceID: 'inv-1' },
        },
        { ...common, PaymentID: 'expense', PaymentType: 'ACCPAYPAYMENT', Amount: 20 },
      ],
      CreditNotes: [{ ...common, CreditNoteID: 'credit', Type: 'ACCRECCREDIT', Total: 3 }],
    };
    return Response.json({ [entity]: rows[entity] ?? [] });
  });
  for (const provider of ['qbo', 'xero'] as const) {
    const result = await bookRail(false).pullChanges(
      db,
      {
        id: 'connection',
        tenant: 'tenant',
        provider,
        account: provider === 'qbo' ? '123' : 'realm',
        access: 'token',
      },
      cursor,
      new Date(Date.parse(cursor) + 120_000),
    );
    const payment = result.changes.find((r) => r.id === 'pay-1');
    assert.equal(payment?.invoiceRef, 'inv-1');
    assert.equal(payment?.amountMinor, '1250');
    assert.deepEqual(
      result.changes.filter((r) => r.kind === 'refund').map((r) => r.id),
      provider === 'qbo' ? ['receipt/1', 'journal-1'] : ['credit'],
    );
    if (provider === 'qbo') assert.equal(result.changes.find((r) => r.id === 'split')?.invoiceRef, undefined);
    else {
      assert.equal(result.changes.find((r) => r.id === 'inv-1')?.invoiceEvidence?.status, 'AUTHORISED');
      assert.ok(!result.changes.some((r) => r.id === 'expense'));
    }
  }
});

test('Wave 3 provider reconciliation, communications, campaigns and workspace export', async (suite) => {
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL }),
    worker = new Pool({
      connectionString: process.env.FSM_TEST_DATABASE_URL,
      options: '-c role=fsm_worker_runtime',
    });
  const api = await buildServer({ appPool, identityPool }),
    origin = await api.listen({ port: 0, host: '127.0.0.1' });
  suite.after(async () => {
    await api.close();
    await Promise.all([admin.end(), appPool.end(), identityPool.end(), worker.end()]);
  });
  const t = id(),
    m = id(),
    token = 'fs1.' + t + '.' + randomBytes(32).toString('base64url'),
    headers = { authorization: 'Bearer ' + token };
  const sql = (query: string, ...args: unknown[]) => admin.query(query, [t, ...args]);
  async function gql(query: string, variables: Record<string, unknown> = {}) {
    const res = await api.inject({
      method: 'POST',
      url: GRAPHQL_PATH,
      headers,
      payload: { query, variables },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.ok(!res.json().errors, res.body);
    return Object.values(res.json().data)[0] as any;
  }
  const mutate = (name: string, type: string, i: object, fields = '') =>
    gql('mutation($i:' + type + '!){' + name + '(input:$i)' + (fields ? ' {' + fields + '}' : '') + '}', {
      i,
    });
  await sql(
    "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Wave Three','US','USD','UTC')",
  );
  await sql(
    "INSERT INTO subscriptions(tenant_id,plan,state,commitment,included_seats,valid_during,regular_monthly_equivalent) VALUES($1,'Plus','paid','month_to_month',10,tstzrange(now()-interval '1 day',NULL,'[)'),49900)",
  );
  await sql(
    "INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount) VALUES($1,'marketing_suite',tstzrange(now()-interval '1 day',NULL,'[)'),9900)",
  );
  await admin.query('INSERT INTO identities(id,email) VALUES($1,$2)', [m, m + '@example.test']);
  await sql(
    "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$2,'Office','owner','active')",
    m,
  );
  await sql(
    "INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,access_digest,device_ref,generation,authenticated_at,expires_at) VALUES($1,$2,$3,gen_random_bytes(32),$4,'office',1,now(),now()+interval '1 day')",
    id(),
    m,
    createHash('sha256').update(token).digest(),
  );
  const seed = await seedFieldDay(admin, t),
    client = seed.client,
    prop = seed.property,
    contact = id(),
    phone = '+16175550142',
    office = '+16175550143',
    line = id(),
    quote = id(),
    stopClient = id(),
    stopPhone = '+16175550144';
  await sql("UPDATE properties SET postal_code='05401' WHERE tenant_id=$1 AND id=$2", prop);
  await sql(
    "INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,'Opted out','person')",
    stopClient,
  );
  for (const [key, ct, number] of [
    [client, contact, phone],
    [stopClient, id(), stopPhone],
  ]) {
    await sql(
      `INSERT INTO contacts(tenant_id,id,client_id,display_name,communication_preferences) VALUES($1,$2,$3,'Billing','{"smsAllowed":true,"marketingAllowed":true}')`,
      ct,
      key,
    );
    await sql(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'phone',$3,true),($1,$2,'email',$4,true)",
      ct,
      number,
      ct + '@example.test',
    );
  }
  await sql(
    "INSERT INTO channel_suppressions(tenant_id,channel,address,scope,reason,suppressed_at) VALUES($1,'sms',$2,'all','STOP',now())",
    stopPhone,
  );
  await sql(
    "INSERT INTO quotes(tenant_id,id,client_id,property_id,quote_number,currency,status) VALUES($1,$2,$3,$4,'W3','USD','draft')",
    quote,
    client,
    prop,
  );
  await sql(
    "INSERT INTO quote_lines(tenant_id,quote_id,position,name,quantity,unit_price_minor,unit_cost_minor) VALUES($1,$2,1,'Plan',1,1500,100)",
    quote,
  );
  await sql(
    "INSERT INTO phone_numbers(tenant_id,id,e164,provider,provider_number_id,country,registration_state,inbound_target,provisioned_for) VALUES($1,$2,$3,'simulator',$2::uuid::text,'US','verified','disabled','human')",
    line,
    office,
  );
  const account = async (provider: string) => {
    const b = await gql(
      'mutation{' + (provider === 'qbo' ? 'connectQuickBooks' : 'connectXero') + '(mode:"simulator")}',
    );
    const consent = await gql('mutation($s:String!){authorizeAccountingSimulator(state:$s)}', { s: b.state });
    return (await mutate('completeAccountingConnection', 'AccountingFinishInput', consent)).id;
  };
  const pump = async () => {
    for (let n = 0; n < 100; n++) if (!(await drainAccounting(worker, t))) return;
    assert.fail('Queue did not drain.');
  };
  let balance = 0;
  for (const provider of ['qbo', 'xero'])
    await suite.test(provider + ' lock, inbound reconciliation and resolution', async () => {
      const connectionId = await account(provider),
        day = new Date().toISOString().slice(0, 10);
      const invoice = await mutate('issueFinancialInvoice', 'FinancialIssue', {
        commandId: id(),
        clientId: client,
        propertyId: prop,
        issuedOn: day,
        dueOn: day,
        currency: 'USD',
        lines: [{ description: 'Maintenance', quantity: '1', unitPriceMinor: '2400', taxable: false }],
      });
      await pump();
      const mapping = async (kind: string, local: string) =>
        (
          await sql(
            'SELECT external_id FROM accounting_mappings WHERE tenant_id=$1 AND connection_id=$2 AND entity_type=$3 AND local_id=$4',
            connectionId,
            kind,
            local,
          )
        ).rows[0].external_id;
      const customer = await mapping('customer', client),
        invoiceRef = await mapping('invoice', invoice.id);
      const remote = (input: object) =>
        mutate('changeSimulatorAccountingRecord', 'SimBookInput', { connectionId, ...input });
      const pull = () => gql('mutation($c:ID!){pullAccountingChanges(connectionId:$c)}', { c: connectionId });
      await remote({
        kind: 'payment',
        externalId: 'payment-A',
        name: 'External payment',
        amountMinor: '400',
        currency: 'USD',
        day,
        invoiceRef,
      });
      await remote({ kind: 'customer', externalId: customer, name: 'Remote ' + provider });
      assert.equal((await pull()).skipped, true);
      await mutate('configureAccounting', 'ConfigureBooksInput', { connectionId, syncDirection: 'two_way' });
      await sql(
        'UPDATE clients SET display_name=$3,revision=revision+1 WHERE tenant_id=$1 AND id=$2',
        client,
        'Local ' + provider,
      );
      const pulled = await pull();
      assert.deepEqual([pulled.applied, pulled.conflicts], [1, 1]);
      const allocation = (
        await sql(
          'SELECT p.posted_entry_id,a.amount_minor FROM payment_allocations a JOIN payments p ON(p.tenant_id,p.id)=(a.tenant_id,a.payment_id) WHERE a.tenant_id=$1 AND a.invoice_id=$2',
          invoice.id,
        )
      ).rows;
      assert.equal(allocation.length, 1);
      assert.equal(allocation[0].amount_minor, '400');
      assert.ok(allocation[0].posted_entry_id);
      assert.equal((await pull()).applied, 0);
      const resolve = async (resolution: string) => {
        const f = (await gql('{accountingWorkspace}')).conflicts.find(
          (v: any) => v.connectionId === connectionId,
        );
        assert.ok(f);
        assert.equal(
          await gql('mutation($id:ID!,$r:String!){resolveAccountingConflict(conflictId:$id,resolution:$r)}', {
            id: f.id,
            r: resolution,
          }),
          true,
        );
      };
      await resolve('keep_local');
      await pump();
      await sql(
        'UPDATE clients SET display_name=$3,revision=revision+1 WHERE tenant_id=$1 AND id=$2',
        client,
        'Another ' + provider,
      );
      await remote({
        kind: 'customer',
        externalId: customer,
        name: 'Accepted ' + provider,
        email: provider + '@example.test',
      });
      assert.equal((await pull()).conflicts, 1);
      await resolve('accept_remote');
      assert.equal(
        (await sql('SELECT display_name FROM clients WHERE tenant_id=$1 AND id=$2', client)).rows[0]
          .display_name,
        'Accepted ' + provider,
      );
      await remote({ kind: 'customer', externalId: customer, name: 'Clean ' + provider });
      assert.equal((await pull()).applied, 1);
      assert.equal((await gql('{accountingWorkspace}')).conflicts.length, 0);
      await remote({
        kind: 'invoice',
        externalId: invoiceRef,
        name: 'Amended service',
        amountMinor: '2400',
        currency: 'USD',
        day,
      });
      assert.equal((await pull()).conflicts, 1);
      const amended = (await gql('{accountingWorkspace}')).conflicts[0];
      assert.equal(amended.localSnapshot.lines[0].description, 'Maintenance');
      await resolve('dismissed');
      await remote({
        kind: 'payment',
        externalId: 'worker-payment',
        name: 'Worker receipt',
        amountMinor: '100',
        currency: 'USD',
        day,
        invoiceRef,
      });
      await remote({
        kind: 'customer',
        externalId: customer,
        name: 'Worker ' + provider,
        email: provider + '-worker@example.test',
      });
      await sql(
        "UPDATE accounting_connections SET last_pull_at=now()-interval '15 minutes' WHERE tenant_id=$1 AND id=$2",
        connectionId,
      );
      assert.ok(await drainAccountingPull(worker, t));
      assert.equal(
        (await sql('SELECT display_name FROM clients WHERE tenant_id=$1 AND id=$2', client)).rows[0]
          .display_name,
        'Worker ' + provider,
      );
      assert.equal(
        (
          await sql(
            'SELECT sum(amount_minor)::text paid FROM payment_allocations WHERE tenant_id=$1 AND invoice_id=$2',
            invoice.id,
          )
        ).rows[0].paid,
        '500',
      );
      balance += 1900;
    });

  let voicemailCall: string;
  await suite.test('caller matching, attribution, calls and voicemail', async () => {
    const group = await mutate(
      'saveRingGroup',
      'RingGroupInput',
      { phoneNumberId: line, name: 'Service', strategy: 'sequential', memberIds: [m] },
      'id',
    );
    const tracking = await mutate(
      'saveCallTrackingSource',
      'TrackingSourceInput',
      { phoneNumberId: line, name: 'Print', utmSource: 'flyer' },
      'id',
    );
    const inbound = (sid: string) =>
      mutate('receiveInboundVoipCall', 'IncomingCallInput', {
        providerCallSid: sid,
        fromE164: phone,
        toE164: office,
      });
    const key = (
      await sql(
        'INSERT INTO comms_simulator_keys(tenant_id) VALUES($1) ON CONFLICT(tenant_id) DO UPDATE SET tenant_id=excluded.tenant_id RETURNING secret',
      )
    ).rows[0].secret;
    const callback = async (path: string, fields: Record<string, string>) => {
      const form = new URLSearchParams(fields);
      return api.inject({
        method: 'POST',
        url: path,
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-fsm-telephony-signature': signPhone(key, phoneOrigin() + path, form, 'simulator'),
        },
        payload: form.toString(),
      });
    };
    const routed = await callback(providerPath(t, 'call'), { CallSid: 'CA-missed', From: phone, To: office });
    assert.equal(routed.statusCode, 200, routed.body);
    assert.match(routed.body, /<Dial /);
    assert.match(routed.body, /<Client /);
    const missed = await inbound('CA-missed');
    const noAnswer = await callback('/webhooks/voip/' + t + '/next/' + missed.call.id + '/1', {
      CallSid: 'CA-missed',
      DialCallStatus: 'no-answer',
    });
    assert.equal(noAnswer.statusCode, 200, noAnswer.body);
    assert.match(noAnswer.body, /<Record /);
    assert.equal(
      (await callback(providerPath(t, 'terminal'), { CallSid: 'CA-missed', CallStatus: 'completed' }))
        .statusCode,
      204,
    );
    assert.equal((await inbound('CA-missed')).call.state, 'missed');
    const screen = await inbound('CA-first');
    assert.equal(screen.client.id, client);
    assert.equal(screen.contact.id, contact);
    assert.equal(screen.call.ring_group_id, group.id);
    assert.ok(screen.jobs.some((j: any) => j.id === seed.job));
    assert.ok(screen.visits.length);
    assert.ok(screen.quotes.some((v: any) => v.id === quote));
    assert.equal(screen.unpaid[0].amount_minor, String(balance));
    assert.equal(screen.tracking.id, tracking.id);
    const lookup = await gql('query($i:ScreenPopInput!){callerIdScreenPop(input:$i)}', {
      i: { phoneE164: phone },
    });
    assert.equal(lookup.client.id, client);
    assert.equal(lookup.tracking.id, tracking.id);
    assert.equal((await inbound('CA-first')).call.id, screen.call.id);
    assert.equal(
      (await mutate('answerVoipCall', 'CallActionInput', { callId: screen.call.id }, 'state')).state,
      'in_progress',
    );
    assert.equal(
      (
        await mutate(
          'completeVoipCall',
          'CallActionInput',
          { callId: screen.call.id, durationSeconds: 42 },
          'state',
        )
      ).state,
      'completed',
    );
    voicemailCall = (await inbound('CA-second')).call.id;
    const vm = await mutate('recordVoipVoicemail', 'VoicemailInput', {
      callId: voicemailCall,
      audioRef: 'sim:wave3',
      durationSeconds: 7,
    });
    assert.equal(vm.transcription_status, 'completed');
    assert.ok(vm.transcript);
    const audio = await api.inject({
      method: 'GET',
      url: '/v1/voip/voicemails/' + vm.id + '/audio',
      headers,
    });
    assert.equal(audio.statusCode, 200, audio.statusCode === 200 ? undefined : audio.body);
    assert.match(String(audio.headers['content-type']), /^audio\/wav/);
    assert.equal(audio.rawPayload.toString('ascii', 0, 4), 'RIFF');
    assert.ok(
      (
        await mutate(
          'placeOutboundVoipCall',
          'OutgoingCallInput',
          { commandId: id(), phoneNumberId: line, toE164: phone },
          'id',
        )
      ).id,
    );
  });
  const offer = id(),
    membership = id();
  await suite.test('membership automation applies numeric conditions and ordered actions', async () => {
    const tag = (await sql("INSERT INTO client_tags(tenant_id,label) VALUES($1,'prospect') RETURNING id"))
      .rows[0].id;
    await sql('INSERT INTO client_tag_assignments(tenant_id,client_id,tag_id) VALUES($1,$2,$3)', client, tag);
    await mutate(
      'publishAutomation',
      'AutomationRule',
      {
        stableKey: id(),
        expectedVersion: 0,
        name: 'Welcome member',
        enabled: true,
        objectKind: 'membership',
        trigger: 'active',
        days: 0,
        conditions: [{ field: 'value_minor', comparison: 'gte', operand: '1500' }],
        actions: [
          { action: 'send_sms', payload: { body: 'Welcome {{client}}' } },
          { action: 'remove_tag', tag: 'prospect' },
          { action: 'create_task', payload: { title: 'Call member', dueOffsetDays: 3 } },
          { action: 'update_stage', payload: { systemKey: 'sent' } },
        ],
      },
      'id',
    );
    await sql(
      "INSERT INTO membership_offers(tenant_id,id,code,revision,name,renewal_period,currency,fee_minor) VALUES($1,$2,'care',1,'Care plan','1 month','USD',1500)",
      offer,
    );
    for (const [key, person] of [
      [membership, client],
      [id(), stopClient],
    ])
      await sql(
        "INSERT INTO service_memberships(tenant_id,id,client_id,offer_id,starts_on,renews_on,state) VALUES($1,$2,$3,$4,current_date,current_date+30,'active')",
        key,
        person,
        offer,
      );
    await mutate(
      'publishAutomation',
      'AutomationRule',
      {
        stableKey: id(),
        expectedVersion: 0,
        name: 'Closed work',
        enabled: true,
        objectKind: 'job',
        trigger: 'closed',
        days: 0,
        conditions: [{ field: 'value_minor', comparison: 'gte', operand: '0' }],
        actions: [{ action: 'add_tag', tag: 'closed work' }],
      },
      'id',
    );
    await sql("UPDATE jobs SET status='closed' WHERE tenant_id=$1 AND id=$2", seed.job);
    while (await drainAutomation(worker, t)) {}
    assert.ok((await sql("SELECT FROM client_tags WHERE tenant_id=$1 AND label='closed work'")).rowCount);
    while (await drainAutomationNotice(worker, t)) {}
    assert.equal(
      (await sql('SELECT recipient FROM automation_sim_mailbox WHERE tenant_id=$1')).rows[0].recipient,
      phone,
    );
    assert.equal(
      (await sql('SELECT FROM automation_sim_mailbox WHERE tenant_id=$1 AND recipient=$2', stopPhone))
        .rowCount,
      0,
    );
    assert.equal(
      (
        await sql(
          'SELECT FROM client_tag_assignments WHERE tenant_id=$1 AND client_id=$2 AND tag_id=$3',
          client,
          tag,
        )
      ).rowCount,
      0,
    );
    assert.ok(
      (await sql("SELECT FROM opportunity_tasks WHERE tenant_id=$1 AND title='Call member'")).rowCount,
    );
    assert.ok(
      (
        await sql(
          "SELECT FROM pipeline_opportunities o JOIN pipeline_stages s ON(s.tenant_id,s.id)=(o.tenant_id,o.stage_id) WHERE o.tenant_id=$1 AND client_id=$2 AND s.system_key='sent'",
          client,
        )
      ).rowCount,
    );
  });
  await suite.test('segmented SMS and postcard drip honors STOP and accounts for delivery', async () => {
    const campaign = await mutate(
      'saveRetentionCampaign',
      'RetentionCampaignInput',
      {
        commandId: id(),
        expectedRevision: 0,
        name: 'Care follow-up',
        subject: 'Thanks',
        body: 'Welcome',
        includeIds: [client, stopClient],
        excludeIds: [],
        filters: [{ field: 'city', op: 'is', value: 'Burlington' }],
        steps: [
          { channel: 'sms', delayDays: 0, body: 'Welcome to Care' },
          {
            channel: 'postcard',
            delayDays: 2,
            body: 'Your service reminder',
            postcardTemplate: { frontHeadline: 'Care plan', backMessage: 'Book a visit' },
          },
        ],
      },
      'id revision',
    );
    const asof = Date.now(),
      advance = async (seconds: number) =>
        sql(
          'INSERT INTO retention_sim_clock(tenant_id,as_of) VALUES($1,$2) ON CONFLICT(tenant_id) DO UPDATE SET as_of=excluded.as_of',
          new Date(asof + seconds * 1000),
        );
    await advance(0);
    await mutate(
      'decideRetentionCampaign',
      'RetentionDecisionInput',
      {
        commandId: id(),
        campaignId: campaign.id,
        expectedRevision: 1,
        approve: true,
        scheduledAt: new Date(asof).toISOString(),
      },
      'count',
    );
    for (let n = 0; n < 8; n++) {
      await advance(n * 60);
      await drainCampaignSteps(worker, t);
      await drainRetention(worker, t, { apiOrigin: origin });
    }
    assert.equal(
      (await sql('SELECT recipient FROM retention_mailbox WHERE tenant_id=$1')).rows[0].recipient,
      phone,
    );
    assert.equal(
      (
        await sql(
          'SELECT state FROM campaign_drip_enrollments WHERE tenant_id=$1 AND client_id=$2',
          stopClient,
        )
      ).rows[0].state,
      'unsubscribed',
    );
    assert.equal((await sql('SELECT FROM postcard_orders WHERE tenant_id=$1')).rowCount, 0);
    for (let n = 0; n < 8; n++) {
      await advance(3 * 86400 + n * 60);
      await drainCampaignSteps(worker, t);
      await drainRetention(worker, t, { apiOrigin: origin });
    }
    const orders = (await sql('SELECT * FROM postcard_orders WHERE tenant_id=$1')).rows;
    assert.equal(orders.length, 1);
    assert.equal(orders[0].client_id, client);
    assert.equal(orders[0].status, 'delivered');
    assert.equal(
      (await sql("SELECT FROM campaign_step_deliveries WHERE tenant_id=$1 AND state='delivered'")).rowCount,
      2,
    );
    assert.equal(
      (await sql('SELECT FROM campaign_recipients WHERE tenant_id=$1 AND received_at IS NOT NULL')).rowCount,
      2,
    );
    await advance(4 * 86400);
    const visitDay = new Date(asof + 5 * 86400000).toISOString().slice(0, 10);
    const booked = await mutate(
      'createJob',
      'CreateJobInput',
      {
        requestId: id(),
        clientId: client,
        propertyId: prop,
        kind: 'one_off',
        title: 'Postcard service booking',
        visits: [{ day: visitDay, localTime: '10:00', tzid: 'UTC', durationMinutes: 60 }],
      },
      'id version',
    );
    await drainRetention(worker, t, { apiOrigin: origin });
    const attribution = await sql(
      `SELECT d.channel FROM campaign_attributions a JOIN campaign_step_deliveries d
      ON(d.tenant_id,d.recipient_id)=(a.tenant_id,a.recipient_id) WHERE a.tenant_id=$1 AND a.job_id=$2`,
      booked.id,
    );
    assert.equal(attribution.rows[0]?.channel, 'postcard');
    const followUp = await mutate(
      'saveRetentionCampaign',
      'RetentionCampaignInput',
      {
        commandId: id(),
        expectedRevision: 0,
        name: 'After service',
        channel: 'postcard',
        subject: 'Thank you',
        body: 'Refer a neighbor',
        filters: [],
        includeIds: [client],
        excludeIds: [],
      },
      'id revision',
    );
    await mutate(
      'configureCampaignTrigger',
      'CampaignTriggerInput',
      {
        commandId: id(),
        id: followUp.id,
        expectedRevision: followUp.revision,
        kind: 'referral',
        delayDays: 0,
        enabled: true,
      },
      'id',
    );
    await advance(5 * 86400);
    await mutate(
      'setJobStatus',
      'JobStatusInput',
      {
        requestId: id(),
        jobId: booked.id,
        expectedVersion: booked.version,
        status: 'closed',
        cancelOpenVisits: true,
      },
      'id',
    );
    for (let n = 0; n < 8; n++) await drainMarketing(worker, t);
    const automated = await sql(
      `SELECT o.status,d.state FROM postcard_orders o JOIN campaign_drafts d
      ON(d.tenant_id,d.id)=(o.tenant_id,o.campaign_id) WHERE o.tenant_id=$1 AND o.campaign_id=$2`,
      followUp.id,
    );
    assert.deepEqual(automated.rows, [{ status: 'delivered', state: 'running' }]);
  });
  await suite.test('reports, CSV and workspace ZIP include tenant records', async () => {
    const equipment = id(),
      location = id(),
      stock = id(),
      item = id(),
      rule = id(),
      entry = id();
    await sql(
      "INSERT INTO property_equipment(tenant_id,id,property_id,model,serial_number) VALUES($1,$2,$3,'Heater','H-3')",
      equipment,
      prop,
    );
    await sql(
      "INSERT INTO inventory_locations(tenant_id,id,name,kind) VALUES($1,$2,'Depot','warehouse')",
      location,
    );
    await sql(
      "INSERT INTO catalog_items(tenant_id,id,kind,name,currency,unit_price_minor,unit_cost_minor) VALUES($1,$2,'material','Filter','USD',100,30)",
      item,
    );
    await sql(
      'INSERT INTO inventory_stock_levels(tenant_id,id,location_id,catalog_item_id,quantity_on_hand) VALUES($1,$2,$3,$4,12)',
      stock,
      location,
      item,
    );
    await sql(
      "INSERT INTO commission_rules(tenant_id,id,name,mode,trigger_event,flat_amount_minor) VALUES($1,$2,'Maintenance','flat','job_completed',300)",
      rule,
    );
    await sql(
      "INSERT INTO commission_entries(tenant_id,id,rule_id,member_id,job_id,currency,basis_amount_minor,commission_amount_minor,calculation_detail,earned_on) VALUES($1,$2,$3,$4,$5,'USD',2400,300,'{}',current_date)",
      entry,
      rule,
      m,
      seed.job,
    );
    for (const [dataset, expected] of [
      ['memberships', 'Care plan'],
      ['commissions', 'Office'],
    ]) {
      const input = { dataset, clientId: client, columns: ['label', 'amountMinor'] };
      assert.ok(
        JSON.stringify(
          await gql('query($i:ReportSelection!){runBuiltInReport(input:$i)}', { i: input }),
        ).includes(expected),
      );
      const output = await mutate('exportReportOrDocument', 'ReportSelection', input);
      const csv = await api.inject({ method: 'GET', url: '/v1/reports/exports/' + output.id, headers });
      assert.equal(csv.statusCode, 200);
      assert.ok(csv.body.includes(expected));
      const pdf = await mutate('exportReportOrDocument', 'ReportSelection', { ...input, format: 'pdf' });
      const file = await api.inject({ method: 'GET', url: '/v1/reports/exports/' + pdf.id, headers });
      assert.equal(file.rawPayload.subarray(0, 5).toString(), '%PDF-');
    }
    const result = await mutate('requestDataExport', 'DataExportInput', { commandId: id() }, 'id');
    const zip = await api.inject({ method: 'GET', url: '/v1/exports/' + result.id, headers });
    assert.equal(zip.statusCode, 200);
    const files = JSON.stringify({
      property_equipment: equipment,
      service_memberships: membership,
      inventory_stock_levels: stock,
      commission_entries: entry,
      voip_calls: voicemailCall,
    });
    execFileSync(
      'python3',
      [
        '-c',
        `import csv,io,json,sys,zipfile
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as z:
 assert z.testzip() is None
 for table,record in json.loads(sys.argv[1]).items():
  rows=csv.DictReader(io.StringIO(z.read('reports/'+table+'.csv').decode()))
  assert any(row['id']==record for row in rows),table`,
        files,
      ],
      { input: zip.rawPayload },
    );
  });
});
