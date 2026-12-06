import assert from 'node:assert/strict';
import { it } from 'node:test';
import { randomUUID, randomInt, randomBytes, createHash, createHmac } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { withStaffContext, type ApiContext } from '../../services/api/src/staff-context.ts';
import type { QuoteMessenger } from '../../packages/connectors/src/quote-messenger.ts';
import { drainCampaignSteps } from '../../services/worker/src/campaign-steps.ts';
import { drainRetention, SimulatedRetentionMessenger } from '../../services/worker/src/retention.ts';
import { createJob, setJobStatus } from '../../packages/domains/src/jobs.ts';
import { issueInvoiceDocument, readInvoiceMoney } from '../../packages/domains/src/financial-invoices.ts';
import { financialViewer, staffIssueInvoice } from '../../packages/domains/src/financial-staff.ts';
import { applyReferral, removeReferral } from '../../packages/domains/src/retention-rewards.ts';
import {
  publishIntakeForm,
  submitIntake,
  reviewIntakeRequest,
  convertIntakeRequest
} from '../../packages/domains/src/intake.ts';
import { currentReferralForm } from '../../packages/domains/src/referrals.ts';
import type { FieldRecordContext } from '../../packages/domains/src/field-records-access.ts';
const id = randomUUID;
it('E2E-10 · closed work drives bounded reviews, approved campaigns produce last-touch attribution and one indivisible referral credit per invoice', async () => {
  const t = id(),
    m = id(),
    identity = id(),
    session = id(),
    token = 'fs1.' + t + '.' + randomBytes(32).toString('base64url'),
    fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    app = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    auth = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL }),
    worker = new Pool({
      connectionString: process.env.FSM_WORKER_DATABASE_URL ?? process.env.FSM_TEST_DATABASE_URL
    });
  const server = await buildServer({ appPool: app, identityPool: auth });
  const origin = await server.listen({ host: '127.0.0.1', port: 0 }),
    ctx: ApiContext = {
      appPool: app,
      transport: 'authenticated_service',
      actor: { tenantId: t, memberId: m, roleKey: 'owner', identityId: identity, sessionId: session }
    };
  const base = Date.parse('2027-02-01T10:00:00Z'),
    time = (days: number) => new Date(base + days * 86400000).toISOString(),
    day = (days: number) => time(days).slice(0, 10);
  async function advance(days: number) {
    await fixture.query(
      'INSERT INTO retention_sim_clock(tenant_id,as_of) VALUES($1,$2) ON CONFLICT(tenant_id) DO UPDATE SET as_of=excluded.as_of',
      [t, time(days)]
    );
  }
  function tx<T>(fn: (db: PoolClient, c: FieldRecordContext) => Promise<T>, write = true) {
    return withStaffContext(ctx, write, (db, p) =>
      fn(db, { actor: ctx.actor, policy: { ...p, transaction: db } })
    );
  }
  async function gql<T>(query: string, variables: object) {
    const result = await server.inject({
      method: 'POST',
      url: '/api/graphql/2026-11-01',
      headers: { authorization: 'Bearer ' + token },
      payload: { query, variables }
    });
    assert.equal(result.statusCode, 200, result.body);
    const body = result.json();
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data as T;
  }
  const mut = (name: string, type: string, input: object) =>
    gql<Record<string, { id: string; revision?: number; count?: number }>>(
      'mutation($i:' + type + '!){' + name + '(input:$i){id revision count}}',
      { i: { commandId: id(), ...input } }
    ).then((r) => r[name]);
  async function drain(post?: typeof fetch) {
    for (let n = 0; n < 80; n++) {
      if (!(await drainRetention(worker, t, { apiOrigin: origin, post }))) return;
    }
    assert.fail('Retention queue did not become idle.');
  }
  async function customer(name: string, city: string) {
    const client = id(),
      contact = id(),
      property = id(),
      email = client + '@example.test';
    await fixture.query(
      "INSERT INTO clients(tenant_id,id,kind,display_name,created_by) VALUES($1,$2,'person',$3,$4)",
      [t, client, name, m]
    );
    await fixture.query('INSERT INTO contacts(tenant_id,id,client_id,display_name) VALUES($1,$2,$3,$4)', [
      t,
      contact,
      client,
      name
    ]);
    await fixture.query(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)",
      [t, contact, email]
    );
    await fixture.query(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'12 Main Street',$4,'US')",
      [t, property, client, city]
    );
    return { client, contact, property, email };
  }
  async function makeJob(person: { client: string; property: string }, title: string, at?: number) {
    return tx((db, c) =>
      createJob(db, c, {
        requestId: id(),
        clientId: person.client,
        propertyId: person.property,
        title,
        kind: 'one_off',
        visits: at == null ? [] : [{ day: day(at), tzid: 'UTC', durationMinutes: 45, memberIds: [m] }]
      })
    );
  }
  async function closeJob(j: string) {
    const version = (await fixture.query('SELECT version FROM jobs WHERE tenant_id=$1 AND id=$2', [t, j]))
      .rows[0].version;
    await tx((db, c) =>
      setJobStatus(db, c, {
        jobId: j,
        requestId: id(),
        expectedVersion: Number(version),
        status: 'closed',
        cancelOpenVisits: true
      })
    );
  }
  async function issue(
    person: { client: string; property: string },
    amount: string,
    at: number,
    job?: string
  ) {
    return tx((db) =>
      issueInvoiceDocument(db, {
        tenantId: t,
        clientId: person.client,
        propertyId: person.property,
        memberId: m,
        sourceKey: id(),
        issuedOn: day(at),
        dueOn: day(at + 30),
        currency: 'USD',
        jobId: job,
        publish: false,
        lines: [{ description: 'Service', unitPriceMinor: amount, quantity: '1', taxable: false }]
      })
    );
  }
  try {
    await fixture.query(
      "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Retention workspace','US','USD','UTC')",
      [t]
    );
    await fixture.query(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Core',1,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),4000)",
      [t]
    );
    await fixture.query(
      "INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount) VALUES($1,'marketing_suite',tstzrange(now()-interval '1 day',NULL,'[)'),9900)",
      [t]
    );
    await fixture.query('INSERT INTO identities(id,email) VALUES($1,$2)', [
      identity,
      'owner-' + t + '@example.test'
    ]);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,state,role_key) VALUES($1,$2,$3,'Owner','active','owner')",
      [t, m, identity]
    );
    await fixture.query(
      "INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,access_digest,device_ref,generation,authenticated_at,expires_at) VALUES($1,$2,$3,gen_random_bytes(32),$4,'retention',1,now(),now()+interval '1 day')",
      [t, session, m, createHash('sha256').update(token).digest()]
    );
    await advance(-5);
    const referrer = await customer('Referrer', 'Newton'),
      past = await customer('Prior referral', 'Newton'),
      recipient = await customer('Subscriber', 'Boston'),
      declined = await customer('Unsubscribed', 'Boston'),
      wrongCity = await customer('Other town', 'Concord');
    await mut('configureReferralRewards', 'RetentionRewardInput', {
      rewardKind: 'fixed',
      rewardMinor: '2000',
      autoApply: false,
      enabled: true
    });
    await mut('linkReferrer', 'ReferrerInput', { clientId: past.client, referrerId: referrer.client });
    const prior = await makeJob(past, 'First referral');
    await closeJob(prior.id);
    await drain();
    assert.equal(
      (
        await fixture.query('SELECT FROM referral_credits WHERE tenant_id=$1 AND referrer_id=$2', [
          t,
          referrer.client
        ])
      ).rowCount,
      1
    );
    await advance(-5);
    const historical = await customer('Historical reviews', 'Newton');
    for (const age of [-400, -40]) {
      await advance(age);
      await closeJob((await makeJob(historical, 'Past work')).id);
    }
    await advance(-5);
    const profile = await mut('connectReviewListing', 'GoogleListingInput', { locationId: 'local-main' });
    await mut('saveReviewRule', 'RetentionReviewInput', {
      event: 'job.closed',
      profileId: profile.id,
      channel: 'email',
      delayMinutes: 0,
      followupDays: [2, 5],
      message: 'Please review our work.',
      followupMessage: 'We welcome your review.',
      enabled: true
    });
    await drain();
    assert.equal(
      (
        await fixture.query('SELECT FROM review_asks WHERE tenant_id=$1 AND client_id=$2', [
          t,
          historical.client
        ])
      ).rowCount,
      0,
      'New review rules cannot send retrospective asks.'
    );

    const tag = id();
    await fixture.query("INSERT INTO client_tags(tenant_id,id,label) VALUES($1,$2,'Lawn care')", [t, tag]);
    for (const person of [recipient, declined, wrongCity]) {
      await fixture.query('INSERT INTO client_tag_assignments(tenant_id,client_id,tag_id) VALUES($1,$2,$3)', [
        t,
        person.client,
        tag
      ]);
      await mut('saveMarketingContact', 'MarketingContactInput', {
        clientId: person.client,
        contactId: person.contact,
        optedIn: true,
        consentSource: 'Written newsletter request'
      });
    }
    await fixture.query(
      "INSERT INTO channel_suppressions(tenant_id,address,channel,scope,suppressed_at,reason) VALUES($1,$2,'email','marketing',$3,'Recipient unsubscribed')",
      [t, declined.email, time(0)]
    );
    const firstJob = await makeJob(recipient, 'First service');
    await closeJob(firstJob.id);
    const second = await makeJob(recipient, 'Second service');
    await closeJob(second.id);
    await drain();
    assert.equal(
      (
        await fixture.query('SELECT FROM review_asks WHERE tenant_id=$1 AND client_id=$2', [
          t,
          recipient.client
        ])
      ).rowCount,
      1
    );
    const activePhone = '+16175550124',
      stoppedPhone = '+16175550125';
    for (const [person, phone] of [
      [recipient, activePhone],
      [declined, stoppedPhone],
    ] as const) {
      await fixture.query(
        "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'phone',$3,true)",
        [t, person.contact, phone],
      );
      await fixture.query(
        `UPDATE contacts SET communication_preferences=communication_preferences || '{"smsAllowed":true,"marketingAllowed":true}'::jsonb WHERE tenant_id=$1 AND id=$2`,
        [t, person.contact],
      );
      await fixture.query("UPDATE properties SET postal_code='02110' WHERE tenant_id=$1 AND id=$2", [
        t,
        person.property,
      ]);
    }
    await fixture.query(
      "INSERT INTO channel_suppressions(tenant_id,address,channel,scope,suppressed_at,reason) VALUES($1,$2,'sms','all',$3,'STOP')",
      [t, stoppedPhone, time(-4)],
    );
    const drip = await mut('saveRetentionCampaign', 'RetentionCampaignInput', {
      expectedRevision: 0,
      name: 'Service follow-up',
      subject: 'After your visit',
      body: 'Thank you',
      filters: [{ field: 'city', op: 'is', value: 'Boston' }],
      includeIds: [recipient.client, declined.client],
      excludeIds: [],
      steps: [
        { channel: 'sms', delayDays: 0, body: 'Thanks for booking' },
        {
          channel: 'postcard',
          delayDays: 2,
          body: 'Service reminder',
          postcardTemplate: { frontHeadline: 'Service', backMessage: 'Book again' },
        },
      ],
    });
    await mut('decideRetentionCampaign', 'RetentionDecisionInput', {
      campaignId: drip.id,
      expectedRevision: 1,
      approve: true,
      scheduledAt: time(-4),
    });
    async function deliverDrip(day: number) {
      for (let minute = 0; minute < 8; minute++) {
        await advance(day + minute / 1440);
        await drainCampaignSteps(worker, t);
        await drain();
      }
    }
    await deliverDrip(-4);
    assert.equal(
      (await fixture.query('SELECT FROM postcard_orders WHERE tenant_id=$1 AND campaign_id=$2', [t, drip.id]))
        .rowCount,
      0,
    );
    assert.equal(
      (
        await fixture.query('SELECT FROM retention_mailbox WHERE tenant_id=$1 AND recipient=$2', [
          t,
          activePhone,
        ])
      ).rowCount,
      1,
    );
    await deliverDrip(-2);
    assert.deepEqual(
      (
        await fixture.query(
          'SELECT client_id,status FROM postcard_orders WHERE tenant_id=$1 AND campaign_id=$2',
          [t, drip.id],
        )
      ).rows,
      [{ client_id: recipient.client, status: 'delivered' }],
    );
    assert.equal(
      (
        await fixture.query('SELECT FROM retention_mailbox WHERE tenant_id=$1 AND recipient=$2', [
          t,
          stoppedPhone,
        ])
      ).rowCount,
      0,
    );
    await advance(0);
    const exception = await mut('saveRetentionCampaign','RetentionCampaignInput',{expectedRevision:0,name:'Exceptions',subject:'Audience preview',body:'Preview',filters:[{field:'city',op:'is',value:'Boston'}],includeIds:[wrongCity.client,declined.client],excludeIds:[recipient.client]});
    const isolated=await gql<{retentionAudience:{id:string}[]}>('query($id:ID!){retentionAudience(campaignId:$id){id}}',{id:exception.id});
    assert.deepEqual(isolated.retentionAudience.map(x=>x.id),[wrongCity.client]);
    async function campaign(n: number) {
      const draft = await mut('saveRetentionCampaign', 'RetentionCampaignInput', {
        expectedRevision: 0,
        name: 'Spring ' + n,
        subject: 'Spring service ' + n,
        body: 'Our spring visits are open.',
        filters: [
          { field: 'tag', op: 'is', value: 'Lawn care' },
          { field: 'city', op: 'is', value: 'Boston' }
        ],
        includeIds: [],
        excludeIds: []
      });
      const audience = await gql<{ retentionAudience: { id: string }[] }>(
        'query($id:ID!){retentionAudience(campaignId:$id){id email}}',
        { id: draft.id }
      );
      assert.deepEqual(
        audience.retentionAudience.map((r) => r.id),
        [recipient.client]
      );
      const approved = await mut('decideRetentionCampaign', 'RetentionDecisionInput', {
        campaignId: draft.id,
        expectedRevision: 1,
        approve: true,
        scheduledAt: time(n)
      });
      assert.equal(approved.count, 1);
      return draft.id;
    }
    const first = await campaign(0),
      last = await campaign(1);
    await drain();
    await advance(1);
    await drain(async () => new Response(null, { status:503 }));
    const mailed = await fixture.query(
      "SELECT recipient,subject FROM retention_mailbox WHERE tenant_id=$1 AND subject LIKE 'Spring service%' ORDER BY subject",
      [t]
    );
    assert.equal(mailed.rowCount, 2);
    assert.ok(mailed.rows.every((r) => r.recipient === recipient.email));
    const tracked = (
      await fixture.query(
        'SELECT d.id FROM retention_deliveries d JOIN campaign_recipients r ON(r.tenant_id,r.id)=(d.tenant_id,d.campaign_recipient_id) JOIN campaign_runs run ON(run.tenant_id,run.id)=(r.tenant_id,r.run_id) WHERE d.tenant_id=$1 AND run.campaign_id=$2',
        [t, last]
      )
    ).rows[0].id;
    const simSecret = (await fixture.query('SELECT secret FROM fsm_hub_mail.quote_link_key WHERE singleton'))
      .rows[0].secret;
    for (const event of ['failed', 'delivered', 'opened', 'opened', 'clicked', 'failed']) {
      const path = '/webhooks/retention/simulator/' + t + '/' + tracked + '/' + event,
        signed = createHmac('sha256', simSecret)
          .update('retention-callback/' + t + '/' + tracked + '/' + event)
          .digest('hex');
      assert.equal(
        (
          await server.inject({
            method: 'POST',
            url: path,
            headers: { 'x-fsm-simulator-signature': 'untrusted' }
          })
        ).statusCode,
        403
      );
      assert.equal(
        (await server.inject({ method: 'POST', url: path, headers: { 'x-fsm-simulator-signature': signed } }))
          .statusCode,
        204
      );
    }
    const metrics = await gql<{
      retentionDashboard: { campaigns: { id: string; opens: number; clicks: number; delivered: number; failures: number }[] };
    }>('query{retentionDashboard{campaigns{id opens clicks delivered failures}}}', {});
    const counted = metrics.retentionDashboard.campaigns.find((row) => row.id === last);
    assert.equal(counted?.opens, 1);
    assert.equal(counted?.clicks, 1);
    assert.equal(counted?.delivered, 1);
    assert.equal(counted?.failures, 0, 'a late failure receipt must not also count a confirmed delivery as failed');
    assert.equal((await fixture.query('SELECT state FROM retention_deliveries WHERE tenant_id=$1 AND id=$2', [t, tracked])).rows[0].state, 'delivered');
    await advance(2);
    await drain();
    await advance(5);
    await drain();
    await advance(6);
    await drain();
    assert.equal(
      (
        await fixture.query('SELECT follow_ups_sent FROM review_asks WHERE tenant_id=$1 AND client_id=$2', [
          t,
          recipient.client
        ])
      ).rows[0].follow_ups_sent,
      2
    );
    assert.equal(
      (
        await fixture.query(
          "SELECT count(*)::int n FROM retention_deliveries WHERE tenant_id=$1 AND client_id=$2 AND review_ask_id IS NOT NULL AND state='delivered'",
          [t, recipient.client]
        )
      ).rows[0].n,
      3
    );
    await fixture.query(
      "INSERT INTO portal_settings(tenant_id,public_business_name,show_referrals) VALUES($1,'Retention workspace',true)",
      [t]
    );
    const code = randomBytes(20).toString('hex');
    await fixture.query('INSERT INTO hub_referral_links(tenant_id,client_id,opaque_code) VALUES($1,$2,$3)', [
      t,
      referrer.client,
      code
    ]);
    const form = await tx((db) =>
      publishIntakeForm(db, ctx.actor, {
        commandId: id(),
        name: 'Service inquiry',
        slug: 'service-inquiry',
        bookingType: 'request',
        approvalRequired: false,
        isDefault: true,
        timezone: 'UTC',
        pages: [{ heading: 'Your property', questions: [] }],
        workWindows: [{ memberId: m, isoWeekday: 1, localStart: '08:00', localEnd: '17:00' }]
      })
    );
    const resolved = await currentReferralForm(app, t, code);
    assert.equal(resolved, form.token);
    const capture = await submitIntake(app, resolved!, {
      submissionKey: id(),
      version: form.version,
      name: 'New referral',
      email: 'lead-' + t + '@example.test',
      summary: 'Spring pruning',
      referralCode: code,
      address: { line: '11 North Ave', city: 'Boston', country: 'US', latitude: 42.36, longitude: -71.06 },
      answers: {}
    });
    const booked = await tx(async (db) => {
      await db.query("SELECT set_config('fsm.booking_as_of','2027-02-01 07:00Z',true)");
      await reviewIntakeRequest(db, ctx.actor, { requestId: capture.requestId, action: 'approve' });
      return convertIntakeRequest(db, ctx.actor, {
        requestId: capture.requestId,
        target: 'job',
        commandId: id(),
        startsAt: '2027-02-01T13:00:00Z',
        memberId: m
      });
    });
    await closeJob(booked.targetId);
    await drain();
    const rewardRows = (
      await fixture.query(
        'SELECT id,referred_id,qualifying_job_id FROM referral_credits WHERE tenant_id=$1 AND referrer_id=$2 ORDER BY earned_at,id',
        [t, referrer.client]
      )
    ).rows;
    assert.equal(rewardRows.length, 2);
    assert.equal(rewardRows[1].qualifying_job_id, booked.targetId);
    const referred = (
      await fixture.query('SELECT client_id,property_id FROM jobs WHERE tenant_id=$1 AND id=$2', [
        t,
        booked.targetId
      ])
    ).rows[0];
    await issue({ client: referred.client_id, property: referred.property_id }, '12000', 6, booked.targetId);
    await advance(30);
    const attributed = await makeJob(recipient, 'Day 29 after last receipt', 45);
    await issue(recipient, '7500', 30, attributed.id);
    await drain();
    await advance(32);
    const late = await makeJob(recipient, 'Day 31 after last receipt', 47);
    await drain();
    const lookup = async () =>
      (
        await fixture.query(
          'SELECT a.job_id,a.revenue_minor::text amount,r.campaign_id FROM campaign_attributions a JOIN campaign_recipients cr ON(cr.tenant_id,cr.id)=(a.tenant_id,a.recipient_id) JOIN campaign_runs r ON(r.tenant_id,r.id)=(cr.tenant_id,cr.run_id) WHERE a.tenant_id=$1',
          [t]
        )
      ).rows;
    assert.deepEqual(await lookup(), [{ job_id: attributed.id, amount: '7500', campaign_id: last }]);
    assert.notEqual(last, first);
    assert.notEqual(late.id, attributed.id);
    await advance(92);
    await issue(recipient, '2500', 92, attributed.id);
    await drain();
    assert.deepEqual(await lookup(), [{ job_id: attributed.id, amount: '7500', campaign_id: last }]);
    const inv = await issue(referrer, '8000', 92);
    const commands = rewardRows.map((r) => ({ commandId: id(), invoiceId: inv.id, creditId: r.id }));
    const results = await Promise.allSettled(commands.map((cmd) => tx((db, c) => applyReferral(db, c, cmd))));
    const winners = results.flatMap((v, k) => (v.status === 'fulfilled' ? [k] : []));
    assert.equal(winners.length, 1, JSON.stringify(results));
    const winner = winners[0],
      replay = await tx((db, c) => applyReferral(db, c, commands[winner]));
    assert.ok(replay);
    assert.equal((await tx((db) => readInvoiceMoney(db, t, inv.id), false)).outstandingMinor, '6000');
    const legs = (
      await fixture.query(
        'SELECT debit_minor::text debit,credit_minor::text credit FROM journal_lines WHERE tenant_id=$1 AND entry_id=$2 ORDER BY sequence',
        [t, replay.journalId]
      )
    ).rows;
    assert.deepEqual(legs, [
      { debit: '2000', credit: '0' },
      { debit: '0', credit: '2000' }
    ]);
    const dash = await gql<{
      retentionDashboard: {
        earnedCredits: number;
        referralRevenueMinor: string;
        credits: { redemptionId: string | null }[];
        attributions: { campaignId: string }[];
      };
    }>(
      'query{retentionDashboard{earnedCredits referralRevenueMinor credits{redemptionId} attributions{campaignId}}}',
      {}
    );
    assert.equal(dash.retentionDashboard.earnedCredits, 2);
    assert.equal(dash.retentionDashboard.referralRevenueMinor, '12000');
    assert.equal(dash.retentionDashboard.credits.filter((c) => c.redemptionId).length, 1);
    assert.equal(dash.retentionDashboard.attributions[0].campaignId, last);
    const removed = await tx((db, c) =>
      removeReferral(db, c, { commandId: id(), invoiceId: inv.id, redemptionId: replay.id })
    );
    assert.notEqual(removed.journalId, replay.journalId);
    assert.equal((await tx((db) => readInvoiceMoney(db, t, inv.id), false)).outstandingMinor, '8000');
    await mut('configureReferralRewards', 'RetentionRewardInput', {
      rewardKind: 'fixed',
      rewardMinor: '2000',
      autoApply: true,
      enabled: true
    });
    const next = await tx(async (db, c) =>
      staffIssueInvoice(db, await financialViewer(db, c), {
        commandId: id(),
        clientId: referrer.client,
        propertyId: referrer.property,
        issuedOn: day(92),
        dueOn: day(122),
        currency: 'USD',
        lines: [{ description: 'Referrer service', unitPriceMinor: '2000', quantity: '1', taxable: false }]
      })
    );
    assert.equal(next.state, 'paid');
    assert.equal(next.outstandingMinor, '0');
    const future=await campaign(93);
    const mailbox=(await fixture.query('SELECT body FROM retention_mailbox WHERE tenant_id=$1 AND id=$2',[t,tracked])).rows[0].body;
    const link=new URL(mailbox.match(/https?:\/\/\S+$/)[0]).pathname;
    assert.equal((await server.inject({method:'GET',url:link})).statusCode,200);
    const suppression=()=>fixture.query("SELECT FROM channel_suppressions WHERE tenant_id=$1 AND address=$2 AND scope='marketing'",[t,recipient.email]);
    assert.equal((await suppression()).rowCount,0);
    assert.equal((await server.inject({method:'POST',url:link})).statusCode,200);
    assert.equal((await suppression()).rowCount,1);
    await advance(93);await drain();
    assert.equal((await fixture.query('SELECT state FROM campaign_drafts WHERE tenant_id=$1 AND id=$2',[t,future])).rows[0].state,'complete');
    assert.equal((await fixture.query("SELECT FROM retention_mailbox WHERE tenant_id=$1 AND subject='Spring service 93'",[t])).rowCount,0);


    async function rule(delayMinutes: number, channel: 'email' | 'sms' = 'email') {
      await mut('saveReviewRule', 'RetentionReviewInput', {
        event: 'job.closed',
        profileId: profile.id,
        channel,
        delayMinutes,
        followupDays: [],
        message: 'Review this completed job.',
        followupMessage: 'Review reminder.',
        enabled: true
      });
    }
    async function asksFor(client: string) {
      return (
        await fixture.query(
          `SELECT d.id,d.state,d.attempts,a.dispatch_reserved_at,
        to_char(a.next_eligible_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS until,
        to_char(m.accepted_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS sent
        FROM review_asks a JOIN retention_deliveries d ON(d.tenant_id,d.review_ask_id)=(a.tenant_id,a.id)
        LEFT JOIN retention_mailbox m ON(m.tenant_id,m.id)=(d.tenant_id,d.id)
        WHERE a.tenant_id=$1 AND a.client_id=$2 AND d.reminder_no=0 ORDER BY a.initial_at`,
          [t, client]
        )
      ).rows;
    }
    const resumed = await customer('Reopened work', 'Boston');
    await advance(100);
    await rule(1440);
    const delayed = await makeJob(resumed, 'Return visit');
    await closeJob(delayed.id);
    await drain();
    assert.equal((await asksFor(resumed.client))[0].state, 'queued');
    const version = Number(
      (await fixture.query('SELECT version FROM jobs WHERE tenant_id=$1 AND id=$2', [t, delayed.id])).rows[0]
        .version
    );
    await tx((db, c) =>
      setJobStatus(db, c, { jobId: delayed.id, requestId: id(), expectedVersion: version, status: 'active' })
    );
    await advance(102);
    await drain();
    assert.equal((await asksFor(resumed.client))[0].state, 'cancelled');
    assert.equal((await asksFor(resumed.client))[0].dispatch_reserved_at, null);
    await closeJob(delayed.id);
    await advance(104);
    await drain();
    assert.deepEqual(
      (await asksFor(resumed.client)).map((r) => r.state),
      ['cancelled', 'delivered']
    );
    const backlog = await customer('Overdue review queue', 'Boston');
    await rule(0);
    for (const when of [110, 320]) {
      await advance(when);
      await closeJob((await makeJob(backlog, 'Job in backlog')).id);
    }
    await advance(350);
    await drain();
    const actual = await asksFor(backlog.client);
    assert.equal(
      actual.filter((r) => r.state === 'delivered').length,
      1,
      'Backlog issued multiple initial asks to one client.'
    );
    assert.equal(actual.find((r) => r.state === 'delivered')?.sent, day(350));

    const interrupted = await customer('Carrier interruption', 'Boston');
    await fixture.query(
      "INSERT INTO phone_numbers(tenant_id,e164,provider,provider_number_id,country,registration_state,inbound_target,provisioned_for)VALUES($1,$2,'local',$3,'US','verified','disabled','both')",
      [t, '+1' + randomInt(2_000_000_000, 10_000_000_000), id()]
    );
    await fixture.query(
      "UPDATE contacts SET communication_preferences=jsonb_build_object('smsAllowed',true) WHERE tenant_id=$1 AND id=$2",
      [t, interrupted.contact]
    );
    await fixture.query(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'phone','+16175553020',true)",
      [t, interrupted.contact]
    );
    await rule(0, 'sms');
    await closeJob((await makeJob(interrupted, 'Carrier accepts once')).id);
    let transmissions = 0;
    const messenger: QuoteMessenger = {
      async send(_db, envelope) {
        transmissions++;
        assert.equal(envelope.channel, 'sms');
        const leased = (await asksFor(interrupted.client))[0];
        assert.equal(leased.state, 'submitting', 'Claim must be committed before contacting a carrier.');
        assert.equal(leased.id, envelope.id);
        const external = await fixture.connect();
        try {
          await external.query('BEGIN');
          await external.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
          await new SimulatedRetentionMessenger().send(external, envelope);
          await external.query('COMMIT');
        } finally {
          external.release();
        }
        throw Error('Carrier response lost after acceptance');
      }
    };
    for(let n=0;n<15 && !transmissions;n++)
      await drainRetention(worker,t,{apiOrigin:origin,messenger,post:async()=>new Response(null,{status:503})});
    assert.equal(transmissions,1);
    assert.equal((await asksFor(interrupted.client))[0].state,'uncertain');
    await advance(351);
    await drain();
    const reconciled=(await asksFor(interrupted.client))[0];
    assert.equal(reconciled.state,'delivered','Signed callback must reconcile the uncertain submission.');
    assert.equal(reconciled.attempts,1,'Worker must not transmit an ambiguous review again.');
  } finally {
    await server.close();
    await Promise.all([fixture.end(), app.end(), auth.end(), worker.end()]);
  }
});

