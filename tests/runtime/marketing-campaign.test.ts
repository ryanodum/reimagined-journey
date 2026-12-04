import assert from 'node:assert/strict';
import { it } from 'node:test';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { Pool } from 'pg';
import { readFile } from 'node:fs/promises';
import { stageFieldAsset, appendFieldNote } from '../../packages/domains/src/field-records.ts';
import { jobMarketingPhotos } from '../../packages/domains/src/marketing-showcases.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { drainMarketing } from '../../services/worker/src/marketing.ts';
import { drainRetention } from '../../services/worker/src/retention.ts';
import { withStaffContext, type ApiContext } from '../../services/api/src/staff-context.ts';
import { createJob, setJobStatus } from '../../packages/domains/src/jobs.ts';
import { publishIntakeForm } from '../../packages/domains/src/intake.ts';
const id = randomUUID;
it('Campaign copy, verified preview, future referral automation, recipient-specific links and rich email replay', async () => {
  const t = id(),
    m = id(),
    identity = id(),
    session = id(),
    client = id(),
    contact = id(),
    property = id(),
    name = 'Taylor Finch',
    email = client + '@example.test',
    bearer = 'fs1.' + t + '.' + randomBytes(32).toString('base64url');
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    app = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    auth = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL }),
    worker = new Pool({
      connectionString: process.env.FSM_WORKER_DATABASE_URL ?? process.env.FSM_TEST_DATABASE_URL
    });
  const api = await buildServer({ appPool: app, identityPool: auth }),
    origin = await api.listen({ host: '127.0.0.1', port: 0 });
  const ctx: ApiContext = {
    appPool: app,
    transport: 'authenticated_service',
    actor: { tenantId: t, memberId: m, roleKey: 'owner', identityId: identity, sessionId: session }
  };
  const gql = async <T>(query: string, variables: object = {}): Promise<T> => {
    const result = (
      await api.inject({
        method: 'POST',
        url: '/api/graphql/2026-11-01',
        headers: { authorization: 'Bearer ' + bearer },
        payload: { query, variables }
      })
    ).json();
    assert.equal(result.errors, undefined, JSON.stringify(result.errors));
    return result.data;
  };
  const mut = async (n: string, type: string, i: object) =>
    (
      await gql<Record<string, { id: string; revision: number; count: number }>>(
        'mutation($i:' + type + '!){' + n + '(input:$i){id revision count}}',
        { i: { commandId: id(), ...i } }
      )
    )[n];
  const advance = async (n: number) => {
    await fixture.query(
      "INSERT INTO retention_sim_clock(tenant_id,as_of) VALUES($1,'2027-05-01T10:00:00Z'::timestamptz+make_interval(days=>$2)) ON CONFLICT(tenant_id) DO UPDATE SET as_of=excluded.as_of",
      [t, n]
    );
  };
  const close = async (withPhoto = false) =>
    withStaffContext(ctx, true, async (db, p) => {
      const c = { actor: ctx.actor, policy: { ...p, transaction: db } },
        j = await createJob(db, c, {
          requestId: id(),
          clientId: client,
          propertyId: property,
          title: 'Seasonal service',
          kind: 'one_off',
          visits: []
        });
      if (withPhoto) {
        const parent = { kind: 'job' as const, id: j.id },
          bytes = await readFile(new URL('fixtures/inspection-flower.jpg', import.meta.url)),
          asset = await stageFieldAsset(db, c, {
            parent,
            purpose: 'note',
            commandId: id(),
            name: 'Seasonal garden.jpg',
            mimeType: 'image/jpeg',
            bytes
          });
        await appendFieldNote(db, c, {
          parent,
          commandId: id(),
          body: 'Seasonal cleanup',
          assetIds: [asset.id]
        });
      }
      await setJobStatus(db, c, {
        requestId: id(),
        jobId: j.id,
        expectedVersion: (
          await db.query('SELECT version::int version FROM jobs WHERE tenant_id=$1 AND id=$2', [t, j.id])
        ).rows[0].version,
        status: 'closed',
        cancelOpenVisits: true
      });
      return withPhoto ? (await jobMarketingPhotos(db, c, j.id))[0] : undefined;
    });
  async function drain() {
    for (let i = 0; i < 6; i++) {
      await drainMarketing(worker, t);
      await drainRetention(worker, t, { apiOrigin: origin });
    }
  }
  try {
    await fixture.query(
      "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Finch Field Service','US','USD','UTC')",
      [t]
    );
    await fixture.query(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),9900)",
      [t]
    );
    await fixture.query('INSERT INTO identities(id,email) VALUES($1,$2)', [identity, m + '@example.test']);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,state,role_key) VALUES($1,$2,$3,'Owner','active','owner')",
      [t, m, identity]
    );
    await fixture.query(
      "INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,access_digest,device_ref,generation,authenticated_at,expires_at) VALUES($1,$2,$3,gen_random_bytes(32),$4,'campaign',1,now(),now()+interval '1 day')",
      [t, session, m, createHash('sha256').update(bearer).digest()]
    );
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
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'10 State Street','Newton','US')",
      [t, property, client]
    );
    await advance(0);
    await mut('saveMarketingContact', 'MarketingContactInput', {
      clientId: client,
      contactId: contact,
      optedIn: true,
      consentSource: 'Owner received written consent'
    });
    const pic = await close(true);
    assert.ok(pic);
    const generated = await mut('generateCampaign', 'CampaignGenerationInput', {
      name: 'Spring campaign',
      prompt: 'Our spring bookings are available. Installation includes a one-year warranty.',
      tone: 'friendly',
      length: 'long',
      ctaUrl: 'https://example.test/book'
    });
    const rewritten = await mut('rewriteCampaign','CampaignRewriteInput',{
      id: generated.id, expectedRevision: 1, tone:'energetic',length:'short'
    });
    assert.equal(rewritten.id, generated.id);
    const rewrittenData = (await fixture.query('SELECT body_blocks,cta_url,revision FROM campaign_drafts WHERE tenant_id=$1 AND id=$2',[t, generated.id])).rows[0];
    assert.match(rewrittenData.body_blocks[0], /Ready to get started/);
    assert.match(rewrittenData.body_blocks.join(' '), /spring bookings.*one-year warranty/);
    assert.doesNotMatch(rewrittenData.body_blocks.join(' '), /Hello from our team/);
    assert.equal(rewrittenData.cta_url,'https://example.test/book');
    assert.equal(rewrittenData.revision,2);
    await assert.rejects(()=>mut('rewriteCampaign','CampaignRewriteInput',{id:generated.id,expectedRevision:1,tone:'friendly',length:'long'}),/Refresh/);
    const template = await mut('duplicateCampaign', 'CampaignCopyInput', {
      id: generated.id,
      name: 'Reusable garden template',
      template: true
    });
    const copied = await mut('duplicateCampaign', 'CampaignCopyInput', {
      id: template.id,
      name: 'Referral broadcast',
      template: false
    });
    const change = await mut('saveRetentionCampaign', 'RetentionCampaignInput', {
      id: copied.id,
      expectedRevision: 1,
      name: 'Referral broadcast',
      subject: 'For {{first_name}}',
      body: 'Hello {{client_name}}\nShare {{business_name}} with a neighbor',
      filters: [],
      includeIds: [],
      excludeIds: []
    });
    const c = await mut('configureCampaignCopy', 'CampaignPresentationInput', {
      id: copied.id,
      expectedRevision: change.revision,
      format: 'bullets',
      ctaLabel: 'Our services',
      ctaUrl: 'https://example.test/services',
      photos: [{ assetId: pic.assetId, originKey: pic.originKey }],
      confirmRights: true,
      referral: true
    });
    await fixture.query(
      "INSERT INTO portal_settings(tenant_id,public_business_name,show_referrals) VALUES($1,'Finch Field Service',true)",
      [t]
    );
    await withStaffContext(ctx, true, (db) =>
      publishIntakeForm(db, ctx.actor, {
        commandId: id(),
        name: 'Service request',
        slug: 'requests',
        bookingType: 'request',
        approvalRequired: false,
        isDefault: true,
        timezone: 'UTC',
        pages: [{ heading: 'Property', questions: [] }],
        workWindows: [{ memberId: m, isoWeekday: 1, localStart: '08:00', localEnd: '18:00' }]
      })
    );
    await mut('configureReferralRewards', 'RetentionRewardInput', {
      rewardKind: 'percentage',
      basisPoints: 1500,
      autoApply: false,
      enabled: true
    });
    const sender = await mut('verifyCampaignSender', 'CampaignSenderInput', {
      name: 'Finch news',
      email: 'owner-' + t + '@example.test'
    });
    await drain();
    const mailed = (
      await fixture.query(
        "SELECT body FROM campaign_diagnostic_mailbox WHERE tenant_id=$1 AND subject='Verify your campaign sender'",
        [t]
      )
    ).rows[0];
    assert.ok(mailed);
    const verifyUrl = new URL(mailed.body.match(/https?:\/\/\S+$/)[0]).pathname;
    assert.equal((await api.inject({ method: 'GET', url: verifyUrl })).statusCode, 200);
    assert.equal(
      (await gql<{ campaignSenders: { verified: boolean }[] }>('query{campaignSenders{verified}}'))
        .campaignSenders[0].verified,
      false
    );
    assert.equal((await api.inject({ method: 'POST', url: verifyUrl })).statusCode, 200);
    await mut('previewCampaignEmail', 'CampaignPreviewInput', { campaignId: copied.id, senderId: sender.id });
    await drain();
    assert.match(
      (
        await fixture.query(
          "SELECT body FROM campaign_diagnostic_mailbox WHERE tenant_id=$1 AND subject LIKE '[Preview]%'",
          [t]
        )
      ).rows[0].body,
      /Sample recipient/
    );
    await advance(1);
    await mut('configureCampaignTrigger', 'CampaignTriggerInput', {
      id: copied.id,
      expectedRevision: c.revision + 1,
      kind: 'referral',
      delayDays: 0,
      enabled: true
    });
    const duplicate = await mut('duplicateCampaign','CampaignCopyInput',{id:copied.id,name:'Next referral campaign',template:false});
    const duplicated = (await fixture.query('SELECT trigger_kind,trigger_delay_days,state FROM campaign_drafts WHERE tenant_id=$1 AND id=$2',[t,duplicate.id])).rows[0];
    assert.deepEqual(duplicated,{trigger_kind:'referral',trigger_delay_days:0,state:'draft'});
    assert.equal((await fixture.query('SELECT FROM campaign_triggers WHERE tenant_id=$1 AND campaign_id=$2',[t,duplicate.id])).rowCount,0);
    await drain();
    assert.equal((await fixture.query('SELECT FROM retention_mailbox WHERE tenant_id=$1', [t])).rowCount, 0);
    await advance(2);
    await close();
    await drain();
    const deliveries = (
      await fixture.query('SELECT subject,body,body_html FROM retention_mailbox WHERE tenant_id=$1', [t])
    ).rows;
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].subject, 'For Taylor');
    assert.match(deliveries[0].body_html, /<li>Hello Taylor Finch<\/li>/);
    assert.match(deliveries[0].body_html, /href="https:\/\/example.test\/services"/);
    const pictureUrl = new URL(deliveries[0].body_html.match(/<img src="([^"]+)"/)[1]).pathname;
    assert.equal((await api.inject({ method: 'GET', url: pictureUrl })).rawPayload.readUInt16BE(0), 0xffd8);
    await fixture.query("UPDATE media_assets SET scan_state='rejected' WHERE tenant_id=$1 AND id=$2", [
      t,
      pic.assetId
    ]);
    assert.equal((await api.inject({ method: 'GET', url: pictureUrl })).statusCode, 404);
    assert.match(deliveries[0].body, new RegExp('/refer/' + t + '/[a-f0-9]+'));
    assert.equal((await fixture.query('SELECT FROM campaign_matches WHERE tenant_id=$1', [t])).rowCount, 1);
    await advance(3);
    await close();
    await drain();
    const blocked = (
      await fixture.query('SELECT state FROM campaign_matches WHERE tenant_id=$1 ORDER BY occurred_at', [t])
    ).rows.map((r) => r.state);
    assert.deepEqual(blocked, ['queued', 'excluded']);
    assert.equal((await fixture.query('SELECT FROM campaign_runs WHERE tenant_id=$1', [t])).rowCount, 1);
    await fixture.query("UPDATE media_assets SET scan_state='ready' WHERE tenant_id=$1 AND id=$2", [
      t,
      pic.assetId
    ]);
    await advance(4);
    await close();
    await drainMarketing(worker, t);
    await mut('verifyCampaignSender', 'CampaignSenderInput', {
      name: 'Finch news',
      email: 'owner-' + t + '@example.test'
    });
    await drainRetention(worker, t, { apiOrigin: origin });
    assert.equal(
      (
        await fixture.query(
          "SELECT FROM retention_deliveries WHERE tenant_id=$1 AND campaign_sender_id=$2 AND state='cancelled'",
          [t, sender.id]
        )
      ).rowCount,
      1
    );
    assert.equal((await fixture.query('SELECT FROM retention_mailbox WHERE tenant_id=$1', [t])).rowCount, 1);
  } finally {
    await api.close();
    await Promise.all([fixture.end(), app.end(), auth.end(), worker.end()]);
  }
});
