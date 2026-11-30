import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { fail, fieldCommand, uuid, label, type FieldRecordContext } from './field-records-access.ts';
import { retentionGuard, retentionNow } from './retention-core.ts';
import { currentBrand, marketingCopy } from './marketing-brand.ts';
import {
  merchantProvider,
  type MerchantAccount,
  type MerchantDetails
} from '../../connectors/src/merchant.ts';
import { readSocialGrant } from './marketing-social.ts';
export async function merchant(
  db: PoolClient,
  c: Pick<FieldRecordContext, 'actor'> | { actor: { tenantId: string } },
  profile: string
) {
  const t = c.actor.tenantId;
  const r = (
    await db.query(
      `SELECT p.id,p.provider_location_id location,p.provider_account account,p.verification_state,p.social_account_id,s.credential_vault_ref,s.authorized_by,m.state member_state,secret.mode,secret.cipher
 FROM business_profiles p JOIN social_accounts s ON(s.tenant_id,s.id)=(p.tenant_id,p.social_account_id) LEFT JOIN members m ON(m.tenant_id,m.id)=(s.tenant_id,s.authorized_by)
 LEFT JOIN social_secrets secret ON(secret.tenant_id,secret.id)=(s.tenant_id,s.id) WHERE p.tenant_id=$1 AND p.id=$2 AND s.revoked_at IS NULL`,
      [t, uuid(profile)]
    )
  ).rows[0];
  if (!r || r.verification_state !== 'verified' || (r.authorized_by && r.member_state !== 'active'))
    fail('NOT_FOUND', 'Reconnect a verified Google Business Profile.');
  let a: MerchantAccount = { tenantId: t, id: profile, location: r.location, account: r.account ?? 'local' },
    mode = r.mode;
  if (mode) {
    const g = readSocialGrant(t, r.social_account_id, mode, r.cipher);
    a = {
      ...a,
      refresh: g.refresh,
      clientId: process.env.FSM_GOOGLE_SOCIAL_CLIENT_ID,
      clientSecret: process.env.FSM_GOOGLE_SOCIAL_CLIENT_SECRET
    };
  } else {
    mode =
      process.env.FSM_GOOGLE_BUSINESS_MODE ??
      (process.env.NODE_ENV === 'production' ? 'production' : 'simulator');
    if (mode === 'production') {
      const config = JSON.parse(process.env.FSM_GOOGLE_BUSINESS_ACCOUNTS ?? '{}')[t];
      if (!config?.accountId)
        fail('INVALID_INPUT', 'Configure the Google Business account ID for this listing.');
      a = {
        ...a,
        account: config.accountId,
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        refresh: config.refreshToken
      };
    }
  }
  return { a, rail: merchantProvider(mode), mode };
}
export async function merchantProfiles(db: PoolClient, c: FieldRecordContext) {
  retentionGuard(c, 'AP-050', 'read');
  const local =
    process.env.NODE_ENV !== 'production' &&
    (process.env.FSM_GOOGLE_BUSINESS_MODE ?? 'simulator') === 'simulator';
  return (
    await db.query(
      'SELECT ($2::boolean AND verification_state=\'pending\' AND provider_account=\'local\') IS TRUE AS "localPending",id,display_name name,description,categories,services,revision,verification_state state,booking_form_id AS "bookingFormId" FROM business_profiles WHERE tenant_id=$1 ORDER BY display_name,id',
      [c.actor.tenantId, local]
    )
  ).rows;
}
export async function merchantForms(db: PoolClient, c: FieldRecordContext) {
  retentionGuard(c, 'AP-052', 'read');
  return (
    await db.query(
      "SELECT f.id,f.name FROM booking_forms f JOIN intake_links l ON(l.tenant_id,l.form_id)=(f.tenant_id,f.id) WHERE f.tenant_id=$1 AND f.status='published' AND f.booking_type IN('assessment','service') ORDER BY name",
      [c.actor.tenantId]
    )
  ).rows;
}
export async function saveMerchantDetails(
  db: PoolClient,
  c: FieldRecordContext,
  i: {
    commandId: string;
    profileId: string;
    expectedRevision: number;
    title: string;
    description: string;
    category: string;
    services: string[];
  }
) {
  retentionGuard(c, 'AP-051', 'write');
  const { a, rail } = await merchant(db, c, i.profileId);
  if (
    !/^categories\/gcid:[a-z\d_]{2,90}$/.test(i.category) ||
    !Array.isArray(i.services) ||
    i.services.length > 100 ||
    new Set(i.services).size !== i.services.length
  )
    fail('INVALID_INPUT', 'Enter a Google category resource and up to 100 distinct services.');
  const d: MerchantDetails = {
    title: label(i.title, 160),
    description: label(i.description, 750),
    category: i.category,
    services: i.services.map((x) => label(x, 120))
  };
  return fieldCommand(db, c, i.commandId, 'merchant.details', i, async () => {
    const p = (
      await db.query(
        'UPDATE business_profiles SET display_name=$4,description=$5,categories=ARRAY[$6::text],services=$7,revision=revision+1,updated_at=statement_timestamp() WHERE tenant_id=$1 AND id=$2 AND revision=$3 RETURNING revision',
        [a.tenantId, a.id, i.expectedRevision, d.title, d.description, d.category, d.services]
      )
    ).rows[0];
    if (!p) fail('CONFLICT', 'Refresh the listing before changing its details.');
    await rail.update(db, a, d);
    return { id: a.id, revision: p.revision };
  });
}
export async function linkMerchantForm(
  db: PoolClient,
  c: FieldRecordContext,
  i: { commandId: string; profileId: string; formId: string }
) {
  retentionGuard(c, 'AP-052', 'write');
  const { a, rail, mode } = await merchant(db, c, i.profileId);
  const link = (
    await db.query(
      "SELECT l.public_token FROM booking_forms f JOIN intake_links l ON(l.tenant_id,l.form_id)=(f.tenant_id,f.id) WHERE f.tenant_id=$1 AND f.id=$2 AND f.status='published' AND f.booking_type IN('assessment','service')",
      [a.tenantId, uuid(i.formId)]
    )
  ).rows[0];
  if (!link) fail('INVALID_INPUT', 'Choose a published scheduling form.');
  const url = new URL(
    '/book/' + encodeURIComponent(link.public_token),
    process.env.FSM_SITES_ORIGIN ?? 'http://127.0.0.1:3101'
  );
  if (mode === 'production' && url.protocol !== 'https:')
    fail('INVALID_INPUT', 'Configure the public booking origin.');
  return fieldCommand(db, c, i.commandId, 'merchant.booking', i, async () => {
    await rail.booking(db, a, url.href);
    await db.query(
      'UPDATE business_profiles SET booking_form_id=$3,revision=revision+1 WHERE tenant_id=$1 AND id=$2',
      [a.tenantId, a.id, i.formId]
    );
    return { id: a.id };
  });
}
export async function reviewsInbox(db: PoolClient, c: FieldRecordContext, profileId: string) {
  retentionGuard(c, 'AP-022', 'read');
  await merchant(db, c, profileId);
  return (
    await db.query(
      'SELECT id,author_display author,rating,body,reply_draft AS "draft",published_reply AS "reply" FROM google_reviews WHERE tenant_id=$1 AND profile_id=$2 ORDER BY reviewed_at DESC,id',
      [c.actor.tenantId, profileId]
    )
  ).rows;
}
export async function syncMerchantReviews(
  db: PoolClient,
  c: FieldRecordContext,
  i: { commandId: string; profileId: string }
) {
  retentionGuard(c, 'AP-022', 'write');
  const { a, rail } = await merchant(db, c, i.profileId);
  return fieldCommand(db, c, i.commandId, 'merchant.reviews.sync', i, async () => {
    const xs = await rail.feedback(db, a);
    for (const r of xs)
      await db.query(
        `INSERT INTO google_reviews(tenant_id,profile_id,provider_review_id,author_display,rating,body,reviewed_at,published_reply)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(tenant_id,profile_id,provider_review_id) DO UPDATE SET author_display=excluded.author_display,rating=excluded.rating,body=excluded.body,reviewed_at=excluded.reviewed_at,published_reply=excluded.published_reply`,
        [a.tenantId, a.id, r.ref, r.author, r.rating, r.body, r.reviewedAt, r.reply]
      );
    return { id: a.id, count: xs.length };
  });
}
export async function merchantReviewResponse(
  db: PoolClient,
  c: FieldRecordContext,
  i: { commandId: string; reviewId: string; body?: string; tone?: string; publish: boolean }
) {
  const t = c.actor.tenantId;
  retentionGuard(c, i.publish ? 'AP-022' : 'AP-023', 'write');
  return fieldCommand(db, c, i.commandId, 'merchant.review.respond', i, async () => {
    const r = (
      await db.query(
        'SELECT id,profile_id,provider_review_id,author_display,rating,body FROM google_reviews WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
        [t, uuid(i.reviewId)]
      )
    ).rows[0];
    if (!r) fail('NOT_FOUND', 'Review unavailable.');
    const { a, rail, mode } = await merchant(db, c, r.profile_id);
    const voice = i.tone ?? 'friendly';
    if (!['professional', 'friendly', 'energetic'].includes(voice))
      fail('INVALID_INPUT', 'Choose a reply tone.');
    let text: string;
    if (i.body) text = label(i.body, 1024);
    else if (i.publish) fail('INVALID_INPUT', 'Review the reply before publishing.');
    else if (mode === 'simulator' && (process.env.FSM_MARKETING_TEXT_PROVIDER ?? 'simulator') === 'simulator')
      text =
        r.rating >= 4
          ? (voice === 'professional'
              ? 'Thank you for your feedback, '
              : voice === 'energetic'
                ? 'We appreciate your review, '
                : 'Thanks so much, ') +
            r.author_display +
            '. We are glad the service met your expectations.'
          : 'Thank you for sharing your experience, ' +
            r.author_display +
            '. Please get in touch so our team can understand and address your concerns.';
    else
      text = await marketingCopy(
        t,
        'google_business',
        'Write a direct ' +
          voice +
          ' reply to this customer review. Review: ' +
          String(r.body).slice(0, 1000),
        await currentBrand(db, t),
        [{ label: 'Star rating', value: String(r.rating) }]
      );
    text = [...text].slice(0, 1024).join('');
    if (i.publish) await rail.reply(db, a, r.provider_review_id, text);
    await db.query(
      'UPDATE google_reviews SET reply_draft=$3,published_reply=CASE WHEN $4 THEN $3 ELSE published_reply END,replied_at=CASE WHEN $4 THEN statement_timestamp() ELSE replied_at END WHERE tenant_id=$1 AND id=$2',
      [t, r.id, text, i.publish]
    );
    return { id: r.id, name: text };
  });
}
export async function compareMerchant(
  db: PoolClient,
  c: FieldRecordContext,
  i: { commandId: string; profileId: string; placeId: string }
) {
  retentionGuard(c, 'AP-024', 'write');
  const { a, rail } = await merchant(db, c, i.profileId);
  const place = label(i.placeId, 240);
  return fieldCommand(db, c, i.commandId, 'merchant.competitor', i, async () => {
    await db.query('SELECT id FROM business_profiles WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [
      a.tenantId,
      a.id
    ]);
    const benchmark = await rail.benchmark(db, a, place);
    let id = (
      await db.query(
        'SELECT id FROM review_competitors WHERE tenant_id=$1 AND profile_id=$2 AND place_id=$3',
        [a.tenantId, a.id, place]
      )
    ).rows[0]?.id;
    if (!id) {
      const slot = (
        await db.query(
          'SELECT n FROM generate_series(1,10) n WHERE NOT EXISTS(SELECT FROM review_competitors WHERE tenant_id=$1 AND profile_id=$2 AND slot=n) ORDER BY n LIMIT 1',
          [a.tenantId, a.id]
        )
      ).rows[0]?.n;
      if (!slot) fail('CONFLICT', 'All ten competitor slots are occupied.');
      id = randomUUID();
      await db.query(
        'INSERT INTO review_competitors(tenant_id,id,profile_id,slot,place_id,display_name) VALUES($1,$2,$3,$4,$5,$6)',
        [a.tenantId, id, a.id, slot, place, benchmark.name]
      );
    }
    await db.query(
      'INSERT INTO competitor_observations(tenant_id,competitor_id,observed_at,rating,review_count) VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,competitor_id,observed_at) DO UPDATE SET rating=excluded.rating,review_count=excluded.review_count',
      [a.tenantId, id, await retentionNow(db), benchmark.score, benchmark.reviews]
    );
    return { id };
  });
}
export async function merchantBenchmarks(db: PoolClient, c: FieldRecordContext, profileId: string) {
  retentionGuard(c, 'AP-024', 'read');
  await merchant(db, c, profileId);
  return (
    await db.query(
      `SELECT c.id,c.display_name name,c.place_id AS "placeId",o.rating::float8 rating,o.review_count AS reviews
 FROM review_competitors c JOIN LATERAL(SELECT rating,review_count FROM competitor_observations o WHERE(o.tenant_id,o.competitor_id)=(c.tenant_id,c.id) ORDER BY observed_at DESC LIMIT 1)o ON true
 WHERE c.tenant_id=$1 AND c.profile_id=$2 ORDER BY c.slot`,
      [c.actor.tenantId, profileId]
    )
  ).rows;
}
export async function benchmarkInsight(db: PoolClient, c: FieldRecordContext, profileId: string) {
  retentionGuard(c, 'AP-025', 'read');
  const rows = await merchantBenchmarks(db, c, profileId),
    ours = await reviewsInbox(db, c, profileId);
  if (!rows.length) fail('INVALID_INPUT', 'Collect a competitor observation first.');
  const rating = ours.length ? ours.reduce((s, x) => s + x.rating, 0) / ours.length : null,
    average = rows.reduce((s, x) => s + x.rating, 0) / rows.length,
    counts = rows.reduce((s, x) => s + x.reviews, 0) / rows.length;
  const data = [
    { label: 'Merchant reviews', value: String(ours.length) },
    { label: 'Merchant rating', value: rating?.toFixed(1) ?? 'No reviews' },
    { label: 'Competitors', value: String(rows.length) },
    { label: 'Average competitor rating', value: average.toFixed(1) },
    { label: 'Average competitor review count', value: counts.toFixed(1) }
  ];
  const chosen =
    process.env.FSM_MARKETING_TEXT_PROVIDER ??
    (process.env.NODE_ENV === 'production' ? 'openai' : 'simulator');
  if (chosen === 'simulator' && process.env.NODE_ENV !== 'production')
    return (
      'Your listing has ' +
      ours.length +
      ' reviews' +
      (rating == null ? '' : ' averaging ' + rating.toFixed(1) + ' stars') +
      '. The ' +
      rows.length +
      ' tracked competitors average ' +
      average.toFixed(1) +
      ' stars and ' +
      counts.toFixed(0) +
      ' reviews. ' +
      (ours.length < counts
        ? 'Invite recent customers to review completed work.'
        : 'Reply promptly and monitor rating changes.')
    );
  const { assistantTextRail } = await import('../../connectors/src/assistant-llm.ts');
  return (
    await assistantTextRail(
      chosen as import('../../connectors/src/assistant-llm.ts').AssistantProvider
    ).complete({
      tenantId: c.actor.tenantId,
      requestId: randomUUID(),
      purpose: 'marketing',
      instructions: 'Compare the supplied ratings and counts. Recommend one action supported by the numbers.',
      prompt: 'How does our listing compare?',
      evidence: data
    })
  ).text;
}
