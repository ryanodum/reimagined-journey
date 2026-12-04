import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { drainMarketing } from '../../services/worker/src/marketing.ts';
import { readFile } from 'node:fs/promises';
import { withStaffContext, type ApiContext } from '../../services/api/src/staff-context.ts';
import { createJob, setJobStatus } from '../../packages/domains/src/jobs.ts';
import { financialViewer, staffIssueInvoice } from '../../packages/domains/src/financial-staff.ts';
import { publishIntakeForm } from '../../packages/domains/src/intake.ts';
import { stageFieldAsset, appendFieldNote } from '../../packages/domains/src/field-records.ts';
import { quoteBrandSnapshot } from '../../packages/domains/src/quote-brand.ts';
import { RemoteSocialProvider } from '../../packages/connectors/src/social-publishing.ts';
const id = randomUUID;
it('Marketing brand, social consent, scoped publication, selective draft refresh and quarterly calendar share one workspace', async () => {
  const t = id(),
    m = id(),
    identity = id(),
    session = id(),
    secret = 'fs1.' + t + '.' + randomBytes(32).toString('base64url'),
    fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    app = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    auth = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL }),
    worker = new Pool({
      connectionString: process.env.FSM_WORKER_DATABASE_URL ?? process.env.FSM_TEST_DATABASE_URL
    });
  const server = await buildServer({ appPool: app, identityPool: auth }),
    asOf = '2027-03-01T10:00:00Z';
  async function req(query: string, variables: object = {}) {
    return (
      await server.inject({
        method: 'POST',
        url: '/api/graphql/2026-11-01',
        headers: { authorization: 'Bearer ' + secret },
        payload: { query, variables }
      })
    ).json();
  }
  async function gql<T>(query: string, variables: object = {}): Promise<T> {
    const r = await req(query, variables);
    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
    return r.data;
  }
  async function mut(name: string, type: string, input: object) {
    return (
      await gql<Record<string, { id: string; revision: number; count: number }>>(
        'mutation($i:' + type + '!){' + name + '(input:$i){id revision count}}',
        { i: { commandId: id(), ...input } }
      )
    )[name];
  }
  try {
    await fixture.query(
      "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Garden business','US','USD','UTC')",
      [t]
    );
    await fixture.query(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Core',1,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),4000)",
      [t]
    );
    await fixture.query('INSERT INTO identities(id,email) VALUES($1,$2)', [identity, m + '@example.test']);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,state,role_key) VALUES($1,$2,$3,'Studio owner','active','owner')",
      [t, m, identity]
    );
    await fixture.query(
      "INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,access_digest,device_ref,generation,authenticated_at,expires_at) VALUES($1,$2,$3,gen_random_bytes(32),$4,'studio',1,now(),now()+interval '1 day')",
      [t, session, m, createHash('sha256').update(secret).digest()]
    );
    await fixture.query('INSERT INTO retention_sim_clock(tenant_id,as_of) VALUES($1,$2)', [t, asOf]);
    assert.equal((await req('query{marketingBrand{voice}}')).errors[0].extensions.code, 'FORBIDDEN');
    const corePerformance = await gql<{
      marketingPerformance: { campaignReceipts: number | null; actions: { tab: string }[] };
    }>('query{marketingPerformance{campaignReceipts actions{tab}}}');
    assert.equal(corePerformance.marketingPerformance.campaignReceipts, null);
    assert.ok(corePerformance.marketingPerformance.actions.some((a) => a.tab === 'Google Business Profile'));

    await fixture.query(
      "INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount) VALUES($1,'marketing_suite',tstzrange(now()-interval '1 day',NULL,'[)'),9900)",
      [t]
    );
    const brand = {
      expectedRevision: 0,
      primary: '#214C47',
      accent: '#C39A68',
      voice: 'professional',
      instructions: 'Plain language',
      emojiChannels: [],
      refreshDrafts: false
    };
    await mut('saveMarketingBrand', 'MarketingBrandInput', brand);
    const quote = await quoteBrandSnapshot(fixture as unknown as import('pg').PoolClient, t);
    assert.equal(quote.headerColor, brand.primary);
    assert.equal(
      (await fixture.query('SELECT brand_accent FROM portal_settings WHERE tenant_id=$1', [t])).rows[0]
        .brand_accent,
      brand.accent
    );
    const v = (
      await gql<{ marketingVoices: { voice: string; body: string }[] }>(
        'query{marketingVoices(channel:"facebook",idea:"Spring inspections"){voice body}}'
      )
    ).marketingVoices;
    assert.equal(v.length, 3);
    assert.equal(new Set(v.map((r) => r.body)).size, 3);
    for (const driver of ['meta', 'google']) {
      const begin = await gql<{ startSocialConsent: { url: string } }>(
          'mutation($d:String!){startSocialConsent(driver:$d){url}}',
          { d: driver }
        ),
        state = new URL(begin.startSocialConsent.url).searchParams.get('state');
      const input = { state, simulate: true };
      const complete = 'mutation($i:SocialConsentInput!){finishSocialConsent(input:$i){id count}}';
      assert.equal(
        (await gql<{ finishSocialConsent: { count: number } }>(complete, { i: input })).finishSocialConsent
          .count,
        driver === 'meta' ? 2 : 1
      );
      assert.ok((await req(complete, { i: input })).errors);
    }

    const listing = (
      await gql<{ merchantProfiles: { id: string; revision: number }[] }>(
        'query{merchantProfiles{id revision}}'
      )
    ).merchantProfiles[0];
    const pending = await mut('createMerchantProfile', 'NewMerchantInput', {
      displayName: 'Newton Garden',
      category: 'categories/gcid:landscaper',
      street: '10 Elm',
      city: 'Newton',
      region: 'MA',
      postalCode: '02458',
      country: 'US',
      phone: '+16175550123'
    });
    const status = () =>
      gql<{ merchantProfiles: { id: string; state: string; localPending: boolean }[] }>(
        'query{merchantProfiles{id state localPending}}'
      );
    assert.equal((await status()).merchantProfiles.find((x) => x.id === pending.id)?.localPending, true);
    assert.equal(
      (await req('query($id:ID!){merchantReviews(profileId:$id){id}}', { id: pending.id })).errors[0]
        .extensions.code,
      'NOT_FOUND'
    );
    await gql('mutation($id:ID!){confirmLocalMerchant(id:$id){id}}', { id: pending.id });
    assert.equal((await status()).merchantProfiles.find((x) => x.id === pending.id)?.state, 'verified');
    const ctx: ApiContext = {
        appPool: app,
        transport: 'authenticated_service',
        actor: { tenantId: t, memberId: m, roleKey: 'owner', identityId: identity, sessionId: session }
      },
      client = id(),
      property = id();
    await fixture.query(
      "INSERT INTO clients(tenant_id,id,kind,display_name,created_by) VALUES($1,$2,'person','Jo Finch',$3)",
      [t, client, m]
    );
    await fixture.query(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'10 Elm St','Newton','US')",
      [t, property, client]
    );
    const jobPhoto = await withStaffContext(ctx, true, async (db, policy) => {
      const c = { actor: ctx.actor, policy: { ...policy, transaction: db } },
        j = await createJob(db, c, {
          requestId: id(),
          clientId: client,
          propertyId: property,
          title: 'Garden cleanup',
          kind: 'one_off',
          visits: []
        }),
        parent = { kind: 'job' as const, id: j.id },
        bytes = await readFile(new URL('fixtures/inspection-flower.jpg', import.meta.url));
      const photo = await stageFieldAsset(db, c, {
        commandId: id(),
        parent,
        purpose: 'note',
        name: 'Spring garden.jpg',
        mimeType: 'image/jpeg',
        bytes
      });
      await appendFieldNote(db, c, {
        parent,
        commandId: id(),
        body: 'Pruned rhododendron.',
        assetIds: [photo.id]
      });
      await setJobStatus(db, c, {
        requestId: id(),
        jobId: j.id,
        expectedVersion: Number(
          (await db.query('SELECT version FROM jobs WHERE tenant_id=$1 AND id=$2', [t, j.id])).rows[0].version
        ),
        status: 'closed',
        cancelOpenVisits: true
      });
      return { id: j.id, asset: photo.id };
    });
    const assessment = await withStaffContext(ctx, true, (db) =>
      publishIntakeForm(db, ctx.actor, {
        commandId: id(),
        name: 'Assessment booking',
        slug: 'assessment',
        bookingType: 'assessment',
        approvalRequired: true,
        timezone: 'UTC',
        pages: [{ heading: 'Property', questions: [] }],
        workWindows: [{ memberId: m, isoWeekday: 1, localStart: '08:00', localEnd: '18:00' }]
      })
    );
    await mut('linkMerchantForm', 'MerchantBookingInput', {
      profileId: pending.id,
      formId: assessment.formId
    });
    const publishedHref = (
      await fixture.query(
        "SELECT details->>'url' href FROM merchant_sim_changes WHERE tenant_id=$1 AND profile_id=$2 AND action='profile.booking'",
        [t, pending.id]
      )
    ).rows[0].href;
    assert.equal(new URL(publishedHref).pathname, '/book/' + assessment.token);
    const leadSource = id();
    await fixture.query(
      "INSERT INTO lead_sources(tenant_id,id,slot,origin,name) VALUES($1,$2,99,'custom','Garden referrals')",
      [t, leadSource]
    );
    await fixture.query(
      "UPDATE clients SET lead_source_id=$3,created_at='2027-02-15' WHERE tenant_id=$1 AND id=$2",
      [t, client, leadSource]
    );
    await withStaffContext(ctx, true, async (db, p) => {
      const c = { actor: ctx.actor, policy: { ...p, transaction: db } },
        other = await createJob(db, c, {
          requestId: id(),
          clientId: client,
          propertyId: property,
          title: 'Later job',
          kind: 'one_off',
          visits: []
        }),
        v = await financialViewer(db, c);
      for (const [jobId, amount] of [
        [jobPhoto.id, '1800'],
        [other.id, '6200']
      ])
        await staffIssueInvoice(db, v, {
          commandId: id(),
          clientId: client,
          propertyId: property,
          jobId,
          issuedOn: '2027-02-25',
          dueOn: '2027-03-22',
          currency: 'USD',
          lines: [{ description: 'Planting', quantity: '1', unitPriceMinor: amount, taxable: false }]
        });
    });
    const acquisition = await gql<{
      marketingPerformance: { bySource: { name: string; leads30: number; firstJobRevenue90: string }[] };
    }>('query{marketingPerformance{bySource{name leads30 firstJobRevenue90}}}');
    assert.deepEqual(acquisition.marketingPerformance.bySource, [
      { name: 'Garden referrals', leads30: 1, firstJobRevenue90: '1800' }
    ]);
    const options = await gql<{
      profilePhotoOptions: { jobId: string; assetId: string; originKey: string }[];
      showcaseSuggestions: { id: string; photos: { assetId: string }[] }[];
    }>(
      'query($id:ID!){profilePhotoOptions(id:$id){jobId assetId originKey} showcaseSuggestions{id photos{assetId}}}',
      { id: pending.id }
    );
    const option = options.profilePhotoOptions.find((x) => x.assetId === jobPhoto.asset);
    assert.ok(option, 'An approved member can propose this completed-job photo.');
    assert.equal(
      options.showcaseSuggestions.find((x) => x.id === jobPhoto.id)?.photos[0].assetId,
      jobPhoto.asset
    );
    const ref = { assetId: option.assetId, originKey: option.originKey };
    const gallery = await mut('createMarketingShowcase', 'ShowcaseDraftInput', {
      jobId: jobPhoto.id,
      title: 'A spring garden',
      photos: [ref]
    });
    await mut('decideMarketingShowcase', 'ShowcaseApprovalInput', {
      id: gallery.id,
      expectedRevision: 1,
      approve: true,
      title: 'A spring garden',
      summary: 'Staff-approved finished work',
      accountIds: [],
      website: true,
      email: false,
      confirmRights: true
    });
    const galleryPath = (
      await gql<{ marketingShowcases: { id: string; websitePath: string }[] }>(
        'query{marketingShowcases(channel:"website"){id websitePath}}'
      )
    ).marketingShowcases
      .find((x) => x.id === gallery.id)!
      .websitePath.replace('/showcase/', '/v1/public/showcases/');
    const photoId = (await server.inject({ method: 'GET', url: galleryPath })).json().photos[0],
      publicPhoto = await server.inject({ method: 'GET', url: galleryPath + '/' + photoId });
    assert.equal(publicPhoto.statusCode, 200);
    assert.equal(publicPhoto.rawPayload.readUInt16BE(0), 0xffd8);
    const decision = { profileId: pending.id, jobId: jobPhoto.id, ...ref, approve: true };
    assert.equal(
      (
        await req('mutation($i:MerchantPhotoDecision!){decideProfilePhoto(input:$i){id}}', {
          i: { commandId: id(), ...decision, confirmRights: false }
        })
      ).errors[0].extensions.code,
      'INVALID_INPUT'
    );
    await mut('decideProfilePhoto', 'MerchantPhotoDecision', { ...decision, confirmRights: true });
    await drainMarketing(worker, t);
    const receipt = (
      await fixture.query(
        "SELECT details FROM merchant_sim_changes WHERE tenant_id=$1 AND profile_id=$2 AND action='profile.photo'",
        [t, pending.id]
      )
    ).rows[0];
    assert.ok(receipt, 'The worker published the authorized photo through the local provider.');
    const imagePath = new URL(receipt.details.url).pathname;
    assert.equal((await server.inject({ method: 'GET', url: imagePath })).rawPayload.readUInt16BE(0), 0xffd8);
    await fixture.query("UPDATE media_assets SET scan_state='rejected' WHERE tenant_id=$1 AND id=$2", [
      t,
      jobPhoto.asset
    ]);
    assert.equal((await server.inject({ method: 'GET', url: imagePath })).statusCode, 404);
    assert.equal((await server.inject({ method: 'GET', url: galleryPath + '/' + photoId })).statusCode, 404);
    await mut('withdrawMarketingShowcase', 'ShowcaseWithdrawInput', { id: gallery.id, expectedRevision: 2 });
    const listingDetails = await mut('saveMerchantDetails', 'MerchantDetailsInput', {
      profileId: listing.id,
      expectedRevision: listing.revision,
      title: 'Garden services',
      description: 'Seasonal property maintenance',
      category: 'categories/gcid:landscaper',
      services: ['Pruning']
    });
    assert.equal(listingDetails.revision, 2);
    await fixture.query(
      "INSERT INTO merchant_sim_reviews(tenant_id,profile_id,remote_id,name,rating,body,reviewed_at) VALUES($1,$2,'verified-five','Local reviewer',5,'The spring garden work was excellent.',now()),($1,$2,'critical','Other reviewer',2,'Please follow up.',now())",
      [t, listing.id]
    );
    const sync = await mut('syncMerchantReviews', 'MerchantSyncInput', { profileId: listing.id });
    assert.equal(sync.count, 2);
    const inbox = async () =>
      (
        await gql<{ merchantReviews: { id: string; rating: number; draft: string; reply: string }[] }>(
          'query($id:ID!){merchantReviews(profileId:$id){id rating draft reply}}',
          { id: listing.id }
        )
      ).merchantReviews;
    const review = (await inbox()).find((x) => x.rating === 5)!;
    await mut('respondMerchantReview', 'MerchantResponseInput', {
      reviewId: review.id,
      tone: 'friendly',
      publish: false
    });
    assert.ok((await inbox()).find((x) => x.id === review.id)?.draft.includes('Local reviewer'));
    await mut('respondMerchantReview', 'MerchantResponseInput', {
      reviewId: review.id,
      body: 'Thank you for sharing your experience.',
      publish: true
    });
    assert.equal(
      (
        await fixture.query(
          "SELECT reply FROM merchant_sim_reviews WHERE tenant_id=$1 AND remote_id='verified-five'",
          [t]
        )
      ).rows[0].reply,
      'Thank you for sharing your experience.'
    );
    await mut('compareMerchant', 'MerchantCompareInput', { profileId: listing.id, placeId: 'local-field' });
    const insights = await gql<{
      merchantInsights: string;
      merchantBenchmarks: { rating: number; reviews: number }[];
    }>('query($id:ID!){merchantInsights(profileId:$id) merchantBenchmarks(profileId:$id){rating reviews}}', {
      id: listing.id
    });
    assert.equal(insights.merchantBenchmarks[0].reviews, 63);
    assert.match(insights.merchantInsights, /4.7 stars/);
    const showcase = await mut('createMarketingShowcase', 'ShowcaseDraftInput', {
      reviewId: review.id,
      title: 'Spring review',
      photos: []
    });
    assert.ok(
      (
        await req('mutation($i:ShowcaseApprovalInput!){decideMarketingShowcase(input:$i){id}}', {
          i: {
            commandId: id(),
            id: showcase.id,
            expectedRevision: 1,
            approve: true,
            title: 'Spring review',
            summary: 'Approved client feedback',
            accountIds: [],
            website: true,
            email: false,
            confirmRights: false
          }
        })
      ).errors
    );
    await mut('decideMarketingShowcase', 'ShowcaseApprovalInput', {
      id: showcase.id,
      expectedRevision: 1,
      approve: true,
      title: 'Spring review',
      summary: 'Approved client feedback',
      accountIds: [],
      website: true,
      email: true,
      confirmRights: true
    });
    const pages = await gql<{
      marketingShowcases: { id: string; websitePath: string; campaignId: string; revision: number }[];
    }>('query{marketingShowcases(channel:"website"){id websitePath campaignId revision}}');
    const page = pages.marketingShowcases.find((x) => x.id === showcase.id)!;
    assert.equal(page.id, showcase.id);
    assert.ok(page.campaignId);
    const url = page.websitePath.replace('/showcase/', '/v1/public/showcases/');
    const live = await server.inject({ method: 'GET', url });
    assert.equal(live.statusCode, 200, live.body);
    assert.equal(live.json().summary, 'Approved client feedback');
    const showcaseLine = await mut('saveMarketingLine','MarketingFocusInput',{
      expectedRevision:0,name:'Customer stories',emailFrequency:'reduced',socialFrequency:'reduced',priorityIds:[]
    });
    const showcaseActivity = await mut('addMarketingActivity','ManualMarketingActivity',{
      lineId:showcaseLine.id,quarter:'2027-04-01',channel:'email',showcaseId:page.id,dueAt:'2027-04-20T10:00:00Z'
    });
    const linked = (await fixture.query('SELECT idea,showcase_id,status FROM marketing_activities WHERE tenant_id=$1 AND id=$2',[t,showcaseActivity.id])).rows[0];
    assert.deepEqual(linked,{idea:'Approved client feedback',showcase_id:page.id,status:'draft'});
    await mut('withdrawMarketingShowcase', 'ShowcaseWithdrawInput', {
      id: page.id,
      expectedRevision: page.revision
    });
    assert.equal((await server.inject({ method: 'GET', url })).statusCode, 404);
    assert.equal((await fixture.query('SELECT status FROM marketing_activities WHERE tenant_id=$1 AND id=$2',[t,showcaseActivity.id])).rows[0].status,'cancelled');
    const accounts = (
        await gql<{ publishingAccounts: { id: string; channel: string }[] }>(
          'query{publishingAccounts{id channel}}'
        )
      ).publishingAccounts,
      fb = accounts.find((a) => a.channel === 'facebook')!,
      google = accounts.find((a) => a.channel === 'google_business')!,
      ig = accounts.find((a) => a.channel === 'instagram')!;
    await mut('generateSocialPosts', 'SocialGenerateInput', {
      accountIds: [fb.id, google.id],
      prompt: 'Spring inspections',
      email: true
    });
    const posts = async () =>
      (
        await gql<{
          publishingPosts: {
            id: string;
            revision: number;
            body: string;
            status: string;
            channel: string;
            providerRef: string;
          }[];
        }>('query{publishingPosts{ id revision body status channel providerRef }}')
      ).publishingPosts;
    const drafts = await posts(),
      a = drafts.find((p) => p.channel === 'facebook')!,
      b = drafts.find((p) => p.channel === 'google_business')!;
    await mut('scheduleSocialPost', 'ScheduleSocialInput', {
      id: a.id,
      expectedRevision: a.revision,
      cancel: false
    });
    const updated = await mut('saveMarketingBrand', 'MarketingBrandInput', {
      ...brand,
      expectedRevision: 1,
      voice: 'friendly',
      emojiChannels: ['google_business'],
      refreshDrafts: true
    });
    assert.equal(updated.count, 2);
    for (let n = 0; n < 6; n++) await drainMarketing(worker, t);
    const after = await posts(),
      sent = after.find((p) => p.id === a.id)!,
      rewritten = after.find((p) => p.id === b.id)!;
    assert.equal(sent.body, a.body);
    assert.equal(sent.status, 'sent');
    assert.ok(sent.providerRef.startsWith('local/facebook/'));
    assert.equal(rewritten.status, 'draft');
    assert.ok(rewritten.body.includes('✨'));
    assert.ok(rewritten.body.includes('Hello from our team'));
    const igDraft = await mut('saveSocialPost', 'SocialDraftInput', {
      expectedRevision: 0,
      accountId: ig.id,
      body: 'Site photo',
      photos: [],
      approvePhotoUsage: false
    });
    assert.ok(
      (
        await req('mutation($i:ScheduleSocialInput!){scheduleSocialPost(input:$i){id}}', {
          i: { id: igDraft.id, commandId: id(), expectedRevision: 1, cancel: false }
        })
      ).errors
    );
    const line = await mut('saveMarketingLine', 'MarketingFocusInput', {
      expectedRevision: 0,
      name: 'Garden maintenance',
      emailFrequency: 'reduced',
      socialFrequency: 'increased',
      priorityIds: []
    });
    const planned = await mut('generateMarketingCalendar', 'MarketingQuarterInput', {
      lineId: line.id,
      quarter: '2027-04-01',
      idea: 'Garden cleanup'
    });
    assert.equal(planned.count, 7);
    const calendar = async () =>
      (
        await gql<{
          marketingCalendar: {
            id: string;
            revision: number;
            dueAt: string;
            channel: string;
            status: string;
            postId: string;
          }[];
        }>('query{marketingCalendar(quarter:"2027-04-01"){id revision dueAt channel status postId}}')
      ).marketingCalendar;
    const activity = (await calendar()).find((x) => x.channel === 'facebook')!;
    const changed = await mut('changeMarketingActivity', 'MarketingActivityInput', {
      id: activity.id,
      expectedRevision: activity.revision,
      action: 'update',
      body: 'A seasonal garden check',
      dueAt: '2027-05-12T10:00:00Z'
    });
    const saved = await mut('changeMarketingActivity', 'MarketingActivityInput', {
      id: activity.id,
      expectedRevision: changed.revision,
      action: 'approve',
      accountId: fb.id
    });
    assert.equal(saved.revision, 3);
    const manual = await mut('addMarketingActivity', 'ManualMarketingActivity', {
      lineId: line.id,
      quarter: '2027-04-01',
      channel: 'facebook',
      body: 'Morning planting update',
      dueAt: '2027-04-01T07:00:00Z'
    });
    const accepted = await mut('changeMarketingActivity', 'MarketingActivityInput', {
      id: manual.id,
      expectedRevision: 1,
      action: 'approve',
      accountId: fb.id
    });
    const moved = await mut('changeMarketingActivity', 'MarketingActivityInput', {
      id: manual.id,
      expectedRevision: accepted.revision,
      action: 'update',
      dueAt: '2027-04-06T07:00:00Z'
    });
    assert.ok((await calendar()).find((x) => x.id === manual.id)?.dueAt.startsWith('2027-04-06'));
    const manualPost = (await calendar()).find((x) => x.id === manual.id)?.postId;
    await mut('changeMarketingActivity', 'MarketingActivityInput', {
      id: manual.id,
      expectedRevision: moved.revision,
      action: 'remove'
    });
    assert.equal(
      (await calendar()).some((x) => x.id === manual.id),
      false
    );
    assert.equal((await posts()).find((x) => x.id === manualPost)?.status, 'cancelled');
    await fixture.query("UPDATE retention_sim_clock SET as_of='2027-05-12T10:00:01Z' WHERE tenant_id=$1", [
      t
    ]);
    await drainMarketing(worker, t);
    assert.equal((await calendar()).find((x) => x.id === activity.id)?.status, 'published');
    const scheduled = await mut('addMarketingActivity', 'ManualMarketingActivity', {
      lineId: line.id,
      quarter: '2027-04-01',
      channel: 'facebook',
      body: 'Summer follow-up',
      dueAt: '2027-06-01T10:00:00Z'
    });
    await mut('changeMarketingActivity', 'MarketingActivityInput', {
      id: scheduled.id,
      expectedRevision: scheduled.revision,
      action: 'approve',
      accountId: fb.id
    });
    const linkedPost = (await calendar()).find((x) => x.id === scheduled.id)!.postId;
    const draftPost = (await posts()).find((post) => post.id === linkedPost)!;
    await mut('saveSocialPost', 'SocialDraftInput', {
      expectedRevision: draftPost.revision,
      id: linkedPost,
      accountId: fb.id,
      body: 'Edited summer follow-up',
      photos: [],
      approvePhotoUsage: false
    });
    const withdrawn = (await calendar()).find((event) => event.id === scheduled.id)!;
    assert.equal(withdrawn.status, 'draft');
    await mut('changeMarketingActivity', 'MarketingActivityInput', {
      id: scheduled.id,
      expectedRevision: withdrawn.revision,
      action: 'approve',
      accountId: fb.id
    });
    assert.equal((await calendar()).find((event) => event.id === scheduled.id)?.postId, linkedPost);
    const pendingPost = (await posts()).find((post) => post.id === linkedPost)!;
    await mut('scheduleSocialPost', 'ScheduleSocialInput', {
      id: linkedPost,
      expectedRevision: pendingPost.revision,
      cancel: false,
      scheduledAt: '2027-06-03T10:00:00Z'
    });
    assert((await calendar()).find((event) => event.id === scheduled.id)?.dueAt.startsWith('2027-06-03'));
    const interrupted = await mut('addMarketingActivity', 'ManualMarketingActivity', {
      lineId: line.id,
      quarter: '2027-04-01',
      channel: 'facebook',
      body: 'Unconfirmed post',
      dueAt: '2027-06-02T10:00:00Z'
    });
    await mut('changeMarketingActivity', 'MarketingActivityInput', {
      id: interrupted.id,
      expectedRevision: interrupted.revision,
      action: 'approve',
      accountId: fb.id
    });
    const interruptedPost = (await calendar()).find((event) => event.id === interrupted.id)!.postId;
    // Simulate process loss immediately after the durable publication claim.
    await fixture.query(
      "UPDATE social_posts SET status='sending',claim_id=gen_random_uuid(),claim_expires_at=now()-interval '1 second' WHERE tenant_id=$1 AND id=$2",
      [t, interruptedPost]
    );
    await Promise.all([drainMarketing(worker, t), drainMarketing(worker, t)]);
    assert.equal((await calendar()).find((event) => event.id === interrupted.id)?.status, 'missed');
    assert.equal((await posts()).find((post) => post.id === interruptedPost)?.providerRef, null);
    await gql('mutation($id:ID!){disconnectSocial(id:$id){id}}', { id: fb.id });
    assert.equal((await posts()).find((p) => p.id === linkedPost)?.status, 'cancelled');
    assert.equal(
      (await calendar()).some((event) => event.id === scheduled.id),
      false
    );
    assert.equal(
      (
        await gql<{ publishingAccounts: { id: string }[] }>('query{publishingAccounts{id}}')
      ).publishingAccounts.some((x) => x.id === fb.id),
      false
    );
  } finally {
    await server.close();
    await Promise.all([app.end(), auth.end(), fixture.end(), worker.end()]);
  }
});
it('Production Meta publishing uses an authorized page feed, and preserves the composite post receipt', async (test) => {
  const restore = process.env.FSM_META_GRAPH_VERSION;
  process.env.FSM_META_GRAPH_VERSION = 'v23.0';
  const seen: string[] = [];
  test.mock.method(globalThis, 'fetch', async (url: string, i: RequestInit) => {
    seen.push(url);
    assert.equal(new Headers(i.headers).get('authorization'), 'Bearer sample-page-token');
    assert.equal(new URLSearchParams(String(i.body)).get('message'), 'Service update');
    return Response.json({ id: '123_456' });
  });
  try {
    const ref = await new RemoteSocialProvider().publish(
      {} as import('pg').PoolClient,
      { tenantId: 'x', id: 'y', channel: 'facebook', objectId: '123', body: 'Service update', photos: [] },
      { channel: 'facebook', objectId: '123', name: 'Page', access: 'sample-page-token' }
    );
    assert.equal(ref, '123_456');
    assert.deepEqual(seen, ['https://graph.facebook.com/v23.0/123/feed']);
  } finally {
    if (restore) process.env.FSM_META_GRAPH_VERSION = restore;
    else delete process.env.FSM_META_GRAPH_VERSION;
  }
});
