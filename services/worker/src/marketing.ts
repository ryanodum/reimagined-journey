import type { Pool, PoolClient } from 'pg';
import { randomUUID, randomBytes } from 'node:crypto';
import {
  claimMerchantPhoto,
  sendMerchantPhoto
} from '../../../packages/domains/src/marketing-profile-publishing.ts';
import {drainCampaignSteps} from './campaign-steps.ts';
import { drainCampaignDiagnostic } from '../../../packages/domains/src/marketing-sender.ts';
import { matchCampaign } from '../../../packages/domains/src/marketing-campaign-trigger.ts';
import { refreshMarketingDraft } from '../../../packages/domains/src/marketing-brand.ts';
import {
  retentionClock,
  serviceMember,
  workerPermission
} from '../../../packages/domains/src/retention-core.ts';
import { clientFileDetails, libraryPhotoPreview } from '../../../packages/domains/src/media-library.ts';
import { lockSocialDestination, readSocialGrant } from '../../../packages/domains/src/marketing-social.ts';
import { addressPermission } from '../../../packages/domains/src/retention-campaigns.ts';
import {
  socialProvider,
  socialHash,
  type SocialProvider,
  type SocialMessage,
} from '../../../packages/connectors/src/social-publishing.ts';
async function tx<T>(pool: Pool, t: string, f: (db: PoolClient) => Promise<T>) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SET LOCAL ROLE fsm_worker_runtime');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
    const result = await f(db);
    await db.query('COMMIT');
    return result;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
