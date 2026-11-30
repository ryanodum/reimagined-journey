import { createHmac } from 'node:crypto';
import { deliverHubMail } from '../../packages/domains/src/client-hub-mail.ts';
import { drainInvoiceNotices } from '../../services/worker/src/invoice-notices.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
test('Invoice delivery | defaults, regional original delivery, overdue worker, contact suppression and related work', async () => {
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    app = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const worker = new Pool({
    connectionString: process.env.FSM_TEST_DATABASE_URL,
    options: '-c role=fsm_worker_runtime',
  });
  const server = await buildServer({ appPool: app, identityPool: identity }),
    origin = await server.listen({ host: '127.0.0.1', port: 0 });
  try {
    const t = uuid(),
      who = uuid(),
      member = uuid(),
      client = uuid(),
      property = uuid(),
      pass = uuid() + uuid(),
      mail = who + '@fsm.test',
      date = new Date().toISOString().slice(0, 10);
    const q = (sql: string, args: unknown[]) => admin.query(sql, args);
    await q(
      "INSERT INTO tenants(id,display_name,country,currency,timezone,created_at) VALUES($1,'Silver Pine Service','US','USD','UTC',now()-interval '4 months')",
      [t]
    );
    await q('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      who,
      mail,
      await hashPassword(pass),
    ]);
    await q(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at) VALUES($1,$2,$3,'Owner','owner','active',now())",
      [t, member, who]
    );
    await q(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now()-interval '4 months',null,'[)'),6900)",
      [t]
    );
    await q(
      "INSERT INTO clients(tenant_id,id,kind,display_name,lifecycle,converted_at,created_by) VALUES($1,$2,'person','J Lee','client',now(),$3)",
      [t, client, member]
    );
    await q(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'91 Lake St','Boston','US')",
      [t, property, client]
    );
    const http = (path: string, body: unknown, auth?: string) =>
        fetch(origin + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(auth ? { authorization: 'Bearer ' + auth } : {}) },
          body: JSON.stringify(body),
        }),
      login = await (await http('/v1/session/login', { tenantId: t, email: mail, password: pass })).json();
    assert(login.accessToken, JSON.stringify(login.error ?? {}));
    const graph = async (operation: string, variables: object = {}, error = false) => {
      const res = await (
        await http('/api/graphql/2026-11-01', { query: operation, variables }, login.accessToken)
      ).json();
      if (error) {
        assert(res.errors, JSON.stringify(res));
        return;
      }
      assert.equal(res.errors, undefined, JSON.stringify(res.errors));
      return Object.values(res.data)[0] as any;
    };
    const mutation = (name: string, type: string, input: object, error = false) =>
      graph(
        'mutation($i:' + type + '!){' + name + '(input:$i)}',
        { i: { commandId: uuid(), ...input } },
        error
      );
    await q("INSERT INTO portal_settings(tenant_id,public_business_name) VALUES($1,'Silver Pine Service')", [
      t,
    ]);
    const contact = uuid(),
      contactMail = contact + '@example.test';
    await q(
      'INSERT INTO contacts(tenant_id,id,client_id,display_name,hub_access,billing_contact) VALUES($1,$2,$3,$4,true,true)',
      [t, contact, client, 'J Lee']
    );
    await q(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary,verified_at) VALUES($1,$2,'email',$3,true,now())",
      [t, contact, contactMail]
    );
    assert.equal((await http('/hub/access/request', { tenantId: t, email: contactMail })).status, 202);
    const inbox = (
      await q(
        'SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2 ORDER BY delivered_at DESC LIMIT 1',
        [t, contactMail]
      )
    ).rows[0];
    const link = /#verify=([^\s]+)/.exec(inbox.body_text)![1];
    const hub = (await (await http('/hub/access/exchange', { token: link })).json()).sessionToken;
    assert(hub);
    const term = (audience: string, term: object | null, clientId?: string) =>
      mutation('setBillingTerms', 'ConfigureBillingTermInput', { audience, term, clientId });
    await term('residential', { mode: 'net', days: 30 });
    await term('commercial', { mode: 'month_end' });
    const company = uuid();
    await q(
      "INSERT INTO clients(tenant_id,id,kind,display_name,created_by) VALUES($1,$2,'company','North shop',$3)",
      [t, company, member]
    );
    const preview = async (clientId: string, issuedOn: string) =>
      graph('query($client:ID!,$d:String!){previewInvoiceTerms(clientId:$client,issuedOn:$d)}', {
        client: clientId,
        d: issuedOn,
      });
    assert.equal((await preview(company, '2024-02-12')).dueOn, '2024-02-29');
    assert.equal((await preview(client, '2024-02-01')).dueOn, '2024-03-02');
    await term('client', { mode: 'net', days: 11 }, client);
    assert.equal((await preview(client, '2024-02-01')).dueOn, '2024-02-12');
    const line = { description: 'Inspection', quantity: '1', unitPriceMinor: '19000', taxable: false };
    const issue = (more: object) =>
      mutation('issueFinancialInvoice', 'FinancialIssue', {
        clientId: client,
        propertyId: property,
        issuedOn: date,
        currency: 'USD',
        lines: [line],
        ...more,
      });
    const frozen = await issue({ issuedOn: '2024-02-14' });
    assert.equal(frozen.dueOn, '2024-02-25');
    await term('client', null, client);
    assert.equal((await preview(client, '2024-02-01')).dueOn, '2024-03-02');
    assert.equal(
      (
        await q(
          "SELECT applied_term_label label,to_char(due_on,'YYYY-MM-DD') due FROM invoices WHERE tenant_id=$1 AND id=$2",
          [t, frozen.id]
        )
      ).rows[0].label,
      'Net 11'
    );
    const changed = await issue({ issuedOn: '2024-02-04', term: { mode: 'month_end' } });
    assert.equal(changed.dueOn, '2024-02-29');
    await q("UPDATE tenants SET timezone='America/New_York' WHERE id=$1", [t]);
    const due = (await q("SELECT ((now() AT TIME ZONE 'America/New_York')::date+2)::text due", [])).rows[0].due;
    const job = uuid();
    await q(
      "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency,created_by) VALUES($1,$2,$3,$4,1,'one_off','Roof work','active','USD',$5)",
      [t, job, client, property, member]
    );
    const inv = await issue({ dueOn: due, jobId: job }),
      related = await issue({ dueOn: due, jobId: job });
    const phoneContact = uuid(),
      phone = '+16175550198';
    await q(
      "INSERT INTO contacts(tenant_id,id,client_id,display_name,billing_contact,hub_access,communication_preferences) VALUES($1,$2,$3,'Office',true,true,$4)",
      [t, phoneContact, client, { smsAllowed: true }]
    );
    await q(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary,verified_at) VALUES($1,$2,'phone',$3,true,now())",
      [t, phoneContact, phone]
    );
    const deliver = (
      invoiceId: string,
      expectedRevision: number,
      contactId: string,
      channel: string,
      args: object = {}
    ) =>
      mutation('deliverInvoice', 'SendInvoiceInput', {
        invoiceId,
        expectedRevision,
        contactId,
        channel,
        message: 'Please review your inspection.',
        ...args,
      });
    const emailCommand = uuid(),
      email = await deliver(inv.id, inv.revision, contact, 'email', {
        commandId: emailCommand,
        includePdf: true,
      }),
      sms = await deliver(inv.id, inv.revision, phoneContact, 'sms');
    assert.equal(
      (await deliver(inv.id, inv.revision, contact, 'email', { commandId: emailCommand, includePdf: true })).id,
      email.id
    );
    await q(
      "UPDATE contact_methods SET normalized_value='+447700900123' WHERE tenant_id=$1 AND contact_id=$2",
      [t, phoneContact]
    );
    await mutation(
      'deliverInvoice',
      'SendInvoiceInput',
      { invoiceId: inv.id, expectedRevision: inv.revision, contactId: phoneContact, channel: 'sms' },
      true
    );
    await q('UPDATE contact_methods SET normalized_value=$3 WHERE tenant_id=$1 AND contact_id=$2', [
      t,
      phoneContact,
      phone,
    ]);
    const run = async (at?: Date) => {
      for (let n = 0; n < 15; n++) {
        if (!(await drainInvoiceNotices(worker, t, at))) return;
      }
      throw Error('Invoice queue did not drain.');
    };
    await run();
    const mailCopy = (
      await q('SELECT body_text,attachments FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND id=$2', [
        t,
        email.id,
      ])
    ).rows[0];
    assert.match(mailCopy.body_text, /Please review your inspection/);
    assert(mailCopy.body_text.includes('document=' + inv.id));
    assert(Buffer.from(mailCopy.attachments[0].content, 'base64').subarray(0, 5).equals(Buffer.from('%PDF-')));
    assert.equal(
      (await q('SELECT recipient FROM invoice_sms_mailbox WHERE tenant_id=$1 AND id=$2', [t, sms.id])).rows[0]
        .recipient,
      phone
    );
    const customer = await fetch(origin + '/hub/documents/invoice/' + inv.id, {
      headers: { authorization: 'Bearer ' + hub },
    });
    assert.equal(customer.status, 200);
    const configure = (a: number, b: number) =>
      mutation('scheduleOverdueReminders', 'ConfigureOverdueInput', {
        firstDays: a,
        secondDays: b,
        firstMessage: 'First reminder',
        secondMessage: 'Final reminder',
      });
    await mutation('scheduleOverdueReminders', 'ConfigureOverdueInput', { firstDays: 1, secondDays: 91 }, true);
    await configure(1, 4);
    const instant = async (n: number, clock: string) =>
      (await q("SELECT (($1::date+$2::int)+$3::time) AT TIME ZONE 'America/New_York' at", [due, n, clock]))
        .rows[0].at as Date;
    const history = () =>
      q(
        "SELECT kind,channel,state,contact_id,original_delivery_id FROM invoice_deliveries WHERE tenant_id=$1 AND invoice_id=$2 AND kind IN('overdue_1','overdue_2') ORDER BY kind,channel",
        [t, inv.id]
      );
    await run(await instant(1, '07:59'));
    assert.equal((await history()).rowCount, 0);
    await run(await instant(1, '08:00'));
    let notices = (await history()).rows;
    assert.deepEqual(
      notices.map((r) => [r.kind, r.channel, r.state, r.original_delivery_id]),
      [
        ['overdue_1', 'email', 'sent', email.id],
        ['overdue_1', 'sms', 'sent', sms.id],
      ]
    );
    await mutation('configureContactNotices', 'NoticePreference', {
      clientId: client,
      contactId: phoneContact,
      purpose: 'invoice_followup',
      allowed: false,
    });
    await run(await instant(4, '08:00'));
    notices = (await history()).rows;
    assert.deepEqual(
      notices.slice(2).map((r) => [r.kind, r.channel, r.state]),
      [
        ['overdue_2', 'email', 'sent'],
        ['overdue_2', 'sms', 'suppressed'],
      ]
    );
    await run(await instant(90, '20:00'));
    assert.equal((await history()).rowCount, 4);
    const paid = await issue({ dueOn: due });
    await deliver(paid.id, paid.revision, contact, 'email');
    await run();
    await mutation('recordFinancialPayment', 'FinancialRecordPayment', {
      invoiceId: paid.id,
      amountMinor: '19000',
      method: 'cash',
      receivedOn: date,
    });
    await run(await instant(1, '08:00'));
    assert.equal(
      (
        await q(
          "SELECT FROM invoice_deliveries WHERE tenant_id=$1 AND invoice_id=$2 AND kind LIKE 'overdue_%'",
          [t, paid.id]
        )
      ).rowCount,
      0
    );

    const guarded = await issue({ dueOn: due });
    const secureMail = await deliver(guarded.id, guarded.revision, contact, 'email');
    const savedEnv = { ...process.env };
    try {
      Object.assign(process.env, {
        FSM_HUB_MAIL_MODE: 'production',
        FSM_HUB_MAIL_KEY: Buffer.alloc(32, 2).toString('hex'),
        RESEND_API_KEY: 'fixture',
        FSM_HUB_FROM_EMAIL: 'Billing <billing@example.test>',
      });
      await run();
      await q(
        "UPDATE contacts SET communication_preferences=coalesce(communication_preferences,'{}')||'{\"emailAllowed\":false}'::jsonb WHERE tenant_id=$1 AND id=$2",
        [t, contact]
      );
      assert(await deliverHubMail(admin, t));
      assert.equal(
        (await q('SELECT state FROM invoice_deliveries WHERE tenant_id=$1 AND id=$2', [t, secureMail.id]))
          .rows[0].state,
        'suppressed'
      );
      await q(
        "UPDATE contacts SET communication_preferences=communication_preferences-'emailAllowed' WHERE tenant_id=$1 AND id=$2",
        [t, contact]
      );
    } finally {
      for (const name of ['FSM_HUB_MAIL_MODE', 'FSM_HUB_MAIL_KEY', 'RESEND_API_KEY', 'FSM_HUB_FROM_EMAIL']) {
        if (savedEnv[name] === undefined) delete process.env[name];
        else process.env[name] = savedEnv[name];
      }
    }
    const uncertain = await deliver(guarded.id, guarded.revision, phoneContact, 'sms');
    await q(
      "INSERT INTO quote_delivery_sim_rules(tenant_id,channel,recipient,remaining,outcome)VALUES($1,'sms',$2,1,'uncertain')",
      [t, phone]
    );
    await run();
    assert.equal(
      (await q('SELECT phase FROM invoice_notice_dispatch WHERE tenant_id=$1 AND id=$2', [t, uncertain.id]))
        .rows[0].phase,
      'unknown'
    );
    const callback = '/webhooks/invoice-notices/twilio/' + t + '/' + uncertain.id,
      account = 'AC' + '2'.repeat(32),
      secret = 'local-fixture-signing-key';
    try {
      Object.assign(process.env, {
        FSM_QUOTE_MESSAGES_MODE: 'production',
        FSM_QUOTE_WEBHOOK_ORIGIN: 'https://provider.fixture.test',
        FSM_QUOTE_MESSAGING_ACCOUNTS: JSON.stringify({
          [t]: { smsFrom: '+16175550121', twilioAccountSid: account, twilioAuthToken: secret },
        }),
      });
      const values = new URLSearchParams({
        AccountSid: account,
        MessageStatus: 'delivered',
        MessageSid: 'SM' + '5'.repeat(32),
        To: phone,
      });
      const signed =
        'https://provider.fixture.test' +
        callback +
        [...values.keys()]
          .sort()
          .map((k) => k + values.get(k))
          .join('');
      const call = (signature: string) =>
        fetch(origin + callback, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': signature },
          body: values,
        });
      assert.equal((await call('unverified')).status, 403);
      const sig = createHmac('sha1', secret).update(signed).digest('base64');
      assert.equal((await call(sig)).status, 204);
      assert.equal((await call(sig)).status, 204);
      assert.equal(
        (await q('SELECT state FROM invoice_deliveries WHERE tenant_id=$1 AND id=$2', [t, uncertain.id]))
          .rows[0].state,
        'sent'
      );
    } finally {
      for (const name of [
        'FSM_QUOTE_MESSAGES_MODE',
        'FSM_QUOTE_WEBHOOK_ORIGIN',
        'FSM_QUOTE_MESSAGING_ACCOUNTS',
      ]) {
        if (savedEnv[name] === undefined) delete process.env[name];
        else process.env[name] = savedEnv[name];
      }
    }
    const bytes = Buffer.from('Roof warranty document.');
    const up = await fetch(origin + '/v1/invoices/' + inv.id + '/files?caption=Roof%20warranty', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + login.accessToken,
        'content-type': 'application/octet-stream',
        'x-command-id': uuid(),
        'x-field-filename': 'warranty.txt',
        'x-field-mime': 'text/plain',
      },
      body: bytes,
    });
    assert.equal(up.status, 201, await up.clone().text());

    const workUpload = await fetch(origin + '/v1/field-records/job/' + job + '/assets', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + login.accessToken,
        'content-type': 'application/octet-stream',
        'x-command-id': uuid(),
        'x-field-filename': 'site-plan.txt',
        'x-field-mime': 'text/plain',
      },
      body: Buffer.from('Job site plan'),
    });
    assert.equal(workUpload.status, 201, await workUpload.clone().text());
    const workFile = await workUpload.json();
    await graph('mutation($i:WorkNoteInput!){appendFieldNote(input:$i){id}}', {
      i: {
        commandId: uuid(),
        parent: { kind: 'job', id: job },
        body: 'Job photographs and plan.',
        assetIds: [workFile.id],
      },
    });
    const quote = uuid();
    await q(
      "INSERT INTO quotes(tenant_id,id,client_id,property_id,created_by,quote_number,currency,status) VALUES($1,$2,$3,$4,$5,'Q-MEDIA','USD','draft')",
      [t, quote, client, property, member]
    );
    await q('UPDATE jobs SET quote_id=$3 WHERE tenant_id=$1 AND id=$2', [t, job, quote]);
    const picture = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAABYAAAAUCAIAAAAGHlpnAAAAHklEQVR4nGMsCNZkoAwwUah/1IhRI0aNGDViyBkBAD/2ARRddyZKAAAAAElFTkSuQmCC',
      'base64'
    );
    const quoteUpload = await fetch(origin + '/v1/quotes/' + quote + '/media/line', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + login.accessToken,
        'content-type': 'image/png',
        'x-file-name': 'porch.png',
        'idempotency-key': uuid(),
      },
      body: new Uint8Array(picture),
    });
    assert.equal(quoteUpload.status, 201, await quoteUpload.clone().text());
    const published = await up.json(),
      view = (commandId: string) =>
        mutation('openInvoiceMediaEditor', 'InvoiceEditViewInput', { invoiceId: related.id, commandId });
    const same = uuid();
    let open = await view(same);
    assert(open.autoOpen);
    assert.deepEqual(
      new Set(open.suggestions.map((e: { source: string }) => e.source)),
      new Set(['invoice', 'job', 'quote'])
    );
    assert.equal(open.published.length, 0);
    assert((await view(same)).autoOpen);
    assert((await view(uuid())).autoOpen);
    assert((await view(uuid())).autoOpen);
    open = await view(uuid());
    assert.equal(open.autoOpen, false);
    assert(open.suggestions.some((s: { originKey: string }) => s.originKey === 'invoice:' + published.id));
    const picked = open.suggestions.find((a: { source: string }) => a.source === 'invoice'),
      copy = await mutation('publishInvoiceAttachment', 'InvoicePublishFileInput', {
        invoiceId: related.id,
        assetId: picked.id,
        originKey: picked.originKey,
      });
    const recovered = await fetch(origin + '/hub/invoices/' + related.id + '/files/' + copy.id, {
      headers: { authorization: 'Bearer ' + hub },
    });
    assert.deepEqual(Buffer.from(await recovered.arrayBuffer()), bytes);
    await mutation(
      'publishInvoiceAttachment',
      'InvoicePublishFileInput',
      { invoiceId: changed.id, assetId: picked.id, originKey: picked.originKey },
      true
    );
    await q("UPDATE subscriptions SET plan='Grow',included_seats=5 WHERE tenant_id=$1", [t]);
    open = await view(uuid());
    assert.equal(open.canSuggest, false);
    assert.equal(open.suggestions.length, 0);
  } finally {
    await server.close();
    await Promise.all([admin.end(), app.end(), identity.end(), worker.end()]);
  }
});