it('Google Business production directory refreshes tenant OAuth credentials and verifies merchant authority', async (test) => {
  const { GoogleReviewDirectory } = await import('../../packages/connectors/src/review-directory.ts');
  const previous = process.env.FSM_GOOGLE_BUSINESS_ACCOUNTS;
  process.env.FSM_GOOGLE_BUSINESS_ACCOUNTS = JSON.stringify({
    tenant: { clientId: 'local-client', clientSecret: 'local-secret', refreshToken: 'local-refresh' }
  });
  const requests: string[] = [];
  test.mock.method(globalThis, 'fetch', async (url: string, i: RequestInit) => {
    requests.push(url);
    if (url === 'https://oauth2.googleapis.com/token') {
      assert.equal(new URLSearchParams(String(i.body)).get('grant_type'), 'refresh_token');
      return Response.json({ access_token: 'local-access' });
    }
    assert.equal(new Headers(i.headers).get('authorization'), 'Bearer local-access');
    return url.includes('VoiceOfMerchantState')
      ? Response.json({ hasVoiceOfMerchant: true })
      : Response.json({
          title: 'Sample property services',
          metadata: { newReviewUri: 'https://search.google.com/local/writereview?placeid=example' }
        });
  });
  try {
    const r = await new GoogleReviewDirectory().lookup({} as PoolClient, 'tenant', '1234');
    assert.ok(r.verified);
    assert.equal(r.title, 'Sample property services');
    assert.equal(requests.length, 3);
  } finally {
    if (previous == null) delete process.env.FSM_GOOGLE_BUSINESS_ACCOUNTS;
    else process.env.FSM_GOOGLE_BUSINESS_ACCOUNTS = previous;
  }
});