export async function drainMarketing(pool: Pool, t: string, provider: SocialProvider = socialProvider()) {
  const photo = await tx(pool, t, (db) => claimMerchantPhoto(db, t));
  if (photo) await tx(pool, t, (db) => sendMerchantPhoto(db, t, photo));
  let worked = await drainCampaignSteps(pool,t) || Boolean(photo);
  const item = await tx(pool, t, async (db) => {
    worked = (await refreshMarketingDraft(db, t)) || worked;
    worked = (await matchCampaign(db, t)) || worked;
    worked = (await drainCampaignDiagnostic(db, t)) || worked;
    // A process can lose its lease after the remote provider accepted the post.
    // Mark ambiguous remote sends for reconciliation instead of duplicating a public post.
    await db.query(
      "UPDATE social_posts SET status='missed',failure_reason='provider_receipt_unconfirmed',claim_id=NULL WHERE tenant_id=$1 AND status='sending' AND claim_expires_at<=statement_timestamp()",
      [t]
    );
    await db.query(
      'DELETE FROM social_public_photos WHERE tenant_id=$1 AND expires_at<=statement_timestamp()',
      [t]
    );
    const row = (
      await db.query(
        `SELECT p.id,p.body,p.account_id,p.approved_by,s.channel,s.provider_object_id,s.authorized_by,s.revoked_at,se.mode,se.cipher
  FROM social_posts p JOIN social_accounts s ON(s.tenant_id,s.id)=(p.tenant_id,p.account_id)
  JOIN social_secrets se ON(se.tenant_id,se.id)=(p.tenant_id,p.account_id)
  WHERE p.tenant_id=$1 AND p.status='scheduled' AND p.scheduled_at<=${retentionClock} ORDER BY p.scheduled_at,p.id LIMIT 1 FOR UPDATE OF p SKIP LOCKED`,
        [t]
      )
    ).rows[0];
    if (!row) return null;
    const member = await serviceMember(db, t, row.approved_by),
      authorizer = await serviceMember(db, t, row.authorized_by);
    const photos: SocialMessage['photos'] = [];
    try {
      if (!member || !authorizer || row.revoked_at || row.mode !== provider.mode) throw new Error();
      await workerPermission(
        db,
        member,
        'AP-035',
        'write',
        { id: t, tenantId: t },
        row.id,
        addressPermission(true, true)
      );
      const images = (
        await db.query(
          'SELECT asset_id,origin_key FROM social_post_media WHERE tenant_id=$1 AND post_id=$2 ORDER BY position',
          [t, row.id]
        )
      ).rows;
      if (row.channel === 'instagram' && !images.length) throw new Error();
      for (const p of images) {
        const source = await clientFileDetails(db, member, { assetId: p.asset_id, originKey: p.origin_key });
        const bytes = await libraryPhotoPreview(db, t, source),
          token = randomBytes(32).toString('base64url');
        const base =
            process.env.FSM_SOCIAL_MEDIA_ORIGIN ?? process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:4000',
          url = new URL('/r/social-media/' + t + '/' + token, base);
        if (provider.mode === 'production' && url.protocol !== 'https:') throw new Error();
        await db.query(
          "INSERT INTO social_public_photos(tenant_id,post_id,asset_id,token_digest,web_jpeg,expires_at) VALUES($1,$2,$3,$4,$5,statement_timestamp()+interval '1 hour')",
          [t, row.id, p.asset_id, socialHash(token), bytes]
        );
        photos.push({ id: p.asset_id, url: url.href });
      }
    } catch (e) {
      if ((e as { severity?: string }).severity === 'ERROR') throw e;
      await db.query(
        "UPDATE social_posts SET status='missed',failure_reason='authorization_or_media_unavailable' WHERE tenant_id=$1 AND id=$2",
        [t, row.id]
      );
      return null;
    }
    const claim = randomUUID();
    await db.query(
      "UPDATE social_posts SET status='sending',claim_id=$3,claim_expires_at=statement_timestamp()+interval '3 minutes' WHERE tenant_id=$1 AND id=$2",
      [t, row.id, claim]
    );
    const message: SocialMessage = {
      tenantId: t,
      id: row.id,
      channel: row.channel,
      objectId: row.provider_object_id,
      body: row.body,
      photos
    };
    return { claim, message, account: row.account_id as string };
  });
  if (!item) return worked;
  return tx(pool, t, async (db) => {
    // Reauthorize after committing the read grant for externally retrievable derivatives.
    await lockSocialDestination(db, t, item.account);
    const eligible = (
      await db.query(
        `SELECT p.id,p.approved_by,s.authorized_by,secret.mode,secret.cipher FROM social_posts p
         JOIN social_accounts s ON(s.tenant_id,s.id)=(p.tenant_id,p.account_id)
         JOIN social_secrets secret ON(secret.tenant_id,secret.id)=(s.tenant_id,s.id)
         WHERE p.tenant_id=$1 AND p.id=$2 AND p.claim_id=$3 AND p.status='sending' AND s.revoked_at IS NULL FOR UPDATE OF p`,
        [t, item.message.id, item.claim]
      )
    ).rows[0];
    if (!eligible) return false;
    const member = await serviceMember(db, t, eligible.approved_by),
      owner = await serviceMember(db, t, eligible.authorized_by);
    let ref: string | null = null,
      reason: string | null = null;
    if (!member || !owner || eligible.mode !== provider.mode) reason = 'authorization_revoked';
    else
      try {
        await workerPermission(
          db,
          member,
          'AP-035',
          'write',
          { id: t, tenantId: t },
          item.message.id,
          addressPermission(true, true)
        );
        ref = await provider.publish(db, item.message, readSocialGrant(t, item.account, eligible.mode, eligible.cipher));
      } catch (e) {
        if ((e as { severity?: string }).severity === 'ERROR') throw e;
        reason =
          (e as { code?: string }).code === 'FORBIDDEN'
            ? 'authorization_revoked'
            : 'provider_receipt_unconfirmed';
      }
    await db.query(
      `UPDATE social_posts SET status=$4,failure_reason=$5,provider_post_id=$6,sent_at=CASE WHEN $6::text IS NOT NULL THEN ${retentionClock} END,claim_id=NULL WHERE tenant_id=$1 AND id=$2 AND claim_id=$3`,
      [t, item.message.id, item.claim, ref ? 'sent' : 'missed', reason, ref]
    );
    return true;
  });
}
