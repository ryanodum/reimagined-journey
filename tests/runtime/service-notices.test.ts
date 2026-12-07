import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { drainServiceNotices } from '../../services/worker/src/service-notices.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { sameCountryNumber } from '../../packages/domains/src/service-notices.ts';
import { simCallback } from '../../packages/connectors/src/telephony.ts';
const uuid = randomUUID;
test('Appointment notices, reply confirmation, reschedule, job feedback and delivery preferences', async () => {
  const db = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    apiPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL }),
    worker = new Pool({
      connectionString: process.env.FSM_TEST_DATABASE_URL,
      options: '-c role=fsm_worker_runtime',
    });
  const t = uuid(),
    client = uuid(),
    contact = uuid(),
    foreign = uuid(),
    identity = uuid(),
    member = uuid(),
    property = uuid(),
    job = uuid(),
    timed = uuid(),
    anytime = uuid(),
    pass = uuid(),
    mail = identity + '@example.test',
    old = process.env.FSM_API_ORIGIN;
  const app = await buildServer({ appPool: apiPool, identityPool });
  try {
    const host = await app.listen({ host: '127.0.0.1', port: 0 });
    process.env.FSM_API_ORIGIN = host;
    await db.query(
      "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Pine Tree Field Service','US','USD','America/New_York')",
      [t]
    );
    await db.query('INSERT INTO identities(id,email,password_hash)VALUES($1,$2,$3)', [
      identity,
      mail,
      await hashPassword(pass),
    ]);
    await db.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at)VALUES($1,$2,$3,'Dispatcher','owner','active',now())",
      [t, member, identity]
    );
    await db.query(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)VALUES($1,'Connect',5,'paid','month_to_month',tstzrange(now()-interval '1 day',null,'[)'),9900)",
      [t]
    );
    await db.query(
      "INSERT INTO clients(tenant_id,id,kind,display_name)VALUES($1,$2,'person','Elena Rios')",
      [t, client]
    );
    for (const [id, name, phone] of [
      [contact, 'Elena', '+16175550199'],
      [foreign, 'Toronto contact', '+14165550199'],
    ]) {
      await db.query(
        'INSERT INTO contacts(tenant_id,id,client_id,display_name,billing_contact,communication_preferences) VALUES($1,$2,$3,$4,$5,$6)',
        [t, id, client, name, id === contact, { emailAllowed: true, smsAllowed: true }]
      );
      await db.query(
        "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'phone',$3,true),($1,$2,'email',$4,true)",
        [t, id, phone, id + '@example.test']
      );
    }
    await db.query(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code)VALUES($1,$2,$3,'10 Elm','Boston','US')",
      [t, property, client]
    );
    await db.query(
      "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency)VALUES($1,$2,$3,$4,105,'one_off','Landscape care','active','USD')",
      [t, job, client, property]
    );
    for (const [slot, id] of [timed, anytime].entries()) {
      await db.query(
        "INSERT INTO schedule_items(tenant_id,id,kind,title,local_day,duration_minutes,tzid,state,starts_at,ends_at,property_id)VALUES($1,$2,'visit','Landscape care',current_date+7,60,'America/New_York','open',CASE WHEN $4 THEN (current_date+7+time '14:00') AT TIME ZONE 'America/New_York' END,CASE WHEN $4 THEN (current_date+7+time '15:00') AT TIME ZONE 'America/New_York' END,$3)",
        [t, id, property, id === timed]
      );
      await db.query(
        'INSERT INTO visits(tenant_id,job_id,schedule_item_id,one_off_slot)VALUES($1,$2,$3,$4)',
        [t, job, id, slot + 1]
      );
    }
    const login = await app.inject({
      method: 'POST',
      url: '/v1/session/login',
      payload: { tenantId: t, password: pass, email: mail },
    });
    assert.equal(login.statusCode, 200, login.body);
    const token = login.json().accessToken;
    async function gql(q: string, vars: Record<string, unknown> = {}, error?: string) {
      const r = await app.inject({
        method: 'POST',
        url: '/api/graphql/2026-11-01',
        headers: { authorization: 'Bearer ' + token },
        payload: { query: q, variables: vars },
      });
      assert.equal(r.statusCode, 200, r.body);
      const j = r.json();
      if (error) {
        assert.equal(j.errors?.[0].extensions.code, error, r.body);
        return null;
      }
      assert.equal(j.errors, undefined, r.body);
      return j.data;
    }
    async function mutate(
      name: string,
      type: string,
      i: Record<string, unknown>,
      fields = '',
      err?: string
    ) {
      const data = await gql(
        'mutation($i:' + type + '!){' + name + '(input:$i)' + fields + '}',
        { i: { commandId: uuid(), ...i } },
        err
      );
      return data?.[name];
    }
    const settings = {
      suppress: true,
      confirmAssessments: true,
      automaticFollowup: true,
      includeSurvey: true,
      companyEmail: 'office@example.test',
      officePhone: '+16175550110',
    };
    await mutate('setAppointmentLinkVisibility', 'NoticeConfig', settings);
    await gql('mutation($i:DefaultWindowInput!){setDefaultArrivalWindow(input:$i)}',{i:{requestId:uuid(),minutes:45}});
    await gql('mutation($i:SetJobWindowInput!){setJobArrivalWindow(input:$i){id version}}',{i:{requestId:uuid(),jobId:job,expectedVersion:1,minutes:120}});
    const base = { scheduleId: timed, contactId: contact, expectedRevision: 1, channel: 'sms' };
    const delegate = uuid(),
      delegateIdentity = uuid(),
      delegateEmail = delegate + '@example.test';
    await db.query('INSERT INTO identities(id,email,password_hash)VALUES($1,$2,$3)', [
      delegateIdentity,
      delegateEmail,
      await hashPassword(pass),
    ]);
    await db.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at)VALUES($1,$2,$3,'Office manager','admin','active',now())",
      [t, delegate, delegateIdentity]
    );
    await mutate('setReplyRouting', 'NoticeRouting', {
      workType: 'visit',
      company: false,
      memberId: delegate,
    });
    const preview = async (kind: string, input: Record<string, unknown>, err?: string) =>
      gql(
        'query($kind:String!,$i:NoticeInput!){appointmentNoticePreview(kind:$kind,input:$i){body recipient linkEnabled callback}}',
        { kind, i: { commandId: uuid(), ...input } },
        err
      );
    assert.equal((await preview('booking', base)).appointmentNoticePreview.linkEnabled, false);
    await preview('booking', { ...base, contactId: foreign }, 'INVALID_INPUT');
    assert.equal(sameCountryNumber('+14165550199', 'CA'), '+14165550199');
    assert.equal(sameCountryNumber('+442079460018', 'GB'), '+442079460018');
    assert.equal(sameCountryNumber('+16175550199', 'CA'), null);
    for (const body of ['x'.repeat(161), '😀', 'Open https://example.test'])
      await mutate(
        'setServiceNoticeTemplate',
        'NoticeTemplate',
        { kind: 'reminder', channel: 'sms', body },
        '',
        'INVALID_INPUT'
      );
    await mutate('setServiceNoticeTemplate', 'NoticeTemplate', {
      kind: 'reminder',
      channel: 'sms',
      body: 'Hello {{contact_name}}. Your visit is on {{appointment_day}}.',
    });
    const rules = [
      { slot: 1, channel: 'sms', offsetMinutes: 60, enabled: true },
      { slot: 2, channel: 'email', offsetMinutes: 1440, localTime: '19:00', enabled: true },
    ];
    await mutate(
      'scheduleAppointmentReminders',
      'NoticeRules',
      { kind: 'visit', rules: [...rules, { ...rules[0], slot: 3 }] },
      '',
      'INVALID_INPUT'
    );
    await mutate('scheduleAppointmentReminders', 'NoticeRules', { kind: 'visit', rules });
    await drainServiceNotices(worker, t);
    const ruleRows = async () =>
      (
        await db.query(
          "SELECT schedule_item_id item,channel,status,revision::int version,to_char(due_at AT TIME ZONE 'America/New_York','HH24:MI') clock FROM appointment_notices WHERE tenant_id=$1 AND rule_id IS NOT NULL AND contact_id=$2",
          [t, contact]
        )
      ).rows;
    assert(
      (await ruleRows()).some((x) => x.item === timed && x.channel === 'sms' && x.clock === '13:00')
    );
    assert(
      (await ruleRows()).some((x) => x.item === anytime && x.channel === 'email' && x.clock === '19:00')
    );
    assert(!(await ruleRows()).some((x) => x.item === anytime && x.channel === 'sms'));
    await mutate('scheduleAppointmentReminders', 'NoticeRules', {
      kind: 'visit',
      rules: [{ ...rules[0], localTime: '10:00' }, rules[1]],
    });
    await drainServiceNotices(worker, t);
    assert(
      (await ruleRows()).some((x) => x.item === anytime && x.channel === 'sms' && x.clock === '10:00')
    );
    await db.query(
      "UPDATE schedule_items SET starts_at=starts_at+interval '1 day',ends_at=ends_at+interval '1 day',local_day=local_day+1,version=version+1 WHERE tenant_id=$1 AND id=$2",
      [t, timed]
    );
    base.expectedRevision = 2;
    await drainServiceNotices(worker, t);
    assert(
      (await ruleRows()).some((x) => x.item === timed && x.version === 1 && x.status === 'cancelled')
    );
    assert(
      (await ruleRows()).some((x) => x.item === timed && x.version === 2 && x.status === 'scheduled')
    );
    assert(
      (await ruleRows())
        .filter((x) => x.item === anytime)
        .every((x) => x.version === 1 && x.status === 'scheduled')
    );
    assert.equal(
      (await mutate('rescheduleVisitNotice', 'NoticeInput', { ...base, decision: 'skip' }, '{state}'))
        .state,
      'skipped'
    );
    const sent = await mutate('confirmScheduledBooking', 'NoticeInput', base, '{id state}');
    await drainServiceNotices(worker, t);
    const envelope = async (id: string) =>
      (
        await db.query(
          'SELECT m.* FROM service_notice_deliveries d JOIN service_notice_sim_mailbox m ON(m.tenant_id,m.id)=(d.tenant_id,d.id) WHERE d.tenant_id=$1 AND(d.id=$2 OR d.notice_id=$2)',
          [t, id]
        )
      ).rows[0];
    const customerSlot=(await db.query('SELECT starts_at,tzid FROM schedule_items WHERE tenant_id=$1 AND id=$2',[t,timed])).rows[0];
    const range=new Intl.DateTimeFormat('en',{hour:'numeric',minute:'2-digit',timeZone:customerSlot.tzid,timeZoneName:'short'}).formatRange(customerSlot.starts_at,new Date(customerSlot.starts_at.getTime()+120*60000));
    assert((await envelope(sent.id)).body.includes(range));
    assert.match((await envelope(sent.id)).body, /Reply YES/);
    assert.doesNotMatch((await envelope(sent.id)).body, /https?:/);
    const key = (await db.query('SELECT secret FROM comms_simulator_keys WHERE tenant_id=$1', [t]))
      .rows[0];
    const inbound = '/webhooks/service-notices/inbound/' + t,
      params = {
        From: '+16175550199',
        To: '+16175550100',
        Body: 'YES',
        MessageSid: 'SM' + uuid().replaceAll('-', ''),
      };
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: inbound,
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          payload: new URLSearchParams(params).toString(),
        })
      ).statusCode,
      403
    );
    const ack = await simCallback(key.secret, inbound, params);
    assert.equal(ack.status, 200);
    assert(
      (await gql('query($id:ID!){serviceNoticeAppointment(scheduleId:$id)}', { id: timed }))
        .serviceNoticeAppointment.confirmed
    );
    await preview('on_my_way', { ...base, etaMinutes: 61 }, 'INVALID_INPUT');
    await preview('on_my_way', { ...base, etaMinutes: 4 }, 'INVALID_INPUT');
    await gql('mutation{setServiceCallbackPhone(number:"+16175550155")}');
    assert.equal(
      (await preview('on_my_way', { ...base, etaMinutes: 15 })).appointmentNoticePreview.callback,
      '+16175550155'
    );
    await mutate('sendOnMyWay', 'NoticeInput', { ...base, etaMinutes: 15 }, '{id state}');
    assert.equal((await gql('{serviceNoticeSettings}')).serviceNoticeSettings.settings.lastEta, 15);
    await mutate('sendAppointmentReminder', 'NoticeInput', base, '{id state}');
    await mutate('configureContactNotices', 'NoticePreference', {
      clientId: client,
      contactId: contact,
      purpose: 'reminder',
      allowed: false,
    });
    await drainServiceNotices(worker, t);
    assert(
      (
        await db.query(
          "SELECT FROM appointment_notices WHERE tenant_id=$1 AND manual AND kind='reminder' AND status='skipped'",
          [t]
        )
      ).rowCount
    );
    await mutate('setAppointmentLinkVisibility', 'NoticeConfig', { ...settings, suppress: false });
    const emailed = await mutate(
      'confirmScheduledBooking',
      'NoticeInput',
      { ...base, channel: 'email' },
      '{id}'
    );
    await drainServiceNotices(worker, t);
    assert.equal((await envelope(emailed.id)).reply_to, delegateEmail);
    assert.equal(
      (
        await db.query(
          'SELECT count(*)::int n FROM reply_work_alerts WHERE tenant_id=$1 AND member_id=$2',
          [t, delegate]
        )
      ).rows[0].n > 0,
      true
    );
    await db.query('UPDATE contacts SET hub_access=true WHERE tenant_id=$1 AND id=$2', [t, contact]);
    const issuedOn = new Date().toISOString().slice(0, 10);
    const financial = await mutate('issueFinancialInvoice', 'FinancialIssue', {
      clientId: client,
      propertyId: property,
      issuedOn,
      dueOn: issuedOn,
      currency: 'USD',
      lines: [{ description: 'Garden visit', quantity: '1', unitPriceMinor: '2000', taxable: false }],
    });
    await mutate('setReplyRouting', 'NoticeRouting', {
      workType: 'invoice',
      memberId: delegate,
      company: false,
    });
    await mutate('emailInvoiceBatch', 'InvoiceEmailInput', {
      invoiceIds: [financial.id],
      includePdf: true,
    });
    assert.equal(
      (
        await db.query(
          "SELECT reply_to FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND subject LIKE '%Invoice %' AND contact_id=$2 LIMIT 1",
          [t, contact]
        )
      ).rows[0].reply_to,
      delegateEmail
    );
    assert.equal(
      (
        await db.query(
          'SELECT count(*)::int n FROM document_reply_notices WHERE tenant_id=$1 AND invoice_id=$2 AND delegate_id=$3',
          [t, financial.id, delegate]
        )
      ).rows[0].n,
      1
    );
    await mutate('configureContactNotices', 'NoticePreference', {
      clientId: client,
      contactId: contact,
      purpose: 'receipt',
      allowed: true,
    });
    await mutate('recordFinancialPayment', 'FinancialRecordPayment', {
      invoiceId: financial.id,
      receivedOn: issuedOn,
      method: 'cash',
      reference: 'Counter payment',
      amountMinor: '1000',
    });
    await drainServiceNotices(worker, t);
    assert.equal(
      (
        await db.query(
          "SELECT count(*)::int n FROM service_receipt_mail WHERE tenant_id=$1 AND contact_id=$2 AND state='queued'",
          [t, contact]
        )
      ).rows[0].n,
      1
    );
    await mutate('configureContactNotices', 'NoticePreference', {
      clientId: client,
      contactId: contact,
      purpose: 'receipt',
      allowed: false,
    });
    await mutate('recordFinancialPayment', 'FinancialRecordPayment', {
      invoiceId: financial.id,
      receivedOn: issuedOn,
      method: 'cash',
      reference: 'Final payment',
      amountMinor: '1000',
    });
    await drainServiceNotices(worker, t);
    const receipts = await db.query(
      "SELECT attachments FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND contact_id=$2 AND subject LIKE '%Payment receipt'",
      [t, contact]
    );
    assert.equal(receipts.rowCount, 1);
    assert(
      Buffer.from(receipts.rows[0].attachments[0].content, 'base64')
        .subarray(0, 5)
        .equals(Buffer.from('%PDF-'))
    );
    const delegateLogin=await app.inject({method:'POST',url:'/v1/session/login',payload:{tenantId:t,email:delegateEmail,password:pass}});assert.equal(delegateLogin.statusCode,200);
    async function alerts(){const response=await app.inject({method:'POST',url:'/api/graphql/2026-11-01',headers:{authorization:'Bearer '+delegateLogin.json().accessToken},payload:{query:'{replyWorkAlerts}'}});const j=response.json();assert.equal(j.errors,undefined,response.body);return j.data.replyWorkAlerts as {workType:string}[];}
    assert((await alerts()).some(a=>a.workType==='invoice'));assert((await alerts()).some(a=>a.workType==='visit'));
    await db.query("INSERT INTO member_permissions(tenant_id,member_id,capability,action,effect,changed_by) VALUES($1,$2,'invoices','read','deny',$3)",[t,delegate,member]);
    assert(!(await alerts()).some(a=>a.workType==='invoice'));assert((await alerts()).some(a=>a.workType==='visit'));
    const direct = await mutate(
      'confirmScheduledBooking',
      'NoticeInput',
      { ...base, channel: 'email', replyMemberId: member },
      '{id}'
    );
    await drainServiceNotices(worker, t);
    assert.equal((await envelope(direct.id)).reply_to, mail);
    await db.query(
      "UPDATE members SET state='deactivated',deactivated_at=now() WHERE tenant_id=$1 AND id=$2",
      [t, delegate]
    );
    assert.equal(
      (await gql('{serviceNoticeSettings}')).serviceNoticeSettings.routing.find(
        (r: { workType: string }) => r.workType === 'visit'
      ).memberId,
      null
    );
    const assessmentSchedule = uuid(),
      assessmentId = uuid(),
      assessmentRequest = uuid();
    await db.query(
      "INSERT INTO requests(tenant_id,id,client_id,property_id,origin,status,summary,submission_key)VALUES($1,$2,$3,$4,'staff','pending_assessment','Assessment',$5)",
      [t, assessmentRequest, client, property, uuid()]
    );
    await db.query(
      "INSERT INTO schedule_items(tenant_id,id,kind,title,property_id,local_day,duration_minutes,tzid,state)VALUES($1,$2,'assessment','Inspect garden',$3,current_date+8,60,'America/New_York','open')",
      [t, assessmentSchedule, property]
    );
    await db.query(
      "INSERT INTO assessments(tenant_id,id,request_id,schedule_item_id,status)VALUES($1,$2,$3,$4,'pending')",
      [t, assessmentId, assessmentRequest, assessmentSchedule]
    );
    await db.query("UPDATE assessments SET status='scheduled' WHERE tenant_id=$1 AND id=$2", [
      t,
      assessmentId,
    ]);
    await drainServiceNotices(worker, t);
    assert.equal(
      (
        await db.query(
          "SELECT count(*)::int n FROM appointment_notices WHERE tenant_id=$1 AND schedule_item_id=$2 AND kind='booking' AND NOT manual AND status='sent'",
          [t, assessmentSchedule]
        )
      ).rows[0].n,
      2
    );
    await preview(
      'reschedule',
      { ...base, scheduleId: assessmentSchedule, expectedRevision: 1 },
      'INVALID_INPUT'
    );
    const appointToken = (await envelope(emailed.id)).body.match(/appointment\/([a-f0-9]{64})/)[1];
    assert.equal(
      (await app.inject({ url: '/public/service-notices/appointment/' + appointToken })).json()
        .confirmed,
      true
    );
    const reschedule = '/public/appointment-reschedule/' + appointToken;
    for (let retry=0; retry<2; retry++) {
      const result = await app.inject({method:'POST', url:reschedule});
      assert.equal(result.statusCode,200,result.body);
      assert.equal(result.json().rescheduleRequested,true);
    }
    assert.equal((await db.query("SELECT FROM requests WHERE tenant_id=$1 AND submission_key LIKE 'reschedule/%'",[t])).rowCount,1);
    const file = await mutate('uploadServiceNoticeFile', 'NoticeFile', {
      clientId: client,
      name: 'receipt.pdf',
      mimeType: 'application/pdf',
      base64: Buffer.from('%PDF-1.5\n%%EOF').toString('base64'),
    });
    const msg = await mutate(
      'composeBrandedMessage',
      'GeneralMessage',
      {
        clientId: client,
        contactId: contact,
        subject: 'Work summary',
        body: 'Hello {{contact_name}}',
        cc: ['a@example.test'],
        bcc: ['b@example.test'],
        fileIds: [file],
      },
      '{id}'
    );
    await drainServiceNotices(worker, t);
    const letter = await envelope(msg.id);
    assert.match(letter.html, /Pine Tree Field Service/);
    assert.equal(Buffer.from(letter.files[0].content, 'base64').toString(), '%PDF-1.5\n%%EOF');
    assert(letter.acknowledged_at);
    assert.deepEqual(letter.cc, ['a@example.test']);
    assert.deepEqual(letter.bcc, ['b@example.test']);
    assert.equal(letter.reply_to, 'office@example.test');
    assert(Array.isArray(letter.files) && letter.files.length === 1);
    let jobVersion = Number(
      (await db.query('SELECT version FROM jobs WHERE tenant_id=$1 AND id=$2', [t, job])).rows[0].version
    );
    // A supervisor can reopen and close the same job before the notification worker wakes up.
    const changeJobStatus = async (status: string) => {
      const result = await gql('mutation($i:JobStatusInput!){setJobStatus(input:$i){version}}', {
        i: { requestId: uuid(), jobId: job, expectedVersion: jobVersion, status, cancelOpenVisits: true }
      });
      jobVersion = result.setJobStatus.version;
    };
    for (const status of ['closed', 'active', 'closed']) await changeJobStatus(status);
    await drainServiceNotices(worker, t);
    const automatic = (
      await db.query(
        "SELECT id FROM service_notice_deliveries WHERE tenant_id=$1 AND purpose='followup' AND extra->>'automatic'='true'",
        [t]
      )
    ).rows;
    assert.equal(automatic.length, 2);
    const manual = await mutate(
      'sendJobSurvey',
      'NoticeSurvey',
      { jobId: job, contactId: contact, includeSurvey: true },
      '{id}'
    );
    await drainServiceNotices(worker, t);
    for (const [id, score] of [
      [manual.id, 0],
      [automatic[0].id, 10],
    ] as const) {
      const feedback = (await envelope(id)).body.match(/feedback\/([a-f0-9]{64})/)[1],
        url = '/public/service-notices/survey/' + feedback;
      assert.equal((await app.inject({ url })).json().answered, false);
      assert.equal((await app.inject({ method: 'POST', url, payload: { score: 11 } })).statusCode, 422);
      assert.equal(
        (await app.inject({ method: 'POST', url, payload: { score, feedback: 'Feedback' } })).statusCode,
        200
      );
      assert.equal((await app.inject({ method: 'POST', url, payload: { score, feedback: 'Feedback' } })).statusCode, 200);
      assert.equal((await app.inject({ method: 'POST', url, payload: { score } })).statusCode, 409);
    }
    assert.deepEqual(
      (
        await db.query(
          'SELECT score FROM satisfaction_surveys WHERE tenant_id=$1 AND score IS NOT NULL ORDER BY score',
          [t]
        )
      ).rows.map((r) => r.score),
      [0, 10]
    );
    // A queued retry must also recheck closure if the job reopens after a transient provider failure.
    await changeJobStatus('active');
    await changeJobStatus('closed');
    await db.query(
      "INSERT INTO quote_delivery_sim_rules(tenant_id,recipient,channel,outcome,remaining) VALUES($1,$2,'email','retryable',8)",
      [t, contact + '@example.test']
    );
    await drainServiceNotices(worker, t);
    const queued = (
      await db.query(
        "SELECT id,state FROM service_notice_deliveries WHERE tenant_id=$1 AND contact_id=$2 AND extra->>'closeVersion'=$3",
        [t, contact, String(jobVersion)]
      )
    ).rows[0];
    assert.equal(queued.state, 'queued');
    await changeJobStatus('active');
    await db.query('UPDATE service_notice_deliveries SET next_at=now() WHERE tenant_id=$1 AND id=$2', [
      t,
      queued.id
    ]);
    await drainServiceNotices(worker, t);
    assert.equal(
      (
        await db.query('SELECT state FROM service_notice_deliveries WHERE tenant_id=$1 AND id=$2', [
          t,
          queued.id
        ])
      ).rows[0].state,
      'suppressed'
    );
    assert.equal(
      (
        await db.query('SELECT id FROM service_notice_sim_mailbox WHERE tenant_id=$1 AND id=$2', [
          t,
          queued.id
        ])
      ).rowCount,
      0
    );
  } finally {
    if (old === undefined) delete process.env.FSM_API_ORIGIN;
    else process.env.FSM_API_ORIGIN = old;
    await app.close();
    await Promise.all([apiPool.end(), identityPool.end(), worker.end(), db.end()]);
  }
});
