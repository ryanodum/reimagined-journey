import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { printableText } from './fixtures/pdf-text.ts';
import { Pool } from 'pg';
import {
  sendQuote,
  listQuoteDeliveries,
  type SendQuoteInput
} from '../../packages/domains/src/quote-delivery.ts';
import { documentBranding, updateDocumentBranding } from '../../packages/domains/src/quote-brand.ts';
import { withStaffContext, type ApiContext } from '../../services/api/src/staff-context.ts';
import { buildServer } from '../../services/api/src/server.ts';
import {
  drainQuoteDelivery,
  drainQuoteReceipt,
  drainSimQuoteCallback
} from '../../services/worker/src/quote-delivery.ts';
import {
  exchangeHubLink,
  hubOverview,
  hubDocument,
  readHubPdf,
  requestHubReverification,
  authorizeHubSubmission,
  withHubQuote
} from '../../packages/domains/src/client-hub.ts';
const id = randomUUID;
const t = id(),
  client = id(),
  contact = id(),
  member = id(),
  identity = id(),
  sid = id(),
  email = 'owner-' + id() + '@example.test',
  phone = '+15085550190';
describe('Issued quote delivery and follow-ups', () => {
  let app: Pool, fixture: Pool, ctx: ApiContext;
  before(async () => {
    app = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
    fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
    ctx = {
      appPool: app,
      actor: { tenantId: t, memberId: member, identityId: identity, sessionId: sid, roleKey: 'owner' },
      transport: 'authenticated_service'
    };
    await fixture.query(
      "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Pine Services','US','USD','America/New_York')",
      [t]
    );
    await fixture.query(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Grow',5,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),5000)",
      [t]
    );
    await fixture.query('INSERT INTO identities(id,email) VALUES($1,$2)', [
      identity,
      identity + '@example.test'
    ]);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Owner','owner','active')",
      [t, member, identity]
    );
    await fixture.query(
      "INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,device_ref,generation,authenticated_at,expires_at) VALUES($1,$2,$3,$4,'test',1,now(),now()+interval '1 day')",
      [t, sid, member, randomBytes(32)]
    );
    await fixture.query(
      "INSERT INTO clients(tenant_id,id,kind,display_name) VALUES($1,$2,'person','Avery')",
      [t, client]
    );
    await fixture.query(
      "INSERT INTO contacts(tenant_id,id,client_id,display_name,communication_preferences) VALUES($1,$2,$3,'Avery',$4)",
      [t, contact, client, { emailAllowed: true, smsAllowed: true }]
    );
    await fixture.query(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true),($1,$2,'phone',$4,true)",
      [t, contact, email, phone]
    );
  });
  after(async () => {
    await app.end();
    await fixture.end();
  });
  async function draft() {
    const q = id();
    await fixture.query(
      "INSERT INTO quotes(tenant_id,id,client_id,quote_number,currency,status,created_by,show_unit_price) VALUES($1,$2,$3,$4,'USD','draft',$5,false)",
      [t, q, client, 'Q-' + q.slice(0, 7), member]
    );
    await fixture.query(
      "INSERT INTO quote_lines(tenant_id,quote_id,position,name,quantity,unit_price_minor,unit_cost_minor) VALUES($1,$2,1,'Pressure test',2,4800,900)",
      [t, q]
    );
    return q;
  }
  const send = (input: SendQuoteInput) =>
    withStaffContext(ctx, true, (db, policy) => sendQuote(db, policy, input));
  async function deliverUntilIdle() {
    for (let i = 0; i < 20; i++) if (!(await drainQuoteDelivery(fixture, t))) return;
    assert.fail('Unexpected outstanding quotes');
  }
  it('seals the issued version, sends a branded PDF once, rechecks reminder consent, and discloses only the recipient quote', async () => {
    const old = await withStaffContext(ctx, false, documentBranding);
    const inputs = {
      ...old,
      expectedRevision: old.revision,
      terminology: 'Estimate' as const,
      layout: 'envelope' as const,
      usePortalLogo: false,
      logoBase64:
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWMQa08AAAG0AP5n1vXtAAAAAElFTkSuQmCC',
      headerColor: '#247450',
      standardTerms: 'Net 20 days',
      footer: 'Licensed contractor'
    };
    await withStaffContext(ctx, true, (db, p) => updateDocumentBranding(db, p, inputs));
    const quote = await draft(),
      unrelated = await draft();
    const property = id(),
      otherProperty = id(),
      otherContact = id();
    await fixture.query(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,region,postal_code,country_code) VALUES($1,$2,$3,'17 Garden Road','Boston','MA','02110','US'),($1,$4,$3,'80 Private Road','Lynn','MA','01902','US')",
      [t, property, client, otherProperty]
    );
    await fixture.query('UPDATE quotes SET property_id=$2 WHERE id=$1', [quote, property]);
    await fixture.query(
      "INSERT INTO contacts(tenant_id,id,client_id,display_name) VALUES($1,$2,$3,'Separate property')",
      [t, otherContact, client]
    );
    await fixture.query(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email','private@example.test',true)",
      [t, otherContact]
    );
    await fixture.query(
      'INSERT INTO property_contacts(tenant_id,client_id,contact_id,property_id) VALUES($1,$2,$3,$4)',
      [t, client, otherContact, otherProperty]
    );
    const input: SendQuoteInput = {
      quoteId: quote,
      expectedRevision: 1,
      contactId: contact,
      channel: 'email',
      includePdf: true,
      attachmentIds: [],
      commandId: id(),
      reminderDays: [1, 3],
      internalReminderDays: [1]
    };
    await assert.rejects(send({ ...input, reminderDays: [1, 2, 3] }));
    await assert.rejects(send({ ...input, reminderDays: [91] }));
    await assert.rejects(send({ ...input, contactId: otherContact, commandId: id() }));
    const d = await send(input);
    assert.equal(d.status, 'queued');
    assert.deepEqual(await send(input), d);
    const secondStaff = {
      identityId: id(),
      sessionId: id(),
      memberId: id(),
      roleKey: 'admin' as const,
      tenantId: t
    };
    await fixture.query('INSERT INTO identities(id,email) VALUES($1,$2)', [
      secondStaff.identityId,
      secondStaff.identityId + '@example.test'
    ]);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Ren','admin','active')",
      [t, secondStaff.memberId, secondStaff.identityId]
    );
    await fixture.query(
      "INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,device_ref,generation,authenticated_at,expires_at) VALUES($1,$2,$3,$4,'test',1,now(),now()+interval '1 day')",
      [t, secondStaff.sessionId, secondStaff.memberId, randomBytes(32)]
    );
    await assert.rejects(
      withStaffContext({ ...ctx, actor: secondStaff }, true, (db, policy) => sendQuote(db, policy, input)),
      (e) => (e as { code?: string }).code === 'CONFLICT'
    );
    await assert.rejects(
      send({ ...input, reminderDays: [6] }),
      (e) => (e as { code: string }).code === 'CONFLICT'
    );
    const hidden = await fixture.query('SELECT sent_at FROM quote_deliveries WHERE id=$1', [d.id]);
    assert.equal(hidden.rows[0].sent_at, null);
    await deliverUntilIdle();
    const records = await withStaffContext(ctx, false, (db, p) => listQuoteDeliveries(db, p, quote));
    assert.equal(records[0].status, 'sent');
    const mailbox = (
      await fixture.query(
        'SELECT m.* FROM quote_delivery_sim_mailbox m JOIN quote_message_queue z ON (z.tenant_id,z.id)=(m.tenant_id,m.id) WHERE z.delivery_id=$1',
        [d.id]
      )
    ).rows;
    assert.equal(mailbox.length, 1);
    assert.equal(mailbox[0].channel, 'email');
    assert.equal(mailbox[0].recipient, email);
    assert.match(mailbox[0].subject, /Estimate/);
    assert.equal(mailbox[0].files[0].mime, 'application/pdf');
    const link = new URL(mailbox[0].body.split('\n').at(-1));
    assert.equal(link.searchParams.get('document'), quote);
    const token = new URLSearchParams(link.hash.slice(1)).get('verify')!;
    const session = (await exchangeHubLink(app, token)).sessionToken;
    assert.equal((await hubDocument(app, session, 'quote', quote)).totalMinor, '9600');
    const identities = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL }),
      api = await buildServer({ appPool: app, identityPool: identities });
    try {
      const server = await api.listen({ port: 0, host: '127.0.0.1' });
      const bad = await api.inject({
        method: 'POST',
        url: '/webhooks/quotes/simulator/' + t + '/' + mailbox[0].id,
        headers: { 'x-fsm-simulator-signature': 'wrong' }
      });
      assert.equal(bad.statusCode, 403);
      assert(await drainSimQuoteCallback(fixture, t, server));
      assert(await drainQuoteReceipt(fixture, t));
      assert.equal(await drainQuoteReceipt(fixture, t), false);
      assert.equal(
        (
          await fixture.query('SELECT last_provider_status FROM quote_message_queue WHERE id=$1', [
            mailbox[0].id
          ])
        ).rows[0].last_provider_status,
        'delivered'
      );
      const headers = { authorization: 'Bearer ' + session };
      const summary = await api.inject({ url: '/hub/overview', headers });
      assert.equal(summary.statusCode, 200);
      assert.equal(summary.json().sharedQuoteId, quote);
      assert.equal(summary.json().walletAvailable, false);
      const scopedLogo = await api.inject({ url: '/hub/quotes/' + quote + '/logo', headers });
      assert.equal(scopedLogo.statusCode, 200, scopedLogo.body.slice(0, 150));
      assert.equal(scopedLogo.headers['content-type'], 'image/png');
      assert.equal(scopedLogo.rawPayload.readUInt32BE(16), 1);
      assert.equal(
        (await api.inject({ url: '/hub/quotes/' + unrelated + '/logo', headers })).statusCode,
        404
      );
    } finally {
      await api.close();
      await identities.end();
    }
    await fixture.query(
      "UPDATE properties SET address_line='Revised after send' WHERE tenant_id=$1 AND id=$2",
      [t, property]
    );
    const pdf = await readHubPdf(app, session, 'quote', quote);
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    const printed = printableText(pdf);
    for (const text of [
      'Estimate',
      'Pressure test',
      'Quantity 2',
      'Line total USD 96.00',
      'Net 20 days',
      'Licensed contractor',
      'Total   USD 96.00'
    ])
      assert(printed.includes(text), printed);
    assert(printed.includes('17 Garden Road'));
    assert(!printed.includes('Revised after send'));
    assert(!printed.includes('80 Private Road'));
    assert(!printed.includes('Unit price'));
    assert(!printed.includes('900'));
    assert.deepEqual((await hubOverview(app, session)).properties, []);
    await assert.rejects(hubDocument(app, session, 'quote', unrelated));
    await assert.rejects(authorizeHubSubmission(app, session));
    assert.equal(await withHubQuote(app, session, quote, 'FIN-009', async (_db, c) => c.contactId), contact);
    await assert.rejects(exchangeHubLink(app, token));
    const frozen = (
      await fixture.query('SELECT render_input FROM quote_revisions WHERE quote_id=$1', [quote])
    ).rows[0].render_input;
    assert.equal(frozen.terms, 'Net 20 days');
    assert.equal(frozen.showUnitPrice, false);
    assert.equal(frozen.brand.terminology, 'Estimate');
    assert(!JSON.stringify(frozen).includes('unitCostMinor'));
    const reminders = await fixture.query(
      'SELECT kind,delay_days FROM quote_reminders WHERE delivery_id=$1 ORDER BY kind,delay_days',
      [d.id]
    );
    assert.deepEqual(reminders.rows, [
      { kind: 'client', delay_days: 1 },
      { kind: 'client', delay_days: 3 },
      { kind: 'internal', delay_days: 1 }
    ]);
    await fixture.query(
      "UPDATE quote_message_queue z SET due_at=now()-interval '1 minute' FROM quote_reminders r WHERE r.id=z.reminder_id AND z.delivery_id=$1 AND r.delay_days=1",
      [d.id]
    );
    await deliverUntilIdle();
    assert.equal(
      (await fixture.query('SELECT count(*)::int n FROM quote_delivery_sim_mailbox WHERE tenant_id=$1', [t]))
        .rows[0].n,
      2
    );
    assert.equal(
      (
        await fixture.query(
          "SELECT count(*)::int n FROM schedule_items WHERE tenant_id=$1 AND kind='reminder'",
          [t]
        )
      ).rows[0].n,
      1
    );
    await fixture.query(
      'UPDATE contacts SET communication_preferences=communication_preferences||\'{"emailAllowed":false}\'::jsonb WHERE id=$1',
      [contact]
    );
    await fixture.query(
      "UPDATE quote_message_queue SET due_at=now() WHERE delivery_id=$1 AND state='pending'",
      [d.id]
    );
    await deliverUntilIdle();
    assert.equal(
      (
        await fixture.query(
          "SELECT state FROM quote_reminders WHERE delivery_id=$1 AND kind='client' AND delay_days=3",
          [d.id]
        )
      ).rows[0].state,
      'skipped'
    );
  });
  it('keeps each delivered price visibility flag after later staff edits', async () => {
    await fixture.query(
      'UPDATE contacts SET communication_preferences=communication_preferences||\'{"emailAllowed":true}\'::jsonb WHERE id=$1',
      [contact]
    );
    const q = await draft();
    await fixture.query(
      'UPDATE quotes SET show_total=false,show_quantity=false,show_unit_price=false,show_line_total=false WHERE id=$1',
      [q]
    );
    const delivery = await send({
      quoteId: q,
      expectedRevision: 1,
      contactId: contact,
      commandId: id(),
      channel: 'email',
      includePdf: true
    });
    await deliverUntilIdle();
    await fixture.query(
      'UPDATE quotes SET revision=2,show_total=true,show_quantity=true,show_unit_price=true,show_line_total=true WHERE id=$1',
      [q]
    );
    const message = (
      await fixture.query(
        'SELECT m.body FROM quote_delivery_sim_mailbox m JOIN quote_message_queue z ON z.id=m.id WHERE z.delivery_id=$1',
        [delivery.id]
      )
    ).rows[0];
    const url = new URL(message.body.split('\n').at(-1));
    const token = (await exchangeHubLink(app, new URLSearchParams(url.hash.slice(1)).get('verify')!))
      .sessionToken;
    assert.equal((await hubDocument(app, token, 'quote', q)).totalMinor, null);
    const tagged = printableText(await readHubPdf(app, token, 'quote', q));
    assert(tagged.includes('Pressure test'));
    for (const hidden of ['Quantity ', 'Unit price ', 'Line total ', 'Total   ', 'USD '])
      assert(!tagged.includes(hidden), tagged);
  });
  it('sends consented SMS and suppresses opted-out or unauthorized sends before disclosing a document', async () => {
    const q = await draft();
    const input: SendQuoteInput = {
      quoteId: q,
      expectedRevision: 1,
      contactId: contact,
      commandId: id(),
      channel: 'sms',
      includePdf: false
    };
    await assert.rejects(send({ ...input, includePdf: true }));
    const d = await send(input);
    await fixture.query(
      "INSERT INTO quote_delivery_sim_rules(tenant_id,channel,recipient,remaining,outcome) VALUES($1,'sms',$2,1,'retryable')",
      [t, phone]
    );
    await drainQuoteDelivery(fixture, t);
    assert.equal(
      (await fixture.query('SELECT state FROM quote_message_queue WHERE delivery_id=$1', [d.id])).rows[0]
        .state,
      'retry'
    );
    await fixture.query('UPDATE quote_message_queue SET due_at=now() WHERE delivery_id=$1', [d.id]);
    await deliverUntilIdle();
    const sms = (
      await fixture.query(
        "SELECT recipient,body,files FROM quote_delivery_sim_mailbox WHERE tenant_id=$1 AND channel='sms'",
        [t]
      )
    ).rows;
    assert.equal(sms.length, 1);
    assert.equal(sms[0].recipient, phone);
    assert.deepEqual(sms[0].files, []);
    const grant = new URL(sms[0].body.split('\n').at(-1));
    const bearer = (await exchangeHubLink(app, new URLSearchParams(grant.hash.slice(1)).get('verify')!))
      .sessionToken;
    assert.equal((await hubDocument(app, bearer, 'quote', q)).id, q);
    await fixture.query(
      "UPDATE portal_sessions SET verified_at=now()-interval '15 days',expires_at=now()-interval '1 day' WHERE tenant_id=$1 AND id=$2",
      [t, bearer.split('.')[2]]
    );
    await assert.rejects(
      hubDocument(app, bearer, 'quote', q),
      (e) => (e as { code?: string }).code === 'REVERIFY'
    );
    await Promise.all([requestHubReverification(app, bearer), requestHubReverification(app, bearer)]);
    await deliverUntilIdle();
    const refreshed = (
      await fixture.query(
        "SELECT body FROM quote_delivery_sim_mailbox WHERE tenant_id=$1 AND channel='sms' AND body LIKE 'Verify your access%' ",
        [t]
      )
    ).rows;
    assert.equal(refreshed.length, 1);
    const verification = new URL(refreshed[0].body.split('\n').at(-1));
    const restored = (
      await exchangeHubLink(app, new URLSearchParams(verification.hash.slice(1)).get('verify')!)
    ).sessionToken;
    assert.equal((await hubDocument(app, restored, 'quote', q)).id, q);
    const pending = await send({ ...input, commandId: id() });
    await fixture.query(
      "INSERT INTO channel_suppressions(tenant_id,address,channel,scope,suppressed_at,reason) VALUES($1,$2,'sms','all',now(),'STOP')",
      [t, phone]
    );
    await deliverUntilIdle();
    assert.equal(
      (await fixture.query('SELECT delivery_state FROM quote_deliveries WHERE id=$1', [pending.id])).rows[0]
        .delivery_state,
      'suppressed'
    );
    await assert.rejects(send({ ...input, commandId: id() }));
  });
  it('limits customer reminders to two per recipient and revision and reevaluates entitlement and sender permission', async () => {
    await fixture.query(
      'UPDATE contacts SET communication_preferences=communication_preferences||\'{"emailAllowed":true}\'::jsonb WHERE id=$1',
      [contact]
    );
    const q = await draft(),
      input: SendQuoteInput = {
        quoteId: q,
        expectedRevision: 1,
        contactId: contact,
        commandId: id(),
        channel: 'email',
        includePdf: false,
        reminderDays: [1, 2]
      };
    const initial = await send(input);
    await deliverUntilIdle();
    await fixture.query(
      "UPDATE quote_message_queue SET due_at=now() WHERE delivery_id=$1 AND state='pending'",
      [initial.id]
    );
    await deliverUntilIdle();
    const second = await send({ ...input, commandId: id() });
    await deliverUntilIdle();
    await fixture.query(
      "UPDATE quote_message_queue SET due_at=now() WHERE delivery_id=$1 AND state='pending'",
      [second.id]
    );
    await deliverUntilIdle();
    const counts = (
      await fixture.query(
        "SELECT r.state,count(*)::int n FROM quote_reminders r JOIN quote_deliveries d ON d.id=r.delivery_id WHERE d.quote_id=$1 AND r.kind='client' GROUP BY r.state ORDER BY r.state",
        [q]
      )
    ).rows;
    assert.deepEqual(counts, [
      { state: 'sent', n: 2 },
      { state: 'skipped', n: 2 }
    ]);
    await fixture.query(
      "UPDATE subscriptions SET plan='Core',included_seats=1,extra_seats=1,extra_seat_unit_amount=1000 WHERE tenant_id=$1",
      [t]
    );
    await assert.rejects(
      send({ ...input, commandId: id() }),
      (e) => (e as { code?: string }).code === 'FORBIDDEN'
    );
    const queued = await send({ ...input, reminderDays: [], internalReminderDays: [2], commandId: id() });
    await fixture.query(
      "INSERT INTO member_permissions(tenant_id,member_id,capability,action,effect,changed_by) VALUES($1,$2,'quotes','deliver','deny',$2)",
      [t, member]
    );
    await deliverUntilIdle();
    assert.equal(
      (await fixture.query('SELECT delivery_state FROM quote_deliveries WHERE id=$1', [queued.id])).rows[0]
        .delivery_state,
      'suppressed'
    );
  });
});
