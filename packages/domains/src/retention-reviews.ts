import type { PoolClient } from 'pg';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import {
  fieldCommand,
  fieldParent,
  label,
  uuid,
  fail,
  type FieldRecordContext
} from './field-records-access.ts';
import {
  retentionGuard,
  retentionNow,
  retentionClock,
  serviceMember,
  workerPermission
} from './retention-core.ts';
import { addressPermission } from './retention-campaigns.ts';
import { quoteSenderAvailable } from '../../connectors/src/quote-messenger.ts';
import {
  reviewDirectory,
  type ReviewDirectory,
  retentionOrigin
} from '../../connectors/src/review-directory.ts';
export async function connectReviewListing(
  db: PoolClient,
  c: FieldRecordContext,
  i: { commandId: string; locationId: string },
  directory: ReviewDirectory = reviewDirectory()
) {
  const t = c.actor.tenantId;
  retentionGuard(c, 'AP-050', 'write');
  const location = await directory.lookup(db, t, label(i.locationId, 100));
  if (!location.verified) fail('INVALID_INPUT', 'Verify this Google listing before requesting reviews.');
  return fieldCommand(db, c, i.commandId, 'review.listing.connect', i, async () => {
    const account = (
      await db.query(
        `INSERT INTO social_accounts(tenant_id,channel,provider_object_id,credential_vault_ref,verified_at) VALUES($1,'google_business',$2,$3,${retentionClock}) ON CONFLICT(tenant_id,channel,provider_object_id) DO UPDATE SET verified_at=excluded.verified_at,revoked_at=NULL RETURNING id`,
        [t, location.locationId, 'env:google-business/' + t]
      )
    ).rows[0];
    const existing = (
      await db.query(
        'SELECT id FROM business_profiles WHERE tenant_id=$1 AND social_account_id=$2 AND provider_location_id=$3 FOR UPDATE',
        [t, account.id, location.locationId]
      )
    ).rows[0];
    const profile = existing?.id ?? randomUUID();
    await db.query(
      `INSERT INTO business_profiles(tenant_id,id,social_account_id,provider_location_id,verification_state,display_name,review_url)
 VALUES($1,$2,$3,$4,'verified',$5,$6) ON CONFLICT(tenant_id,id) DO UPDATE SET verification_state='verified',display_name=excluded.display_name,review_url=excluded.review_url,updated_at=${retentionClock}`,
      [t, profile, account.id, location.locationId, location.title, location.reviewUrl]
    );
    return { id: profile, name: location.title };
  });
}
function googleReviewUrl(input: string) {
  const invalid = () => fail('INVALID_INPUT', 'Paste a valid HTTPS Google review link.');
  if (typeof input !== 'string' || input.length > 500 || !/^https:\/\/[^/@?#]+\//i.test(input) ||
      /[\s\p{Cc}\\]/u.test(input) || /%(?![\da-f]{2})/i.test(input) || /%([01][0-9a-f]|7f)/i.test(input)) return invalid();
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return invalid();
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.href.length > 500)
    return invalid();
  const trusted =
    (url.hostname === 'g.page' && /^\/r\/[^/]+/.test(url.pathname)) ||
    (url.hostname === 'search.google.com' && url.pathname === '/local/writereview' && !!url.searchParams.get('placeid')?.trim()) ||
    (url.hostname === 'maps.app.goo.gl' && url.pathname.length > 1) ||
    (['google.com', 'www.google.com'].includes(url.hostname) && /^\/maps(?:\/|$)/.test(url.pathname));
  return trusted ? url.href : invalid();
}

