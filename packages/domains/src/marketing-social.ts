import type { PoolClient } from 'pg';
import { randomBytes, randomUUID, createCipheriv, createDecipheriv } from 'node:crypto';
import { retentionGuard, retentionNow } from './retention-core.ts';
import {
  fieldCommand,
  uuid,
  label,
  fail,
  type FieldRecordContext,
  type FieldScopeContext
} from './field-records-access.ts';
import { currentBrand, marketingCopy } from './marketing-brand.ts';
import { addressPermission } from './retention-campaigns.ts';
import { clientFileDetails } from './media-library.ts';
import { saveCampaign } from './retention-campaigns.ts';
import {
  socialProvider,
  LocalSocialProvider,
  socialHash,
  type SocialGrant,
  type SocialDriver,
  type SocialChannel
} from '../../connectors/src/social-publishing.ts';

function vault() {
  const key = Buffer.from(process.env.FSM_SOCIAL_VAULT_KEY ?? '', 'base64');
  if (key.length !== 32) throw new Error('Configure a 32-byte social credential encryption key.');
  return key;
}
function protect(t: string, id: string, g: SocialGrant, mode: string) {
  if (mode === 'simulator') return Buffer.from(JSON.stringify(g));
  const iv = randomBytes(12),
    c = createCipheriv('aes-256-gcm', vault(), iv);
  c.setAAD(Buffer.from(t + '/' + id));
  const bytes = Buffer.concat([c.update(JSON.stringify(g)), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), bytes]);
}
export function readSocialGrant(t: string, id: string, mode: string, blob: Buffer): SocialGrant {
  if (mode === 'simulator') {
    if (process.env.NODE_ENV === 'production') throw new Error('Local account disabled in production.');
    return JSON.parse(blob.toString());
  }
  const c = createDecipheriv('aes-256-gcm', vault(), blob.subarray(0, 12));
  c.setAAD(Buffer.from(t + '/' + id));
  c.setAuthTag(blob.subarray(12, 28));
  return JSON.parse(Buffer.concat([c.update(blob.subarray(28)), c.final()]).toString());
}
export async function startSocialConsent(
  db: PoolClient,
  c: FieldRecordContext,
  driver: SocialDriver,
  feature = 'AP-032'
) {
  if (!['google', 'meta'].includes(driver)) fail('INVALID_INPUT', 'Choose a social provider.');
  retentionGuard(c, feature, 'write');
  const p = socialProvider(),
    state = randomBytes(32).toString('base64url');
  const url = p.authorize(driver, state);
  await db.query(
    "INSERT INTO social_consent_states(tenant_id,member_id,driver,mode,state_digest,expires_at,feature_id) VALUES($1,$2,$3,$4,$5,statement_timestamp()+interval '10 minutes',$6)",
    [c.actor.tenantId, c.actor.memberId, driver, p.mode, socialHash(state), feature]
  );
  return { url };
}
export async function finishSocialConsent(
  db: PoolClient,
  c: FieldRecordContext,
  i: { state: string; code?: string; simulate?: boolean }
) {
  const t = c.actor.tenantId,
    p = socialProvider();
  if (!/^[A-Za-z_0-9-]{43}$/.test(i.state)) fail('INVALID_INPUT', 'Invalid social consent state.');
  const state = (
    await db.query(
      'SELECT id,driver,mode,feature_id FROM social_consent_states WHERE tenant_id=$1 AND member_id=$2 AND state_digest=$3 AND consumed_at IS NULL AND expires_at>statement_timestamp() FOR UPDATE',
      [t, c.actor.memberId, socialHash(i.state)]
    )
  ).rows[0];
  if (!state || state.mode !== p.mode)
    fail('NOT_FOUND', 'Consent expired or belongs to another staff member.');
  retentionGuard(c, state.feature_id, 'write');
  let code = i.code;
  if (i.simulate) {
    if (!(p instanceof LocalSocialProvider)) fail('FORBIDDEN', 'Local consent is unavailable.');
    code = await p.consent(db, t, state.id);
  }
  if (!code || code.length > 2048) fail('INVALID_INPUT', 'Missing authorization code.');
  let grants: SocialGrant[];
  try {
    grants = await p.exchange(db, t, state.id, state.driver, code);
  } catch {
    fail('INVALID_INPUT', 'The provider could not authorize a publishing destination.');
  }
  for (const g of grants) {
    const a = (
      await db.query(
        "INSERT INTO social_accounts(tenant_id,channel,provider_object_id,credential_vault_ref,verified_at,display_name,authorized_by) VALUES($1,$2,$3,'social_vault',statement_timestamp(),$4,$5) ON CONFLICT(tenant_id,channel,provider_object_id) DO UPDATE SET verified_at=excluded.verified_at,display_name=excluded.display_name,authorized_by=excluded.authorized_by,revoked_at=NULL,credential_vault_ref='social_vault' RETURNING id",
        [t, g.channel, g.objectId, g.name, c.actor.memberId]
      )
    ).rows[0].id;
    await db.query(
      'INSERT INTO social_secrets(tenant_id,id,mode,cipher) VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,id) DO UPDATE SET mode=excluded.mode,cipher=excluded.cipher',
      [t, a, p.mode, protect(t, a, g, p.mode)]
    );
    if (g.channel === 'google_business') {
      const parts = g.objectId.split('/'),
        loc = p.mode === 'simulator' ? g.objectId : parts[3],
        account = p.mode === 'simulator' ? 'local' : parts[1];
      const existing = (
        await db.query(
          'SELECT id FROM business_profiles WHERE tenant_id=$1 AND provider_location_id=$2 ORDER BY updated_at DESC LIMIT 1 FOR UPDATE',
          [t, loc]
        )
      ).rows[0];
      const profile = existing?.id ?? randomUUID(),
        url =
          g.reviewUrl ??
          (p.mode === 'simulator'
            ? (process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:4000') + '/r/google-listing/' + t + '/' + loc
            : null);
      await db.query(
        "INSERT INTO business_profiles(tenant_id,id,social_account_id,provider_location_id,provider_account,verification_state,display_name,review_url) VALUES($1,$2,$3,$4,$5,'verified',$6,$7) ON CONFLICT(tenant_id,id) DO UPDATE SET social_account_id=excluded.social_account_id,provider_account=excluded.provider_account,verification_state='verified',display_name=excluded.display_name,review_url=excluded.review_url,revision=business_profiles.revision+1,updated_at=statement_timestamp()",
        [t, profile, a, loc, account, g.name, url]
      );
      if (p.mode === 'simulator')
        await db.query(
          'INSERT INTO retention_sim_locations(tenant_id,location_id,title,verified) VALUES($1,$2,$3,true) ON CONFLICT DO NOTHING',
          [t, loc, g.name]
        );
    }
  }
  await db.query(
    'UPDATE social_consent_states SET consumed_at=statement_timestamp() WHERE tenant_id=$1 AND id=$2',
    [t, state.id]
  );
  return { id: state.id, count: grants.length };
}
export async function lockSocialDestination(db: PoolClient, tenant: string, account: string) {
  await db.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('social.destination/'||$1::text||'/'||$2::text,0))",
    [tenant, account]
  );
}
export async function disconnectSocial(db: PoolClient, c: FieldRecordContext, id: string) {
  retentionGuard(c, 'AP-032', 'write');
  const t = c.actor.tenantId;
  await lockSocialDestination(db, t, uuid(id));
  if (
    !(
      await db.query(
        'UPDATE social_accounts SET revoked_at=statement_timestamp() WHERE tenant_id=$1 AND id=$2 AND revoked_at IS NULL',
        [t, uuid(id)]
      )
    ).rowCount
  )
    fail('NOT_FOUND', 'Publishing destination unavailable.');
  await db.query(
    `UPDATE social_posts SET status=CASE status WHEN 'sending' THEN 'missed' ELSE 'cancelled' END,
       failure_reason=CASE status WHEN 'sending' THEN 'provider_receipt_unconfirmed' END,claim_id=NULL,claim_expires_at=NULL,
       revision=revision+1 WHERE tenant_id=$1 AND account_id=$2 AND status IN ('scheduled','sending')`,
    [t, id]
  );
  return { id };
}
export async function socialAccounts(db: PoolClient, c: FieldScopeContext) {
  retentionGuard(c, 'AP-036', 'read');
  return (
    await db.query(
      "SELECT id,display_name name,channel FROM social_accounts WHERE tenant_id=$1 AND revoked_at IS NULL AND credential_vault_ref='social_vault' ORDER BY display_name,channel",
      [c.actor.tenantId]
    )
  ).rows;
}
async function destination(db: PoolClient, t: string, id: string) {
  const account = (
    await db.query(
      "SELECT s.id,s.channel,s.display_name name FROM social_accounts s JOIN members m ON(m.tenant_id,m.id)=(s.tenant_id,s.authorized_by) WHERE s.tenant_id=$1 AND s.id=$2 AND s.revoked_at IS NULL AND m.state='active' AND s.credential_vault_ref='social_vault'",
      [t, uuid(id)]
    )
  ).rows[0];
  if (!account) fail('NOT_FOUND', 'Reconnect this publishing destination.');
  return account as { id: string; channel: SocialChannel; name: string };
}
export interface PostPhoto {
  assetId: string;
  originKey: string;
}
export interface SocialDraftInput {
  commandId: string;
  id?: string;
  expectedRevision: number;
  accountId: string;
  body: string;
  photos: PostPhoto[];
  approvePhotoUsage: boolean;
}
export async function saveSocialPost(db: PoolClient, c: FieldRecordContext, i: SocialDraftInput) {
  retentionGuard(c, 'AP-034', 'write');
  const t = c.actor.tenantId,
    acct = await destination(db, t, i.accountId),
    text = label(
      i.body,
      acct.channel === 'google_business' ? 1500 : acct.channel === 'instagram' ? 2200 : 9000
    );
  if (
    !Array.isArray(i.photos) ||
    i.photos.length > 10 ||
    new Set(i.photos.map((v) => v.assetId)).size !== i.photos.length ||
    (i.photos.length && !i.approvePhotoUsage)
  )
    fail('INVALID_INPUT', 'Confirm publication rights for up to ten distinct photos.');
  return fieldCommand(db, c, i.commandId, 'marketing.social.draft', i, async () => {
    const id = i.id ? uuid(i.id) : randomUUID(),
      brand = await currentBrand(db, t);
    const photos = await Promise.all(
      i.photos.map(async (p) => {
        const x = await clientFileDetails(db, c, p);
        if (!x.mimeType.startsWith('image/')) fail('INVALID_INPUT', 'Choose an image file.');
        return x;
      })
    );
    const result = i.id
      ? await db.query(
          "UPDATE social_posts SET body=$4,revision=revision+1,generation_prompt=NULL,status='draft',scheduled_at=NULL,approved_by=NULL,account_id=$5 WHERE tenant_id=$1 AND id=$2 AND revision=$3 AND status IN('draft','scheduled','missed','cancelled') RETURNING revision",
          [t, id, i.expectedRevision, text, acct.id]
        )
      : i.expectedRevision === 0
        ? await db.query(
            "INSERT INTO social_posts(tenant_id,id,account_id,author_id,brand_version_id,body,status) VALUES($1,$2,$3,$4,$5,$6,'draft') RETURNING revision",
            [t, id, acct.id, c.actor.memberId, brand.id, text]
          )
        : null;
    if (!result?.rowCount) fail('CONFLICT', 'The current post cannot be changed using that revision.');
    await db.query('DELETE FROM social_post_media WHERE tenant_id=$1 AND post_id=$2', [t, id]);
    for (const [n, p] of photos.entries())
      await db.query(
        'INSERT INTO social_post_media(tenant_id,post_id,asset_id,position,source_client_id,origin_key) VALUES($1,$2,$3,$4,$5,$6)',
        [t, id, p.id, n, p.clientId, p.originKey]
      );
    return { id, revision: result.rows[0].revision };
  });
}
export async function generateSocialPosts(
  db: PoolClient,
  c: FieldRecordContext,
  i: { commandId: string; accountIds: string[]; prompt: string; email: boolean }
) {
  retentionGuard(c, 'AP-033', 'write');
  if (!i.accountIds.length || i.accountIds.length > 12 || new Set(i.accountIds).size !== i.accountIds.length)
    fail('INVALID_INPUT', 'Choose up to twelve distinct destinations.');
  const prompt = label(i.prompt, 1200),
    t = c.actor.tenantId,
    brand = await currentBrand(db, t);
  return fieldCommand(db, c, i.commandId, 'marketing.social.generate', i, async () => {
    const siblings = randomUUID();
    for (const account of i.accountIds) {
      const a = await destination(db, t, account),
        body = await marketingCopy(t, a.channel, prompt, brand);
      await db.query(
        "INSERT INTO social_posts(tenant_id,account_id,author_id,brand_version_id,sibling_group_id,body,status,generation_prompt) VALUES($1,$2,$3,$4,$5,$6,'draft',$7)",
        [t, a.id, c.actor.memberId, brand.id, siblings, body, prompt]
      );
    }
    if (i.email) {
      retentionGuard(c, 'AP-014', 'write');
      const copy = await marketingCopy(t, 'email', prompt, brand),
        campaign = await saveCampaign(db, c, {
          commandId: randomUUID(),
          expectedRevision: 0,
          name: prompt.slice(0, 120),
          subject: prompt.slice(0, 180),
          body: copy,
          filters: [],
          includeIds: [],
          excludeIds: []
        });
      await db.query(
        'UPDATE campaign_drafts SET generation_prompt=$3,brand_version_id=$4 WHERE tenant_id=$1 AND id=$2',
        [t, campaign.id, prompt, brand.id]
      );
    }
    return { id: siblings, count: i.accountIds.length + (i.email ? 1 : 0) };
  });
}
export async function scheduleSocial(
  db: PoolClient,
  c: FieldRecordContext,
  i: { commandId: string; id: string; expectedRevision: number; scheduledAt?: string | null; cancel: boolean }
) {
  const t = c.actor.tenantId;
  return fieldCommand(db, c, i.commandId, 'marketing.social.schedule', i, async () => {
    const post = (
      await db.query(
        'SELECT account_id,status,revision,EXISTS(SELECT FROM social_post_media p WHERE(p.tenant_id,p.post_id)=(s.tenant_id,s.id)) photos FROM social_posts s WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
        [t, uuid(i.id)]
      )
    ).rows[0];
    if (
      !post ||
      post.revision !== i.expectedRevision ||
      !['draft', 'scheduled', 'missed'].includes(post.status)
    )
      fail('CONFLICT', 'The post is already published, claimed or changed.');
    retentionGuard(c, 'AP-035', 'write', undefined, addressPermission(true, true));
    const a = i.cancel ? null : await destination(db, t, post.account_id);
    if (a?.channel === 'instagram' && !post.photos)
      fail('INVALID_INPUT', 'Instagram requires a photo with publication rights.');
    const now = await retentionNow(db),
      due = i.scheduledAt ? new Date(i.scheduledAt) : now;
    if (!Number.isFinite(due.getTime()) || due.getTime() < now.getTime() - 60000)
      fail('INVALID_INPUT', 'Select a future publication time.');
    await db.query(
      'UPDATE social_posts SET status=$3,scheduled_at=$4,approved_by=$5,revision=revision+1,failure_reason=NULL WHERE tenant_id=$1 AND id=$2',
      [t, i.id, i.cancel ? 'cancelled' : 'scheduled', i.cancel ? null : due, c.actor.memberId]
    );
    return { id: i.id, revision: post.revision + 1 };
  });
}
export async function socialPosts(
  db: PoolClient,
  c: FieldScopeContext,
  i: { state?: string; search?: string; limit?: number; offset?: number }
) {
  retentionGuard(c, 'AP-036', 'read');
  const n = i.limit ?? 50,
    o = i.offset ?? 0;
  if (
    !Number.isInteger(n) ||
    n < 1 ||
    n > 100 ||
    !Number.isSafeInteger(o) ||
    o < 0 ||
    (i.search?.length ?? 0) > 200
  )
    fail('INVALID_INPUT', 'Invalid post search.');
  return (
    await db.query(
      `SELECT p.id,p.account_id AS "accountId",p.body,p.status,p.revision,p.generation_prompt AS "generationPrompt",p.provider_post_id AS "providerRef",p.failure_reason AS reason,to_char(p.scheduled_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "scheduledAt",s.channel,s.display_name name FROM social_posts p JOIN social_accounts s ON(s.tenant_id,s.id)=(p.tenant_id,p.account_id) WHERE p.tenant_id=$1 AND($2::text IS NULL OR p.status=$2) AND($3::text IS NULL OR strpos(lower(p.body),lower($3))>0) ORDER BY coalesce(p.scheduled_at,'infinity') DESC,p.id LIMIT $4 OFFSET $5`,
      [c.actor.tenantId, i.state || null, i.search || null, n, o]
    )
  ).rows;
}

export async function publishingPhotos(db: PoolClient, c: FieldScopeContext, id: string) {
  retentionGuard(c, 'AP-036', 'read');
  const t = c.actor.tenantId,
    links = (
      await db.query(
        'SELECT asset_id,origin_key FROM social_post_media WHERE tenant_id=$1 AND post_id=$2 ORDER BY position',
        [t, uuid(id)]
      )
    ).rows;
  const images = [];
  for (const p of links) {
    const image = await clientFileDetails(db, c, { assetId: p.asset_id, originKey: p.origin_key });
    images.push({ assetId: image.id, originKey: image.originKey, name: image.name });
  }
  return images;
}
