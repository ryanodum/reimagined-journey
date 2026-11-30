import type { PoolClient } from 'pg';
import { rankMarketingCandidates } from './marketing-recommendations.ts';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { retentionOrigin } from '../../connectors/src/review-directory.ts';
import { merchantProvider, type MerchantAccount } from '../../connectors/src/merchant.ts';
import { merchant } from './marketing-merchant.ts';
import {
  fieldParent,
  fieldCommand,
  uuid,
  label,
  fail,
  type FieldRecordContext,
  type FieldScopeContext
} from './field-records-access.ts';
import { retentionGuard, serviceMember, workerPermission } from './retention-core.ts';
import { clientFileDetails, libraryPhotoInput } from './media-library.ts';
import { jobMarketingPhotos } from './marketing-showcases.ts';
const hash = (s: string) => createHash('sha256').update(s).digest();
interface ListingNew {
  commandId: string;
  displayName: string;
  category: string;
  street: string;
  city: string;
  region: string;
  postalCode: string;
  country: string;
  phone: string;
}
export async function createMerchantProfile(db: PoolClient, c: FieldRecordContext, i: ListingNew) {
  const t = c.actor.tenantId;
  retentionGuard(c, 'AP-050', 'write');
  if (
    !/^categories\/gcid:[a-z\d_]{2,90}$/.test(i.category) ||
    !/^\+[1-9]\d{5,14}$/.test(i.phone) ||
    !/^[A-Z]{2}$/.test(i.country)
  )
    fail('INVALID_INPUT', 'Enter a valid category, E.164 phone number and country code.');
  const fields = {
    ...i,
    commandId: uuid(i.commandId),
    displayName: label(i.displayName, 160),
    street: label(i.street, 160),
    city: label(i.city, 80),
    region: label(i.region, 80),
    postalCode: label(i.postalCode, 30),
    tenantId: t
  };
  const mode =
      process.env.FSM_GOOGLE_BUSINESS_MODE ??
      (process.env.NODE_ENV === 'production' ? 'production' : 'simulator'),
    provider = merchantProvider(mode);
  return fieldCommand(db, c, i.commandId, 'merchant.create', i, async () => {
    const profileId = randomUUID();
    let a: MerchantAccount = { tenantId: t, id: profileId, location: 'new', account: 'local' };
    if (mode === 'production') {
      const conf = JSON.parse(process.env.FSM_GOOGLE_BUSINESS_ACCOUNTS ?? '{}')[t];
      if (!conf?.accountId || !conf.refreshToken)
        fail('INVALID_INPUT', 'Authorize a Google Business parent account before creating a listing.');
      a = {
        ...a,
        account: conf.accountId,
        refresh: conf.refreshToken,
        clientId: conf.clientId,
        clientSecret: conf.clientSecret
      };
    }
    const created = await provider.create(db, a, fields),
      account = (
        await db.query(
          "INSERT INTO social_accounts(tenant_id,channel,provider_object_id,credential_vault_ref,display_name,authorized_by) VALUES($1,'google_business',$2,$3,$4,$5) ON CONFLICT(tenant_id,channel,provider_object_id) DO UPDATE SET display_name=excluded.display_name,authorized_by=excluded.authorized_by,revoked_at=NULL RETURNING id",
          [t, created.location, 'env:google-business/' + t, created.title, c.actor.memberId]
        )
      ).rows[0];
    await db.query(
      "INSERT INTO business_profiles(tenant_id,id,display_name,categories,social_account_id,provider_location_id,provider_account,verification_state) VALUES($1,$2,$3,ARRAY[$4::text],$5,$6,$7,'pending')",
      [t, profileId, created.title, i.category, account.id, created.location, a.account]
    );
    return { id: profileId, revision: 1, name: created.location };
  });
}
export async function confirmLocalListing(db: PoolClient, c: FieldRecordContext, id: string) {
  if (
    process.env.NODE_ENV === 'production' ||
    (process.env.FSM_GOOGLE_BUSINESS_MODE ?? 'simulator') !== 'simulator'
  )
    fail('NOT_FOUND', 'Local verification unavailable.');
  const t = c.actor.tenantId;
  retentionGuard(c, 'AP-050', 'write');
  const r = (
    await db.query(
      "SELECT provider_location_id location,social_account_id account FROM business_profiles WHERE tenant_id=$1 AND id=$2 AND verification_state='pending' AND provider_account='local' FOR UPDATE",
      [t, uuid(id)]
    )
  ).rows[0];
  if (!r) fail('NOT_FOUND', 'Choose a locally pending listing.');
  await db.query('UPDATE retention_sim_locations SET verified=true WHERE tenant_id=$1 AND location_id=$2', [
    t,
    r.location
  ]);
  await db.query(
    'UPDATE social_accounts SET verified_at=statement_timestamp() WHERE tenant_id=$1 AND id=$2',
    [t, r.account]
  );
  await db.query(
    "UPDATE business_profiles SET verification_state='verified',review_url=$3,revision=revision+1 WHERE tenant_id=$1 AND id=$2",
    [t, id, retentionOrigin() + '/r/google-listing/' + t + '/' + r.location]
  );
  return { id };
}
async function authority(db: PoolClient, c: FieldScopeContext, job: string, write: boolean) {
  const src = await fieldParent(db, c, { kind: 'job', id: job });
  if (!src.proof.allowed) fail('FORBIDDEN', 'Job unavailable.');
  const facts = {
    requiredChecks: [
      { kind: 'parent_media' as const, featureId: src.proof.featureId, targetId: src.proof.targetId }
    ],
    nestedChecks: [{ kind: 'parent_media' as const, decision: src.proof }]
  };
  retentionGuard(c, 'AP-053', write ? 'write' : 'read', src.target, facts);
  return { target: src.target, facts };
}
export async function profilePhotoOptions(db: PoolClient, c: FieldRecordContext, id: string) {
  await merchant(db, c, id);
  const t = c.actor.tenantId,
    candidates = (
      await db.query(
        "SELECT id,title FROM jobs WHERE tenant_id=$1 AND status='closed' ORDER BY created_at DESC,id LIMIT 50",
        [t]
      )
    ).rows,
    out = [];
  for (const j of candidates) {
    try {
      await authority(db, c, j.id, false);
      const done = (
        await db.query(
          'SELECT asset_id FROM profile_photo_recommendations WHERE tenant_id=$1 AND profile_id=$2 AND job_id=$3',
          [t, id, j.id]
        )
      ).rows;
      for (const photo of await jobMarketingPhotos(db, c, j.id)) {
        if (done.some((r) => r.asset_id === photo.assetId)) continue;
        out.push({ ...photo, jobId: j.id, title: j.title, reason: 'Photo from completed ' + j.title + '.' });
      }
    } catch (e) {
      if (!['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
    }
  }
  return rankMarketingCandidates(
    t,
    'profile photo',
    out.map((v) => ({ value: v, title: v.title, reason: v.reason, photos: [v.name] }))
  );
}
export async function decideProfilePhoto(
  db: PoolClient,
  c: FieldRecordContext,
  i: {
    commandId: string;
    profileId: string;
    jobId: string;
    assetId: string;
    originKey: string;
    approve: boolean;
    confirmRights: boolean;
  }
) {
  const t = c.actor.tenantId;
  await merchant(db, c, i.profileId);
  await authority(db, c, uuid(i.jobId), true);
  const options = await jobMarketingPhotos(db, c, i.jobId);
  if (!options.some((p) => p.assetId === uuid(i.assetId) && p.originKey === i.originKey))
    fail('NOT_FOUND', 'This photo is unavailable for the completed job.');
  return fieldCommand(db, c, i.commandId, 'merchant.photo.decide', i, async () => {
    if (i.approve && !i.confirmRights)
      fail('INVALID_INPUT', 'Confirm the rights to post this customer photo.');
    const r = (
      await db.query(
        "INSERT INTO profile_photo_recommendations(tenant_id,profile_id,job_id,asset_id,reason,decision,decided_by) SELECT $1,$2,id,$4,'Photo from completed work',CASE WHEN $5 THEN 'approved' ELSE 'declined' END,$6 FROM jobs WHERE tenant_id=$1 AND id=$3 AND status='closed' ON CONFLICT DO NOTHING RETURNING id",
        [t, uuid(i.profileId), i.jobId, i.assetId, i.approve, c.actor.memberId]
      )
    ).rows[0];
    if (!r) fail('CONFLICT', 'The photo has already been reviewed or the job reopened.');
    if (i.approve) {
      const picture = await clientFileDetails(db, c, i),
        image = (await libraryPhotoInput(db, t, picture)).jpeg,
        token = randomBytes(32).toString('base64url');
      await db.query(
        "INSERT INTO profile_publication_jobs(tenant_id,recommendation_id,profile_id,asset_id,origin_key,requested_by,token,token_digest,web_image,state,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'queued',statement_timestamp()+interval '1 day')",
        [t, r.id, i.profileId, i.assetId, i.originKey, c.actor.memberId, token, hash(token), image]
      );
    }
    return { id: r.id };
  });
}
export async function claimMerchantPhoto(db: PoolClient, t: string) {
  await db.query(
    "UPDATE profile_publication_jobs SET state='missed',failure='provider_receipt_unconfirmed' WHERE tenant_id=$1 AND state='sending' AND claim_expires_at<=statement_timestamp()",
    [t]
  );
  const r = (
    await db.query(
      "SELECT id FROM profile_publication_jobs WHERE tenant_id=$1 AND state='queued' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED",
      [t]
    )
  ).rows[0];
  if (!r) return null;
  await db.query(
    "UPDATE profile_publication_jobs SET state='sending',claim_expires_at=statement_timestamp()+interval '3 minutes',expires_at=statement_timestamp()+interval '1 hour' WHERE tenant_id=$1 AND id=$2",
    [t, r.id]
  );
  return r.id as string;
}
export async function sendMerchantPhoto(db: PoolClient, t: string, id: string) {
  const r = (
    await db.query(
      "SELECT p.id,p.profile_id,p.asset_id,p.origin_key,p.requested_by,p.token,r.id rec,r.job_id FROM profile_publication_jobs p JOIN profile_photo_recommendations r ON(r.tenant_id,r.id)=(p.tenant_id,p.recommendation_id) WHERE p.tenant_id=$1 AND p.id=$2 AND p.state='sending' FOR UPDATE OF p",
      [t, id]
    )
  ).rows[0];
  if (!r) return;
  const c = await serviceMember(db, t, r.requested_by);
  let ref: string | null = null;
  if (c)
    try {
      const auth = await authority(db, c, r.job_id, true);
      await workerPermission(db, c, 'AP-053', 'write', auth.target, id, auth.facts);
      await clientFileDetails(db, c, { assetId: r.asset_id, originKey: r.origin_key });
      const { rail, a } = await merchant(db, c, r.profile_id);
      ref = await rail.photo(db, a, retentionOrigin() + '/r/merchant-photo/' + t + '/' + r.token, id);
    } catch (e) {
      if ((e as { severity?: string }).severity === 'ERROR') throw e;
    }
  await db.query(
    "UPDATE profile_publication_jobs SET state=CASE WHEN $3::text IS NULL THEN 'missed' ELSE 'published' END,remote_id=$3,failure=CASE WHEN $3::text IS NULL THEN 'authorization_or_provider_unconfirmed' END WHERE tenant_id=$1 AND id=$2",
    [t, id, ref]
  );
  if (ref)
    await db.query(
      "UPDATE profile_photo_recommendations SET decision='published',provider_photo_id=$3 WHERE tenant_id=$1 AND id=$2",
      [t, r.rec, ref]
    );
}
export async function readMerchantPhoto(db: PoolClient, t: string, token: string) {
  const r = (
    await db.query(
      "SELECT id,asset_id,origin_key,requested_by,profile_id FROM profile_publication_jobs WHERE tenant_id=$1 AND token_digest=$2 AND state IN('sending','published') AND expires_at>statement_timestamp()",
      [t, hash(token)]
    )
  ).rows[0];
  if (!r) return null;
  const c = await serviceMember(db, t, r.requested_by);
  if (!c) return null;
  try {
    await merchant(db, c, r.profile_id);
    await clientFileDetails(db, c, { assetId: r.asset_id, originKey: r.origin_key });
  } catch (e) {
    if (['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) return null;
    throw e;
  }
  return (
    await db.query<{ web_image: Buffer }>(
      'SELECT web_image FROM profile_publication_jobs WHERE tenant_id=$1 AND id=$2',
      [t, r.id]
    )
  ).rows[0].web_image;
}