export async function saveDirectReviewUrl(
  db: PoolClient,
  c: FieldRecordContext,
  input: { commandId: string; businessName: string; reviewUrl: string }
) {
  retentionGuard(c, 'AP-050', 'write');
  if (!['owner', 'admin'].includes(c.policy.principal.role ?? ''))
    fail('FORBIDDEN', 'An owner or admin must configure the review link.');
  const tenant = c.actor.tenantId;
  const name = label(input.businessName, 200);
  const url = googleReviewUrl(input.reviewUrl);
  const location = 'direct:' + tenant;
  return fieldCommand(db, c, input.commandId, 'review.url.save', input, async () => {
    const account = (await db.query<{ id: string }>(
      `INSERT INTO social_accounts(tenant_id,channel,provider_object_id,credential_vault_ref,verified_at)
       VALUES($1,'google_business',$2,'direct:review-url',now())
       ON CONFLICT(tenant_id,channel,provider_object_id) DO UPDATE SET
         verified_at=excluded.verified_at,credential_vault_ref=excluded.credential_vault_ref,revoked_at=NULL
       RETURNING id`, [tenant, location]
    )).rows[0];
    // The account upsert serializes replacements. Keep the profile ID referenced by existing rules.
    const existing = (await db.query<{ id: string }>(
      `UPDATE business_profiles SET verification_state='verified',display_name=$4,review_url=$5,updated_at=now()
       WHERE tenant_id=$1 AND social_account_id=$2 AND provider_location_id=$3 RETURNING id`,
      [tenant, account.id, location, name, url]
    )).rows[0];
    const profile = existing ?? (await db.query<{ id: string }>(
      `INSERT INTO business_profiles(tenant_id,social_account_id,provider_location_id,verification_state,display_name,review_url)
       VALUES($1,$2,$3,'verified',$4,$5) RETURNING id`, [tenant, account.id, location, name, url]
    )).rows[0];
    return { id: profile.id, name };
  });
}

async function verifiedReviewNumber(db: PoolClient, tenant: string) {
  return (await db.query<{ verified: boolean }>(
    `SELECT EXISTS(SELECT FROM phone_numbers WHERE tenant_id=$1 AND registration_state='verified')
         OR EXISTS(SELECT 1 FROM communication_settings WHERE tenant_id=$1
                   AND sms_registration_state='verified' AND sms_from_e164 IS NOT NULL) AS verified`, [tenant]
  )).rows[0].verified;
}

