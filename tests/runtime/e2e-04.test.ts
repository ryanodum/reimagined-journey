import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { drainMandateSms, drainMandateSmsCallback } from '../../packages/domains/src/recurring-sms.ts';
import { drainRecurringBilling } from '../../packages/domains/src/recurring-billing-worker.ts';
import { drainInvoiceCallback } from '../../services/worker/src/invoice-callbacks.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';
test('E2E-04 | Independent visits and monthly invoices, customer mandate, declined charge, replacement retry, duplicate settlement and contract cancellation', async () => {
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
    await rest('/hub/wallet/default', { methodId: replacement, commandId: id(), replaceAutopay: true }, hub);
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
  } finally {
    await api.close();
    await Promise.all([db.end(), admin.end(), identity.end(), worker.end()]);
  }
});
