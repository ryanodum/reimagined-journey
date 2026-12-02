import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { drainSitePublications } from '../../services/worker/src/websites.ts';
import { siteSuffix } from '../../packages/domains/src/websites.ts';
test('Paid sites publish immutable reviewed pages, serve current embeds and scoped chat booking, and activate verified Entri/IONOS hostnames', async (testContext) => {
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    worker = new Pool({
      connectionString: process.env.FSM_TEST_DATABASE_URL,
      options: '-c role=fsm_worker_runtime'
    }),
    appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL }),
    t = randomUUID(),
    owner = randomUUID(),
    identity = randomUUID(),
    email = identity + '@example.test',
    pwd = randomUUID(),
    sub = 'field-' + randomUUID().slice(0, 8),
    host = sub + '.' + siteSuffix(),
    old = process.env.FSM_API_ORIGIN;
  let app: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    await fixture.query(
      "INSERT INTO tenants(id,display_name,country,currency,timezone)VALUES($1,'Juniper Care','US','USD','UTC')",
      [t]
    );
    await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      identity,
      email,
      await hashPassword(pwd)
    ]);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at)VALUES($1,$2,$3,'Website owner','owner','active',now())",
      [t, owner, identity]
    );
    await fixture.query(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)VALUES($1,'Grow',1,'paid','month_to_month',tstzrange(now()-interval '1 day',null,'[)'),9000)",
      [t]
    );
    await fixture.query(
      "INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount)VALUES($1,'marketing_suite',tstzrange(now()-interval '1 day',null,'[)'),9900)",
      [t]
    );
    app = await buildServer({ appPool, identityPool });
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    process.env.FSM_API_ORIGIN = origin;
    const login = await fetch(origin + '/v1/session/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: t, email, password: pwd })
    });
    assert.equal(login.status, 200);
    const token = (await login.json()).accessToken;
    async function gql(q: string, v: Record<string, unknown> = {}, error?: string) {
      const r = await fetch(origin + '/api/graphql/2026-11-01', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: JSON.stringify({ query: q, variables: v })
        }),
        j = await r.json();
      assert.equal(r.status, 200, JSON.stringify(j));
      if (error) {
        assert.equal(j.errors?.[0]?.extensions?.code, error, JSON.stringify(j));
        return null;
      }
      assert(!j.errors, JSON.stringify(j));
      return j.data;
    }
    const shape = 'id siteId version state revision subdomain theme pages{id slug nav sections position}';
    async function mutation(
      op: string,
      type: string,
      input: Record<string, unknown>,
      fields = shape,
      error?: string
    ) {
      return (
        await gql(
          'mutation($i:' + type + '!){' + op + '(input:$i)' + (fields ? '{' + fields + '}' : '') + '}',
          { i: input },
          error
        )
      )?.[op];
    }
    const generation = {
      commandId: randomUUID(),
      subdomain: sub,
      story: 'Family-owned juniper care with Saturday service.',
      serviceNames: ['Trimming']
    };
    await mutation(
      'generateBusinessSite',
      'SiteGeneration',
      { ...generation, story: 'a'.repeat(1001) },
      shape,
      'INVALID_INPUT'
    );
    const storySite = await mutation('generateBusinessSite','SiteGeneration',{
      commandId: randomUUID(), subdomain: 'story-' + sub.slice(0,45),
      story: 'Family-owned business. Our services include juniper trimming, lawn mowing and gutter cleaning.'
    });
    assert.deepEqual(storySite.pages.map((p: { slug: string }) => p.slug), ['home','juniper-trimming','lawn-mowing','gutter-cleaning']);
    let r = await mutation('generateBusinessSite', 'SiteGeneration', generation);
    assert.equal((await mutation('generateBusinessSite', 'SiteGeneration', generation)).id, r.id);
    assert.equal(r.pages.length, 2);
    assert.equal((await fetch(origin + '/public/sites/' + host + '/pages/home')).status, 404);
    const home = r.pages[0].id,
      svc = r.pages[1].id,
      key = () => ({ commandId: randomUUID(), releaseId: r.id, expectedVersion: r.version });
    await mutation(
      'reorderSiteNavigation',
      'SiteNavigation',
      {
        ...key(),
        pages: [
          { id: home, parentId: svc, slug: 'home', nav: 'Home' },
          { id: svc, parentId: home, slug: 'trimming', nav: 'Trimming' }
        ]
      },
      shape,
      'INVALID_INPUT'
    );
    r = await mutation('reorderSiteNavigation', 'SiteNavigation', {
      ...key(),
      pages: [
        { id: home, slug: 'home', nav: 'Juniper home' },
        { id: svc, parentId: home, slug: 'trimming', nav: 'Juniper trimming' }
      ]
    });
    const day = new Date(Date.now() + 86400000);
    const date = day.toISOString().slice(0, 10);
    const service = (
      await mutation(
        'setBookableService',
        'SetBookableServiceInput',
        {
          commandId: randomUUID(),
          name: 'Juniper service',
          durationMinutes: 30,
          published: true,
          quantityAllowed: false,
          unitPriceMinor: '6900'
        },
        'id'
      )
    ).id;
    const question = randomUUID();
    const form = await mutation(
      'publishBookingForm',
      'PublishBookingFormInput',
      {
        commandId: randomUUID(),
        name: 'Book juniper care',
        slug: 'juniper-care',
        bookingType: 'service',
        approvalRequired: false,
        timezone: 'UTC',
        pages: [
          { heading: 'Visit', questions: [{ id: question, label: 'Access', kind: 'text', required: true }] }
        ],
        serviceIds: [service],
        workWindows: [
          { memberId: owner, isoWeekday: day.getUTCDay() || 7, localStart: '09:00', localEnd: '10:00' }
        ]
      },
      'formId version token'
    );
    const review = randomUUID(),
      profile = randomUUID(),
      social = randomUUID();
    await fixture.query(
      "INSERT INTO social_accounts(tenant_id,id,channel,provider_object_id,credential_vault_ref,verified_at)VALUES($1,$2,'google_business',$3,'test-vault',now())",
      [t, social, randomUUID()]
    );
    await fixture.query(
      "INSERT INTO business_profiles(tenant_id,id,social_account_id,verification_state,display_name)VALUES($1,$2,$3,'verified','Juniper')",
      [t, profile, social]
    );
    await fixture.query(
      "INSERT INTO google_reviews(tenant_id,id,profile_id,provider_review_id,author_display,rating,body,reviewed_at)VALUES($1,$2,$3,$4,'Riley',5,'Good communication.',now())",
      [t, review, profile, randomUUID()]
    );
    const bytes = await readFile(new URL('./fixtures/inspection-flower.jpg', import.meta.url));
    const image = await mutation(
      'uploadSiteImage',
      'SiteImage',
      { commandId: randomUUID(), releaseId: r.id, base64: bytes.toString('base64'), alt: 'Juniper hedge' },
      ''
    );
    const sections = [
      {
        kind: 'hero',
        heading: 'Juniper care',
        body: 'Family owned',
        button: { label: 'Trimming', page: 'trimming' }
      },
      { kind: 'faq', items: [{ title: 'When do you trim junipers?', body: 'Saturday morning.' }] },
      { kind: 'gallery', images: [{ id: image, alt: 'Hedge' }] },
      { kind: 'form', formId: form.formId },
      { kind: 'reviews', reviewIds: [review] }
    ];
    await mutation(
      'editSiteSections',
      'SiteSections',
      { ...key(), pageId: home, sections: [{ kind: 'text', body: '<script>unsafe content</script>' }] },
      shape,
      'INVALID_INPUT'
    );
    await mutation(
      'editSiteSections',
      'SiteSections',
      {
        ...key(),
        pageId: home,
        sections: [{ kind: 'hero', button: { label: 'Visit', page: 'https://example.org' } }]
      },
      shape,
      'INVALID_INPUT'
    );
    r = await mutation('configureSiteEmbeds', 'SiteSections', { ...key(), pageId: home, sections });
    r = await mutation('editPageMetadata', 'SiteMetadata', {
      ...key(),
      pageId: home,
      title: 'Juniper care on Saturdays',
      description: 'Schedule trimming at your property.'
    });
    r = await mutation('editSiteTheme', 'SiteTheme', {
      ...key(),
      theme: { businessName: 'Juniper', accent: '#254d38', font: 'serif', logoId: image },
      chatEnabled: true
    });
    const snapshot = r;
    r = await mutation('submitSiteForPublication', 'SiteRevision', key());
    assert.equal(r.state, 'review');
    assert.equal(await drainSitePublications(worker, t), 1);
    const path = '/public/sites/' + host;
    const live = await fetch(origin + path + '/pages/home');
    assert.equal(live.status, 200, await live.clone().text());
    const page = await live.json();
    assert.equal(page.pageTitle, 'Juniper care on Saturdays');
    assert.equal(page.sections[3].form.token, form.token);
    assert.equal(page.sections[4].reviews[0].author, 'Riley');
    assert.equal(page.theme.logoId, image);
    assert.equal((await fetch(origin + path + '/image/' + image)).headers.get('content-type'), 'image/webp');
    assert.equal((await fetch(origin + path + '/image/' + randomUUID())).status, 404);
    await fixture.query('UPDATE social_accounts SET revoked_at=now() WHERE tenant_id=$1 AND id=$2', [
      t,
      social
    ]);
    assert.deepEqual((await (await fetch(origin + path + '/pages/home')).json()).sections[4].reviews, []);
    const json = async (url: string, body: unknown, bearer?: string) =>
      fetch(origin + url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(bearer ? { authorization: 'Bearer ' + bearer } : {})
        },
        body: JSON.stringify(body)
      });
    const sessionKey = randomBytes(32).toString('base64url'),
      visitorKey = randomBytes(32).toString('base64url'),
      viewId = randomUUID();
    const track = await json(path + '/visits', {
      slug: 'home',
      consent: true,
      sessionKey,
      visitorKey,
      viewId,
      source: 'Search'
    });
    assert.equal(track.status, 200, await track.clone().text());
    const tracked = await track.json();
    const chat = await json(path + '/chat', {});
    assert.equal(chat.status, 200, await chat.clone().text());
    const secret = (await chat.json()).token;
    const prompt = { commandId: randomUUID(), text: 'When do you trim junipers?' };
    const answer = await json(path + '/chat/messages', prompt, secret);
    assert.equal(answer.status, 200, await answer.clone().text());
    assert.match((await answer.json()).text, /Saturday morning/);
    assert.equal((await json(path + '/chat/messages', prompt, 'x')).status, 403);
    const choices = await json('/public/forms/' + form.token + '/slots', {
      fromDay: date,
      days: 1,
      services: [{ serviceId: service, quantity: 1 }],
      latitude: 43,
      longitude: -79
    });
    assert.equal(choices.status, 200, await choices.clone().text());
    const result = await choices.json(),
      slot = (Array.isArray(result) ? result : result.slots)[0];
    assert(slot);
    const submit = {
      submissionKey: randomUUID(),
      version: form.version,
      name: 'Real chat visitor',
      email: 'visitor-' + randomUUID() + '@example.test',
      summary: 'Trim junipers',
      address: { line: '10 Cedar Road', city: 'Boston', country: 'US', latitude: 43, longitude: -79 },
      answers: { [question]: 'Open gate' },
      services: [{ serviceId: service, quantity: 1 }],
      booking: { startsAt: slot.startsAt, memberId: slot.memberId }
    };
    const booked = await json(path + '/chat/forms/' + form.token + '/requests', submit, secret);
    assert.equal(booked.status, 200, await booked.clone().text());
    const receipt = await booked.json();
    assert(receipt.booking.visitId);
    const conversion = await json(path + '/visits/' + tracked.visitId + '/receipt', {
      visitToken: tracked.visitToken,
      sessionKey,
      formToken: form.token,
      requestId: receipt.requestId,
      receiptToken: receipt.receiptToken
    });
    assert.equal(conversion.status, 204, await conversion.text());
    const performance = (await gql('{marketingPerformance{visits90 visitors90 requests90}}'))
      .marketingPerformance;
    assert.deepEqual(performance, { visits90: 1, visitors90: 1, requests90: 1 });
    assert.equal(
      (await (await json(path + '/chat/forms/' + form.token + '/requests', submit, secret)).json()).requestId,
      receipt.requestId
    );
    assert.equal((await json(path + '/chat/messages', prompt, secret)).status, 200);
    assert.equal(
      (await json(path + '/chat/messages', { commandId: randomUUID(), text: 'A new question.' }, secret))
        .status,
      409
    );
    assert.equal(
      (await fixture.query('SELECT count(*)::int n FROM receptionist_charges WHERE tenant_id=$1', [t]))
        .rows[0].n,
      0
    );
    assert.equal(
      (
        await fixture.query(
          "SELECT booking_visit_id FROM receptionist_conversations WHERE tenant_id=$1 AND channel='site_chat'",
          [t]
        )
      ).rows[0].booking_visit_id,
      receipt.booking.visitId
    );
    const id = await mutation(
      'orderSiteDomain',
      'SiteHostname',
      {
        commandId: randomUUID(),
        siteId: snapshot.siteId,
        hostname: sub + '.example.com',
        method: 'ionos',
        approvePartnerBilling: true
      },
      'id state'
    );
    const session = (await gql('mutation($id:ID!){openSiteDomainSetup(id:$id)}', { id: id.id }))
      .openSiteDomainSetup;
    assert.equal(session.mode, 'simulator');
    assert.equal(session.records[0].type, 'TXT');
    const claimed = sub + '.example.com';
    const simulate = 'mutation($id:ID!){simulateSiteDns(id:$id,dns:true,certificate:true){state}}';
    assert.equal((await gql(simulate, { id: id.id })).simulateSiteDns.state, 'verified');
    assert.equal((await fetch(origin + '/public/sites/' + claimed + '/pages/home')).status, 404);
    for (let n = 0; n < 2; n++)
      assert(
        (await gql('mutation($id:ID!){simulateSitePurchase(id:$id)}', { id: id.id })).simulateSitePurchase
      );
    assert.equal(
      (await gql('mutation($id:ID!){verifySiteHostname(id:$id){state}}', { id: id.id })).verifySiteHostname
        .state,
      'active'
    );
    assert.equal((await fetch(origin + '/public/sites/' + claimed + '/pages/home')).status, 200);
    assert.equal(
      (
        await fixture.query(
          'SELECT count(*)::int n FROM site_domain_events WHERE tenant_id=$1 AND domain_id=$2',
          [t, id.id]
        )
      ).rows[0].n,
      2
    );
    r = (
      await gql('mutation($c:ID!,$r:ID!){forkSiteRevision(commandId:$c,releaseId:$r){' + shape + '}}', {
        c: randomUUID(),
        r: r.id
      })
    ).forkSiteRevision;
    const saved = r.pages[0];
    r = await mutation('editSiteSections', 'SiteSections', { ...key(), pageId: saved.id, sections: [] });
    r = await mutation('submitSiteForPublication', 'SiteRevision', key());
    await drainSitePublications(worker, t);
    assert.equal(
      (await gql('query($id:ID!){previewSiteRelease(id:$id){state reviewReason}}', { id: r.id }))
        .previewSiteRelease.state,
      'rejected'
    );
    assert.equal((await (await fetch(origin + path + '/pages/home')).json()).revision, 1);
    const mode = process.env.FSM_SITE_MODERATION_MODE;
    const priorKey = process.env.FSM_OPENAI_API_KEY;
    const originalFetch = globalThis.fetch;
    let upstream = 401;
    const moderation = testContext.mock.method(
      globalThis,
      'fetch',
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === 'https://api.openai.com/v1/moderations')
          return Response.json({}, { status: upstream });
        return originalFetch(input, init);
      }
    );
    async function resubmit() {
      r = (
        await gql('mutation($c:ID!,$r:ID!){forkSiteRevision(commandId:$c,releaseId:$r){' + shape + '}}', {
          c: randomUUID(),
          r: snapshot.id
        })
      ).forkSiteRevision;
      r = await mutation('submitSiteForPublication', 'SiteRevision', key());
    }
    try {
      process.env.FSM_SITE_MODERATION_MODE = 'openai';
      process.env.FSM_OPENAI_API_KEY = 'test-local-moderation';
      await resubmit();
      assert.equal(await drainSitePublications(worker, t), 1);
      let detail = (await gql('query($id:ID!){previewSiteRelease(id:$id){state reviewReason}}', { id: r.id }))
        .previewSiteRelease;
      assert.equal(detail.state, 'rejected');
      assert.match(detail.reviewReason, /Contact support/);
      upstream = 503;
      await resubmit();
      for (let i = 1; i <= 4; i++) {
        await fixture.query('UPDATE site_releases SET next_review_at=now() WHERE tenant_id=$1 AND id=$2', [
          t,
          r.id
        ]);
        await drainSitePublications(worker, t);
        detail = (await gql('query($id:ID!){previewSiteRelease(id:$id){state reviewReason}}', { id: r.id }))
          .previewSiteRelease;
        assert.equal(detail.state, i < 4 ? 'review' : 'rejected');
        assert.match(detail.reviewReason, i < 4 ? /retry is scheduled/ : /Retry publication/);
      }
      assert.equal((await (await fetch(origin + path + '/pages/home')).json()).revision, 1);
    } finally {
      moderation.mock.restore();
      if (mode === undefined) delete process.env.FSM_SITE_MODERATION_MODE;
      else process.env.FSM_SITE_MODERATION_MODE = mode;
      if (priorKey === undefined) delete process.env.FSM_OPENAI_API_KEY;
      else process.env.FSM_OPENAI_API_KEY = priorKey;
    }
    await resubmit();
    assert.equal(await drainSitePublications(worker, t), 1);
    assert.equal((await (await fetch(origin + path + '/pages/home')).json()).revision, r.revision);
    await fixture.query(
      "UPDATE subscriptions SET state='trial',valid_during=tstzrange(now()-interval '1 day',now()+interval '12 days','[)') WHERE tenant_id=$1",
      [t]
    );
    assert.equal((await fetch(origin + path + '/pages/home')).status, 404);
    r = (
      await gql('mutation($c:ID!,$r:ID!){forkSiteRevision(commandId:$c,releaseId:$r){' + shape + '}}', {
        c: randomUUID(),
        r: r.id
      })
    ).forkSiteRevision;
    await mutation('submitSiteForPublication', 'SiteRevision', key(), shape, 'FORBIDDEN');
  } finally {
    if (old === undefined) delete process.env.FSM_API_ORIGIN;
    else process.env.FSM_API_ORIGIN = old;
    if (app) await app.close();
    await Promise.all([fixture.end(), worker.end(), appPool.end(), identityPool.end()]);
  }
});
