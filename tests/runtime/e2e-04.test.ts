import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { drainMandateSms, drainMandateSmsCallback } from '../../packages/domains/src/recurring-sms.ts';
import { drainRecurringBilling } from '../../packages/domains/src/recurring-billing-worker.ts';
import { drainInvoiceCallback } from '../../services/worker/src/invoice-callbacks.ts';
import { drainServiceNotices } from '../../services/worker/src/service-notices.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';
test('E2E-04 | Independent visits and monthly invoices, customer mandate, declined charge, replacement retry, duplicate settlement and contract cancellation', async (context) => {
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    db = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const worker = new Pool({
      connectionString: process.env.FSM_TEST_DATABASE_URL,
      options: '-c role=fsm_worker_runtime',
    }),
    api = await buildServer({ appPool: db, identityPool: identity });
  const t = id(),
    owner = id(),
    ident = id(),
    client = id(),
    contact = id(),
    otherContact = id(),
    property = id(),
    gateway = id(),
    email = ident + '@example.test',
    password = 'Recurring test ' + id();
  const jobFields =
    'id version status visits{id day scheduleItemId version state} billing{anchorDate nextBillAt fixedAmountMinor autocollect}';
  let access = '',
    hub = '';
  async function rest(path: string, data?: object, bearer?: string, code = 200) {
    const r = await api.inject({
      method: data ? 'POST' : 'GET',
      url: path,
      headers: bearer ? { authorization: 'Bearer ' + bearer } : {},
      payload: data,
    });
    assert.equal(r.statusCode, code, r.body);
    return r.body ? r.json() : null;
  }
  async function graph(query: string, variables: object = {}) {
    const r = await rest(GRAPHQL_PATH, { query, variables }, access);
    assert(!r.errors, JSON.stringify(r.errors));
    return r.data;
  }
  async function command(name: string, type: string, input: object, fields: string) {
    return (await graph('mutation($i:' + type + '!){' + name + '(input:$i){' + fields + '}}', { i: input }))[
      name
    ];
  }
  async function wallet(outcome: string) {
    const setup = await rest('/hub/wallet/setup', { commandId: id(), consent: true }, hub);
    await rest('/hub/wallet/simulate', { setupId: setup.setupId, outcome }, hub);
    return (await rest('/hub/wallet/complete', { setupId: setup.setupId }, hub)).methodId;
  }
  async function login(contactId: string) {
    const email = contactId + '@example.test';
    await rest('/hub/access/request', { tenantId: t, email }, undefined, 202);
    const msg = (
      await admin.query(
        "SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2 AND subject='Your secure Client Hub sign-in link' ORDER BY delivered_at DESC LIMIT 1",
        [t, email],
      )
    ).rows[0];
    return (await rest('/hub/access/exchange', { token: /#verify=([^\s]+)/.exec(msg.body_text)![1] }))
      .sessionToken;
  }
  try {
    const origin = await api.listen({ port: 0, host: '127.0.0.1' });
    await admin.query(
      "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Orchard Services','US','USD','America/New_York')",
      [t],
    );
    await admin.query(
      "INSERT INTO subscriptions(tenant_id,plan,state,commitment,valid_during,included_seats,regular_monthly_equivalent) VALUES($1,'Connect','paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),1,9900)",
      [t],
    );
    await admin.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      ident,
      email,
      await hashPassword(password),
    ]);
    await admin.query(
      "INSERT INTO members(tenant_id,id,identity_id,role_key,state,display_name) VALUES($1,$2,$3,'owner','active','Owner')",
      [t, owner, ident],
    );
    access = (await rest('/v1/session/login', { tenantId: t, email, password })).accessToken;
    await admin.query(
      "INSERT INTO clients(tenant_id,id,display_name,kind,created_by) VALUES($1,$2,'Alder House','person',$3)",
      [t, client, owner],
    );
    await admin.query(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'18 Orchard St','Albany','US')",
      [t, property, client],
    );
    for (const c of [contact, otherContact]) {
      await admin.query(
        "INSERT INTO contacts(tenant_id,id,client_id,display_name,billing_contact,hub_access) VALUES($1,$2,$3,'Billing contact',true,true)",
        [t, c, client],
      );
      await admin.query(
        "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)",
        [t, c, c + '@example.test'],
      );
    }
    await admin.query(
      "INSERT INTO payment_gateways(tenant_id,id,provider,country,merchant_ref,credential_ref,enabled) VALUES($1,$2,'stripe_connect','US','acct_demo','simulator:wallet',true)",
      [t, gateway],
    );
    const dates = (
      await admin.query(`SELECT d::date::text anchor,(date_trunc('week',d)+interval '7 days')::date::text monday,
    (date_trunc('week',d)+interval '9 days')::date::text wednesday,(date_trunc('week',d)+interval '28 days')::date::text horizon,
    (d+interval '1 month')::date::text next FROM(SELECT date_trunc('month',now() AT TIME ZONE 'America/New_York') d)x`)
    ).rows[0];
    const bill = {
      mode: 'periodic',
      anchorDate: dates.anchor,
      frequency: 'MONTHLY',
      fixedAmountMinor: '12000',
      tzid: 'America/New_York',
    };
    const job = await command(
      'createJob',
      'CreateJobInput',
      {
        requestId: id(),
        kind: 'recurring',
        title: 'Weekly orchard service',
        clientId: client,
        propertyId: property,
        pattern: {
          frequency: 'WEEKLY',
          weekdays: [1],
          startsOn: dates.monday,
          through: dates.horizon,
          localTime: '08:30',
          durationMinutes: 45,
        },
        billing: bill,
      },
      jobFields,
    );
    const phone = '+15185550181';
    await admin.query(
      "UPDATE contacts SET communication_preferences=jsonb_set(communication_preferences,'{smsAllowed}','true') WHERE tenant_id=$1 AND id=$2",
      [t, contact],
    );
    await admin.query(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'phone',$3,true)",
      [t, contact, phone],
    );
    const askSms = () =>
      command(
        'requestPaymentMandate',
        'RecurringMandateRequestInput',
        { commandId: id(), jobId: job.id, contactId: contact, channel: 'sms' },
        'id state',
      );
    const sms = await askSms();
    assert(await drainMandateSms(worker, t));
    assert.equal(
      (
        await admin.query('SELECT state FROM recurring_mandate_messages WHERE tenant_id=$1 AND id=$2', [
          t,
          sms.id,
        ])
      ).rows[0].state,
      'accepted',
    );
    // Neither an unsigned receipt nor an unrelated message can mark the SMS as delivered.
    await rest(
      '/webhooks/recurring/simulator/' + t + '/' + sms.id,
      { reference: 'sim-mandate-' + sms.id, state: 'delivered' },
      undefined,
      403,
    );
    assert(await drainMandateSmsCallback(worker, t, origin));
    const delivered = (
      await admin.query(
        'SELECT state,recipient,body FROM recurring_mandate_messages WHERE tenant_id=$1 AND id=$2',
        [t, sms.id],
      )
    ).rows[0];
    assert.equal(delivered.state, 'delivered');
    assert.equal(delivered.recipient, phone);
    assert(delivered.body.includes('request=' + sms.id));
    const replaced = await askSms();
    await admin.query(
      "INSERT INTO channel_suppressions(tenant_id,address,channel,scope,suppressed_at,reason) VALUES($1,$2,'sms','all',now(),'STOP')",
      [t, phone],
    );
    assert(await drainMandateSms(worker, t));
    assert(!(await drainMandateSmsCallback(worker, t, origin)));
    assert.equal(
      (
        await admin.query(
          'SELECT state,last_error FROM recurring_mandate_messages WHERE tenant_id=$1 AND id=$2',
          [t, replaced.id],
        )
      ).rows[0].last_error,
      'authorization_changed',
    );
    const denied = await rest(
      GRAPHQL_PATH,
      {
        query: 'mutation($i:RecurringMandateRequestInput!){requestPaymentMandate(input:$i){id}}',
        variables: { i: { commandId: id(), jobId: job.id, contactId: contact, channel: 'sms' } },
      },
      access,
    );
    assert(denied.errors);
    assert.equal(
      (await admin.query('SELECT count(*)::int n FROM recurring_mandate_messages WHERE tenant_id=$1', [t]))
        .rows[0].n,
      2,
    );
    const mandate = await command(
      'requestPaymentMandate',
      'RecurringMandateRequestInput',
      { commandId: id(), jobId: job.id, contactId: contact },
      'id state',
    );
    assert.equal(mandate.state, 'requested');
    assert.equal(
      (
        await admin.query(
          "SELECT count(*)::int n FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND subject='Automatic payment authorization requested' AND recipient=$2",
          [t, contact + '@example.test'],
        )
      ).rows[0].n,
      1,
    );
    hub = await login(contact);
    const foreign = await login(otherContact);
    assert.equal((await rest('/hub/recurring-payments', undefined, foreign)).requests.length, 0);
    const card = await wallet('visa');
    await rest(
      '/hub/recurring-payments/consent',
      { requestId: mandate.id, action: 'authorize', methodId: card, consent: true },
      foreign,
      404,
    );
    await rest(
      '/hub/recurring-payments/consent',
      { requestId: mandate.id, action: 'authorize', methodId: card, consent: false },
      hub,
      409,
    );
    assert.equal(
      (await rest('/hub/recurring-payments', undefined, hub)).requests[0].terms.amountMinor,
      '12000',
    );
    await rest(
      '/hub/recurring-payments/consent',
      { requestId: mandate.id, action: 'authorize', methodId: card, consent: true },
      hub,
    );
    const readJob = async () =>
      (await graph('query($j:ID!){job(id:$j){' + jobFields + '}}', { j: job.id })).job;
    const ready = await command(
      'enableRecurringCollection',
      'ConfigureBillingScheduleInput',
      {
        requestId: id(),
        jobId: job.id,
        expectedVersion: job.version,
        billing: { ...bill, autocollect: true },
      },
      jobFields,
    );
    const wed = (
      await admin.query("SELECT ($1::date+time '08:30') AT TIME ZONE 'America/New_York' at", [
        dates.wednesday,
      ])
    ).rows[0].at.toISOString();
    await command(
      'moveScheduleItem',
      'DispatchMoveInput',
      {
        commandId: id(),
        itemId: ready.visits[0].scheduleItemId,
        expectedVersion: ready.visits[0].version,
        day: dates.wednesday,
        startsAt: wed,
      },
      'id day',
    );
    assert.deepEqual((await readJob()).billing, ready.billing);
    await admin.query(
      "INSERT INTO invoice_sim_outcomes(tenant_id,gateway_id,client_id,outcome) VALUES($1,$2,$3,'decline')",
      [t, gateway, client],
    );
    const runs = await Promise.all([drainRecurringBilling(worker, t), drainRecurringBilling(worker, t)]);
    assert.equal(runs.filter((x) => x.issuance === 'issued').length, 1);
    const getStatus = async () =>
      (
        await graph(
          'query($id:ID!){recurringBillingStatus(jobId:$id){cycles{id invoiceId cycleOn outstandingMinor totalMinor needsRecovery attempts{id lastFour state}}}}',
          { id: job.id },
        )
      ).recurringBillingStatus;
    const original = (await getStatus()).cycles;
    assert.equal(original.length, 1);
    const cycle = original[0];
    assert.equal(cycle.totalMinor, '12000');
    assert.equal(cycle.outstandingMinor, '12000');
    assert.equal(cycle.cycleOn, dates.anchor);
    assert(cycle.needsRecovery);
    assert.deepEqual(
      cycle.attempts.map((a: { state: string }) => a.state),
      ['failed'],
    );
    assert(await drainInvoiceCallback(worker, t, origin));
    const replacement = await wallet('mastercard');
    await rest('/hub/wallet/default', { methodId: replacement, sourceMethodId: card, commandId: id(), replaceAutopay: true }, hub);
    await admin.query(
      "UPDATE invoice_sim_outcomes SET outcome='delay',settles_at=now()+interval '1 hour' WHERE tenant_id=$1 AND gateway_id=$2",
      [t, gateway],
    );
    const retry = { commandId: id(), cycleId: cycle.id };
    const attempt = await command('retryRecurringCharge', 'RetryRecurringChargeInput', retry, 'id state');
    assert.deepEqual(
      await command('retryRecurringCharge', 'RetryRecurringChargeInput', retry, 'id state'),
      attempt,
    );
    await drainRecurringBilling(worker, t);
    const pending = (await getStatus()).cycles[0];
    assert.equal(pending.outstandingMinor, '12000');
    assert.equal(pending.attempts[1].state, 'processing');
    await admin.query(
      'UPDATE invoice_sim_intents SET settles_at=now() WHERE tenant_id=$1 AND attempt_id=$2',
      [t, attempt.id],
    );
    assert(await drainInvoiceCallback(worker, t, origin));
    await admin.query(
      'UPDATE invoice_sim_intents SET callback_at=NULL WHERE tenant_id=$1 AND attempt_id=$2',
      [t, attempt.id],
    );
    assert(await drainInvoiceCallback(worker, t, origin));
    const paid = (await getStatus()).cycles[0];
    assert.equal(paid.outstandingMinor, '0');
    assert.equal(paid.needsRecovery, false);
    assert.deepEqual(
      paid.attempts.map((a: { state: string }) => a.state),
      ['failed', 'succeeded'],
    );
    assert.notEqual(paid.attempts[0].lastFour, paid.attempts[1].lastFour);
    assert.equal(
      (
        await admin.query('SELECT count(*)::int n FROM payments WHERE tenant_id=$1 AND attempt_id=$2', [
          t,
          attempt.id,
        ])
      ).rows[0].n,
      1,
    );
    assert.equal(
      (
        await admin.query(
          "SELECT count(*)::int n FROM journal_entries WHERE tenant_id=$1 AND event_type='payment.settled' AND posted",
          [t],
        )
      ).rows[0].n,
      1,
    );
    const receipts = (
      await admin.query(
        'SELECT r.id FROM payment_receipts r JOIN payments p ON (p.tenant_id,p.id)=(r.tenant_id,r.payment_id) WHERE r.tenant_id=$1 AND p.attempt_id=$2',
        [t, attempt.id],
      )
    ).rows;
    assert.equal(receipts.length, 1);
    const receipt = await rest('/hub/documents/receipt/' + receipts[0].id, undefined, hub);
    assert.equal(receipt.totalMinor, '12000');
    const pdf = await api.inject({
      method: 'GET',
      url: '/hub/documents/receipt/' + receipts[0].id + '/pdf',
      headers: { authorization: 'Bearer ' + hub },
    });
    assert.equal(pdf.statusCode, 200);
    assert.equal(pdf.rawPayload.subarray(0, 5).toString(), '%PDF-');
    const last = await readJob();
    assert.equal(last.billing.nextBillAt.slice(0, 10), dates.next);
    await command(
      'setJobStatus',
      'JobStatusInput',
      {
        requestId: id(),
        jobId: job.id,
        expectedVersion: last.version,
        status: 'closed',
        cancelOpenVisits: true,
      },
      jobFields,
    );
    assert.equal(
      (await drainRecurringBilling(worker, t, new Date(dates.next + 'T18:00:00Z'))).issuance,
      'idle',
    );
    const closed = await readJob();
    assert(closed.visits.every((v: { state: string }) => v.state === 'cancelled'));
    assert.equal(closed.billing, null);
    assert.equal((await getStatus()).cycles.length, 1);
    const history = (
      await admin.query(
        'SELECT state,method_id FROM job_mandate_history WHERE tenant_id=$1 AND job_id=$2 ORDER BY recorded_at,id',
        [t, job.id],
      )
    ).rows;
    assert(history.some((r) => r.state === 'active' && r.method_id === card));
    assert(history.some((r) => r.state === 'active' && r.method_id === replacement));
    assert.equal(history.at(-1)?.state, 'cancelled');

    await context.test(
      'Three missed month ends across leap February and DST respect withdrawals and closed contracts',
      async () => {
        // The worker cutoff is injectable. Authorizations happen before these future service periods.
        const anchor = '2028-01-31';
        const resumed = new Date('2028-04-01T18:00:00Z');
        const billing = { ...bill, anchorDate: anchor };
        await admin.query(
          "UPDATE invoice_sim_outcomes SET outcome='approve',settles_at=now() WHERE tenant_id=$1",
          [t],
        );

        async function contract(title: string) {
          const created = await command(
            'createJob',
            'CreateJobInput',
            {
              requestId: id(),
              kind: 'recurring',
              title,
              clientId: client,
              propertyId: property,
              startsOn: anchor,
              pattern: {
                frequency: 'WEEKLY',
                weekdays: [1],
                startsOn: anchor,
                through: '2028-02-14',
                localTime: '08:30',
                durationMinutes: 45,
              },
              billing,
            },
            jobFields,
          );
          const request = await command(
            'requestPaymentMandate',
            'RecurringMandateRequestInput',
            { commandId: id(), jobId: created.id, contactId: contact },
            'id',
          );
          await rest(
            '/hub/recurring-payments/consent',
            { requestId: request.id, methodId: replacement, action: 'authorize', consent: true },
            hub,
          );
          const enabled = await command(
            'enableRecurringCollection',
            'ConfigureBillingScheduleInput',
            {
              requestId: id(),
              jobId: created.id,
              expectedVersion: created.version,
              billing: { ...billing, autocollect: true },
            },
            jobFields,
          );
          return { ...enabled, requestId: request.id };
        }
        const active = await contract('Authorized before downtime');
        const withdrawn = await contract('Consent withdrawn during downtime');
        const cancelled = await contract('Contract cancelled during downtime');
        await rest(
          '/hub/recurring-payments/consent',
          { requestId: withdrawn.requestId, action: 'withdraw' },
          hub,
        );
        await command(
          'setJobStatus',
          'JobStatusInput',
          {
            requestId: id(),
            jobId: cancelled.id,
            expectedVersion: cancelled.version,
            status: 'closed',
            cancelOpenVisits: true,
          },
          jobFields,
        );
        for (const billingContact of [contact, otherContact]) {
          const result = await graph('mutation($i:NoticePreference!){configureContactNotices(input:$i)}', {
            i: { commandId: id(), clientId: client, contactId: billingContact, purpose: 'receipt', allowed: billingContact === contact },
          });
          assert.equal(result.configureContactNotices, true);
        }
        const drains = [];
        for (let wave = 0; wave < 5; wave++)
          drains.push(
            ...(await Promise.all([
              drainRecurringBilling(worker, t, resumed),
              drainRecurringBilling(worker, t, resumed),
            ])),
          );
        assert.equal(drains.filter((r) => r.issuance === 'issued').length, 3);
        assert.equal(drains.filter((r) => r.issuance === 'held').length, 1);
        while (await drainInvoiceCallback(worker, t, origin)) {}
        const s = await admin.query(
          `SELECT c.job_id,c.cycle_on::text cycle,i.issued_on::text issued,i.state,
            invoice_unallocated(c.tenant_id,c.invoice_id)::text due,
            EXISTS(SELECT FROM journal_entries j WHERE (j.tenant_id,j.id)=(i.tenant_id,i.issue_entry_id) AND j.posted
              AND j.effective_on=c.cycle_on AND 0=(SELECT sum(l.debit_minor-l.credit_minor) FROM journal_lines l
              WHERE (l.tenant_id,l.entry_id)=(j.tenant_id,j.id))) AS issued_balanced,
            (SELECT count(*)::int FROM recurring_charge_dispatch d WHERE (d.tenant_id,d.cycle_id)=(c.tenant_id,c.id)) attempts,
            (SELECT count(*)::int FROM payment_allocations a JOIN payments p ON (p.tenant_id,p.id)=(a.tenant_id,a.payment_id)
              JOIN payment_receipts r ON (r.tenant_id,r.payment_id)=(p.tenant_id,p.id)
              JOIN journal_entries j ON (j.tenant_id,j.id)=(p.tenant_id,p.posted_entry_id)
              WHERE (a.tenant_id,a.invoice_id)=(c.tenant_id,i.id) AND p.principal_minor=12000 AND j.posted
              AND 0=(SELECT sum(l.debit_minor-l.credit_minor) FROM journal_lines l WHERE (l.tenant_id,l.entry_id)=(j.tenant_id,j.id))) receipts
            FROM recurring_invoice_cycles c JOIN invoices i ON(i.tenant_id,i.id)=(c.tenant_id,c.invoice_id)
            WHERE c.tenant_id=$1 AND c.job_id=ANY($2::uuid[]) ORDER BY c.cycle_on`,
          [t, [active.id, withdrawn.id, cancelled.id]],
        );
        const days = ['2028-01-31', '2028-02-29', '2028-03-31'];
        assert.deepEqual(
          s.rows,
          days.map((cycle) => ({
            job_id: active.id,
            cycle,
            issued: cycle,
            issued_balanced: true,
            state: 'paid',
            due: '0',
            attempts: 1,
            receipts: 1,
          })),
        );
        const staffHistory = await graph(
          'query($j:ID!){recurringBillingStatus(jobId:$j){cycles{invoiceId cycleOn outstandingMinor}}}',
          { j: active.id },
        );
        const cycles: { invoiceId: string; cycleOn: string; outstandingMinor: string }[] =
          staffHistory.recurringBillingStatus.cycles;
        assert.deepEqual(cycles.map((c) => c.cycleOn), [...days].reverse());
        assert.equal(new Set(cycles.map((c) => c.invoiceId)).size, days.length);
        const expectedFiles = new Map<string, Buffer>();
        for (const cycle of cycles) {
          for (const token of [hub, foreign]) {
            const doc = await rest('/hub/documents/invoice/' + cycle.invoiceId, undefined, token);
            assert.deepEqual(
              [doc.id, doc.issuedOn, doc.status, doc.totalMinor, doc.outstandingMinor],
              [cycle.invoiceId, cycle.cycleOn, 'paid', '12000', '0'],
            );
          }
          const receipt = await admin.query<{ id: string }>(
            `SELECT r.id FROM payment_allocations a JOIN payment_receipts r
               ON (r.tenant_id,r.payment_id)=(a.tenant_id,a.payment_id)
             WHERE a.tenant_id=$1 AND a.invoice_id=$2 AND r.refund_id IS NULL`,
            [t, cycle.invoiceId],
          );
          assert.equal(receipt.rowCount, 1);
          const receiptPath = '/hub/documents/receipt/' + receipt.rows[0].id;
          const summary = await rest(receiptPath, undefined, hub);
          assert.equal(summary.totalMinor, '12000');
          const file = await api.inject({
            method: 'GET', url: receiptPath + '/pdf', headers: { authorization: 'Bearer ' + hub },
          });
          assert.equal(file.statusCode, 200);
          assert.equal(file.rawPayload.subarray(0, 5).toString(), '%PDF-');
          expectedFiles.set(summary.number + '.pdf', file.rawPayload);
        }
        assert.equal(expectedFiles.size, days.length);
        await drainServiceNotices(worker, t);
        await drainServiceNotices(worker, t);
        const mail = await admin.query<{
          contact_id: string; recipient: string; attachments: { filename: string; content: string }[];
        }>(
          `SELECT contact_id,recipient,attachments FROM fsm_hub_mail.local_mailbox
           WHERE tenant_id=$1 AND subject LIKE '%Payment receipt'`, [t],
        );
        assert.equal(mail.rowCount, days.length);
        for (const message of mail.rows) {
          assert.equal(message.contact_id, contact);
          assert.equal(message.recipient, contact + '@example.test');
          assert.equal(message.attachments.length, 1);
          const [attachment] = message.attachments;
          assert.deepEqual(Buffer.from(attachment.content, 'base64'), expectedFiles.get(attachment.filename));
          expectedFiles.delete(attachment.filename);
        }
        assert.equal(expectedFiles.size, 0);
        const read = (j: string) =>
          graph('query($j:ID!){job(id:$j){' + jobFields + '}}', { j }).then((r) => r.job);
        assert.deepEqual((await read(active.id)).visits, active.visits);
        assert.equal((await read(active.id)).billing.nextBillAt, '2028-04-30T04:00:00.000Z');
        const hold = await admin.query(
          'SELECT billing_error,next_bill_at FROM billing_schedules WHERE tenant_id=$1 AND job_id=$2 AND stopped_at IS NULL',
          [t, withdrawn.id],
        );
        assert.equal(hold.rows[0].billing_error, 'mandate');
        assert.equal(hold.rows[0].next_bill_at.toISOString(), '2028-01-31T05:00:00.000Z');
        assert.deepEqual(await drainRecurringBilling(worker, t, resumed), {
          issuance: 'idle',
          collection: 'idle',
        });
        assert.equal(await drainInvoiceCallback(worker, t, origin), false);
      },
    );
  } finally {
    await api.close();
    await Promise.all([db.end(), admin.end(), identity.end(), worker.end()]);
  }
});