export async function saveReviewRule(
  db: PoolClient,
  c: FieldRecordContext,
  i: {
    commandId: string;
    event: 'visit.completed' | 'job.closed' | 'invoice.paid';
    profileId: string;
    channel: 'sms' | 'email';
    delayMinutes: number;
    followupDays: number[];
    message: string;
    followupMessage: string;
    enabled: boolean;
  }
) {
  const t = c.actor.tenantId;
  retentionGuard(
    c,
    'AP-021',
    'write',
    undefined,
    addressPermission(true, await quoteSenderAvailable(t, i.channel, db))
  );
  if (
    !['visit.completed', 'job.closed', 'invoice.paid'].includes(i.event) ||
    !['sms', 'email'].includes(i.channel) ||
    !Number.isInteger(i.delayMinutes) ||
    i.delayMinutes < 0 ||
    i.delayMinutes > 90 * 1440 ||
    i.followupDays.length > 2 ||
    i.followupDays.some(
      (v, n) => !Number.isInteger(v) || v < 1 || v > 90 || (n > 0 && v <= i.followupDays[n - 1])
    )
  )
    fail('INVALID_INPUT', 'Use at most two increasing follow-up dates within 90 days.');
  if (i.channel === 'sms' && !(await verifiedReviewNumber(db, t)))
    fail('INVALID_INPUT', 'Verify a dedicated messaging number to customize text reminders.');
  const p = (
    await db.query(
      "SELECT FROM business_profiles b JOIN social_accounts a ON(a.tenant_id,a.id)=(b.tenant_id,b.social_account_id) WHERE b.tenant_id=$1 AND b.id=$2 AND b.verification_state='verified' AND b.review_url IS NOT NULL AND a.revoked_at IS NULL",
      [t, uuid(i.profileId)]
    )
  ).rowCount;
  if (!p) fail('INVALID_INPUT', 'Connect a verified Google listing.');
  return fieldCommand(
    db,
    c,
    i.commandId,
    'review.rule.save',
    i,
    async () =>
      (
        await db.query(
          `INSERT INTO review_request_rules(tenant_id,configured_by,profile_id,event_name,initial_channel,delay_minutes,follow_up_days,message,followup_message,enabled,activated_at)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,${retentionClock}) ON CONFLICT(tenant_id,event_name) DO UPDATE SET configured_by=excluded.configured_by,profile_id=excluded.profile_id,initial_channel=excluded.initial_channel,delay_minutes=excluded.delay_minutes,follow_up_days=excluded.follow_up_days,message=excluded.message,followup_message=excluded.followup_message,activated_at=CASE WHEN excluded.enabled AND NOT review_request_rules.enabled THEN excluded.activated_at ELSE review_request_rules.activated_at END,enabled=excluded.enabled RETURNING id`,
          [
            t,
            c.actor.memberId,
            i.profileId,
            i.event,
            i.channel,
            i.delayMinutes,
            i.followupDays,
            label(i.message, 3500),
            label(i.followupMessage, 3500),
            i.enabled
          ]
        )
      ).rows[0]
  );
}
export async function currentAddress(
  db: PoolClient,
  t: string,
  client: string,
  channel: 'email' | 'sms',
  marketing: boolean
) {
  const rows = await db.query(
    `SELECT c.contact_id id,c.address FROM fsm.retention_contacts c WHERE c.tenant_id=$1 AND c.client_id=$2 AND c.kind=$3
 AND coalesce((c.communication_preferences->>$4)::boolean,$5) AND (NOT $6 OR coalesce((c.communication_preferences->>'marketingAllowed')::boolean,false))
 AND NOT EXISTS(SELECT FROM channel_suppressions s WHERE s.tenant_id=c.tenant_id AND s.channel=$7 AND lower(s.address)=lower(c.address) AND s.resumed_at IS NULL)`,
    [
      t,
      client,
      channel === 'email' ? 'email' : 'phone',
      channel === 'email' ? 'emailAllowed' : 'smsAllowed',
      channel === 'email',
      marketing,
      channel
    ]
  );
  return rows.rows[0] as { id: string; address: string } | undefined;
}
export async function queueReview(
  db: PoolClient,
  t: string,
  eventId: string,
  topic: string,
  clientId: string,
  occurred: Date
) {
  const r = (
    await db.query(
      `SELECT r.*,p.review_url,extract(hour from ($3::timestamptz AT TIME ZONE ten.timezone)) AS local_hour FROM review_request_rules r
 JOIN tenants ten ON ten.id=r.tenant_id JOIN business_profiles p ON(p.tenant_id,p.id)=(r.tenant_id,r.profile_id)
 JOIN social_accounts a ON(a.tenant_id,a.id)=(p.tenant_id,p.social_account_id) WHERE r.tenant_id=$1 AND r.event_name=$2 AND r.enabled AND r.activated_at<=$3::timestamptz AND p.verification_state='verified' AND p.review_url IS NOT NULL AND a.verified_at IS NOT NULL AND a.revoked_at IS NULL`,
      [t, topic, occurred]
    )
  ).rows[0];
  if (!r) return;
  const c = await serviceMember(db, t, r.configured_by);
  if (!c) return;
  const client = await fieldParent(db, c, { kind: 'client', id: clientId });
  const channel = topic !== 'invoice.paid' && (r.local_hour < 8 || r.local_hour >= 20) ? 'email' : r.initial_channel,
    contact = await currentAddress(db, t, clientId, channel, false);
  if (!contact || !(await quoteSenderAvailable(t, channel, db)) ||
      (channel === 'sms' && !(await verifiedReviewNumber(db, t)))) return;
  await workerPermission(db, c, 'AP-020', 'write', client.target, eventId, addressPermission(true, true));
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [t + '/review/' + clientId]);
  const initial = new Date(occurred.getTime() + r.delay_minutes * 60000);
  if (
    (
      await db.query(
        'SELECT FROM review_asks WHERE tenant_id=$1 AND client_id=$2 AND dispatch_reserved_at IS NOT NULL AND next_eligible_at>$3 LIMIT 1',
        [t, clientId, await retentionNow(db)]
      )
    ).rowCount
  )
    return;
  const ask = randomUUID();
  const created = await db.query(
    `INSERT INTO review_asks(tenant_id,id,client_id,rule_id,source_event_id,initial_at,next_eligible_at,rule_activation) VALUES($1,$2,$3,$4,$5,$6,$6::timestamptz+interval '6 months',$7) ON CONFLICT DO NOTHING RETURNING id`,
    [t, ask, clientId, r.id, eventId, initial, r.activated_at]
  );
  if (!created.rowCount) return;
  for (const [seq, delay] of [0, ...r.follow_up_days].entries())
    await db.query(
      `INSERT INTO retention_deliveries(tenant_id,requested_by,client_id,contact_id,review_ask_id,reminder_no,channel,address,subject,body,due_at)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        t,
        c.actor.memberId,
        clientId,
        contact.id,
        ask,
        seq,
        channel,
        contact.address,
        seq ? 'Review reminder' : 'How was your service?',
        (seq ? r.followup_message : r.message) + '\n\n' + r.review_url,
        new Date(initial.getTime() + delay * 86400000)
      ]
    );
}
export async function trackingLink(
  db: PoolClient,
  t: string,
  id: string,
  existing: string | null,
  purpose: 'unsubscribe' | 'review'
) {
  const token = existing ?? randomBytes(32).toString('base64url');
  if (!existing)
    await db.query(
      'UPDATE retention_deliveries SET token_digest=$3,public_token=$4 WHERE tenant_id=$1 AND id=$2',
      [t, id, createHash('sha256').update(token).digest(), token]
    );
  return retentionOrigin() + '/r/retention/' + t + '/' + purpose + '/' + token;
}
export async function recordRecipientAction(
  db: PoolClient,
  t: string,
  token: string,
  purpose: 'unsubscribe' | 'review'
) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) fail('NOT_FOUND', 'Link unavailable.');
  const r = (
    await db.query(
      "SELECT id,channel,address,campaign_recipient_id,review_ask_id FROM retention_deliveries WHERE tenant_id=$1 AND token_digest=$2 AND state IN('accepted','delivered') FOR UPDATE",
      [t, createHash('sha256').update(token).digest()]
    )
  ).rows[0];
  if (!r) fail('NOT_FOUND', 'Link unavailable.');
  const at = await retentionNow(db);
  if (purpose === 'review' && r.review_ask_id) {
    await db.query(
      'UPDATE review_asks SET completed_at=coalesce(completed_at,$3) WHERE tenant_id=$1 AND id=$2',
      [t, r.review_ask_id, at]
    );
  } else if (purpose === 'unsubscribe' && r.campaign_recipient_id) {
    await db.query(
      "INSERT INTO channel_suppressions(tenant_id,address,channel,scope,suppressed_at,reason) VALUES($1,$2,$3,'marketing',$4,'Recipient unsubscribe') ON CONFLICT DO NOTHING",
      [t, r.address, r.channel, at]
    );
    await db.query(
      "INSERT INTO campaign_receipts(tenant_id,recipient_id,event_type,provider_event_id,occurred_at) VALUES($1,$2,'unsubscribed',$3,$4) ON CONFLICT DO NOTHING",
      [t, r.campaign_recipient_id, 'unsubscribe/' + r.id, at]
    );
  } else fail('NOT_FOUND', 'Link unavailable.');
  return { id: r.id };
}
