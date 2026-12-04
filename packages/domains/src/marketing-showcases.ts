import type { PoolClient } from 'pg';
import { rankMarketingCandidates } from './marketing-recommendations.ts';
import { randomUUID } from 'node:crypto';
import type { PolicyDecision } from '../../policy/src/index.ts';
import {
  fail,
  fieldCommand,
  fieldParent,
  uuid,
  label,
  type FieldRecordContext,
  type FieldScopeContext
} from './field-records-access.ts';
import { clientFileDetails, libraryPhotoPreview } from './media-library.ts';
import { retentionGuard, serviceMember } from './retention-core.ts';
import { currentBrand, marketingCopy } from './marketing-brand.ts';
import { saveSocialPost, scheduleSocial, type PostPhoto } from './marketing-social.ts';
import { saveCampaign } from './retention-campaigns.ts';
function evidence(proof: PolicyDecision) {
  if (!proof.allowed) fail('FORBIDDEN', 'The showcase source is unavailable.');
  return {
    requiredChecks: [{ kind: 'parent_media' as const, featureId: proof.featureId, targetId: proof.targetId }],
    nestedChecks: [{ kind: 'parent_media' as const, decision: proof }]
  };
}
async function source(
  db: PoolClient,
  c: FieldScopeContext,
  jobId: string | null,
  reviewId: string | null,
  feature: string,
  action: 'read' | 'write'
) {
  const t = c.actor.tenantId;
  if (jobId) {
    const job = await fieldParent(db, c, { kind: 'job', id: uuid(jobId) });
    retentionGuard(c, feature, action, job.target, evidence(job.proof));
    return job;
  }
  if (!reviewId) fail('INVALID_INPUT', 'Choose one completed job or five-star review.');
  const id = uuid(reviewId),
    r = (
      await db.query(
        `SELECT g.id FROM google_reviews g JOIN business_profiles b ON(b.tenant_id,b.id)=(g.tenant_id,g.profile_id) JOIN social_accounts a ON(a.tenant_id,a.id)=(b.tenant_id,b.social_account_id) WHERE g.tenant_id=$1 AND g.id=$2 AND g.rating=5 AND b.verification_state='verified' AND a.revoked_at IS NULL`,
        [t, uuid(reviewId)]
      )
    ).rows[0];
  if (!r) fail('NOT_FOUND', 'A visible five-star review is required.');
  const target = { tenantId: t, id };
  const proof = retentionGuard(c, 'AP-022', 'read', target);
  retentionGuard(c, feature, action, target, evidence(proof));
  return null;
}
export async function jobMarketingPhotos(db: PoolClient, c: FieldScopeContext, job: string) {
  const t = c.actor.tenantId,
    refs = (
      await db.query(
        `SELECT o.asset_id,o.origin_key FROM fsm.library_origins o JOIN media_assets a ON(a.tenant_id,a.id)=(o.tenant_id,o.asset_id) WHERE o.tenant_id=$1 AND a.scan_state='ready' AND a.mime_type LIKE 'image/%' AND ((o.parent_kind='job' AND o.parent_id=$2) OR(o.parent_kind='visit' AND EXISTS(SELECT FROM visits v WHERE(v.tenant_id,v.id)=(o.tenant_id,o.parent_id) AND v.job_id=$2))) ORDER BY a.created_at,o.origin_key LIMIT 50`,
        [t, job]
      )
    ).rows;
  const found: { assetId: string; originKey: string; name: string }[] = [];
  for (const ref of refs) {
    if (found.some((x) => x.assetId === ref.asset_id)) continue;
    try {
      const x = await clientFileDetails(db, c, { assetId: ref.asset_id, originKey: ref.origin_key });
      found.push({ assetId: x.id, originKey: x.originKey, name: x.name });
    } catch (e) {
      if (!['NOT_FOUND', 'FORBIDDEN'].includes((e as { code: string }).code)) throw e;
    }
  }
  return found;
}
export async function suggestShowcases(db: PoolClient, c: FieldRecordContext, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0) fail('INVALID_INPUT', 'Invalid suggestion offset.');
  const t = c.actor.tenantId;
  const candidates = (
      await db.query(
        "SELECT id,title,job_type FROM jobs j WHERE tenant_id=$1 AND status='closed' AND length(trim(title))>0 AND NOT EXISTS(SELECT FROM marketing_showcases s WHERE(s.tenant_id,s.job_id)=(j.tenant_id,j.id)) ORDER BY created_at DESC,id LIMIT 50 OFFSET $2",
        [t, offset]
      )
    ).rows,
    out = [];
  for (const j of candidates) {
    try {
      await source(db, c, j.id, null, 'AP-039', 'read');
      const photos = await jobMarketingPhotos(db, c, j.id);
      if (photos.length)
        out.push({
          id: j.id,
          title: j.title,
          reason:
            'Completed ' +
            j.job_type +
            ' work with ' +
            photos.length +
            ' job photo' +
            (photos.length === 1 ? '' : 's') +
            '.',
          photos
        });
    } catch (e) {
      if (!['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
    }
  }
  return rankMarketingCandidates(
    t,
    'showcase',
    out.map((v) => ({ value: v, title: v.title, reason: v.reason, photos: v.photos.map((x) => x.name) }))
  );
}
export async function createShowcase(
  db: PoolClient,
  c: FieldRecordContext,
  i: {
    commandId: string;
    jobId?: string;
    reviewId?: string;
    title: string;
    summary?: string;
    photos: PostPhoto[];
  }
) {
  if (
    Boolean(i.jobId) === Boolean(i.reviewId) ||
    !Array.isArray(i.photos) ||
    i.photos.length > 10 ||
    new Set(i.photos.map((x) => x.assetId)).size !== i.photos.length
  )
    fail('INVALID_INPUT', 'Choose one source and up to ten distinct job photos.');
  const t = c.actor.tenantId;
  await source(db, c, i.jobId ?? null, i.reviewId ?? null, i.jobId ? 'AP-038' : 'AP-037', 'write');
  return fieldCommand(db, c, i.commandId, 'marketing.showcase.create', i, async () => {
    const title = label(i.title, 180),
      id = randomUUID();
    let summary: string;
    if (i.jobId) {
      const j = (
        await db.query("SELECT title,job_type FROM jobs WHERE tenant_id=$1 AND id=$2 AND status='closed'", [
          t,
          i.jobId
        ])
      ).rows[0];
      if (!j) fail('INVALID_INPUT', 'Select a completed job.');
      const photos = await jobMarketingPhotos(db, c, i.jobId);
      if (i.photos.some((p) => !photos.some((q) => q.assetId === p.assetId && q.originKey === p.originKey)))
        fail('INVALID_INPUT', 'Select photos belonging to the completed job.');
      summary = i.summary
        ? label(i.summary, 2500)
        : await marketingCopy(t, 'website', 'We completed ' + title, await currentBrand(db, t), [
            { label: 'Type of work', value: j.job_type }
          ]);
    } else {
      if (i.photos.length) fail('INVALID_INPUT', 'Review showcases use the verified review text.');
      const r = (
        await db.query('SELECT body,author_display author FROM google_reviews WHERE tenant_id=$1 AND id=$2', [
          t,
          i.reviewId
        ])
      ).rows[0];
      summary = i.summary
        ? label(i.summary, 2500)
        : '“' +
          [...r.body].slice(0, 500).join('') +
          ([...r.body].length > 500 ? '…' : '') +
          '” — ' +
          r.author;
    }
    await db.query(
      "INSERT INTO marketing_showcases(tenant_id,id,job_id,review_id,author_id,title,summary,status) VALUES($1,$2,$3,$4,$5,$6,$7,'draft')",
      [t, id, i.jobId ?? null, i.reviewId ?? null, c.actor.memberId, title, summary]
    );
    for (const [idx, photo] of i.photos.entries())
      await db.query(
        'INSERT INTO showcase_media(tenant_id,showcase_id,asset_id,position,origin_key) VALUES($1,$2,$3,$4,$5)',
        [t, id, photo.assetId, idx, photo.originKey]
      );
    return { id, revision: 1 };
  });
}
export async function showcases(
  db: PoolClient,
  c: FieldRecordContext,
  i: { status?: string; authorId?: string; channel?: string; offset?: number }
) {
  const o = i.offset ?? 0;
  if (!Number.isSafeInteger(o) || o < 0) fail('INVALID_INPUT', 'Invalid offset.');
  const t = c.actor.tenantId;
  const rows = (
    await db.query(
      `SELECT s.id,s.title,s.summary,s.status,s.revision,s.job_id AS "jobId",s.review_id AS "reviewId",s.author_id AS "authorId",author.display_name AS "author",s.public_slug AS slug,s.website_published_at IS NOT NULL AS website,s.campaign_id AS "campaignId" FROM marketing_showcases s JOIN members author ON(author.tenant_id,author.id)=(s.tenant_id,s.author_id) WHERE s.tenant_id=$1 AND($2::text IS NULL OR status=$2 OR ($2='schedulable' AND status IN('approved','published'))) AND($3::uuid IS NULL OR author_id=$3) AND($4::text IS NULL OR ($4='website' AND website_published_at IS NOT NULL) OR ($4='email' AND s.campaign_id IS NOT NULL) OR EXISTS(SELECT FROM social_posts p JOIN social_accounts a ON(a.tenant_id,a.id)=(p.tenant_id,p.account_id) WHERE(p.tenant_id,p.showcase_id)=(s.tenant_id,s.id) AND a.channel=$4)) ORDER BY title,s.id LIMIT 50 OFFSET $5`,
      [t, i.status ?? null, i.authorId ? uuid(i.authorId) : null, i.channel ?? null, o]
    )
  ).rows;
  const out = [];
  for (const row of rows) {
    try {
      await source(db, c, row.jobId, row.reviewId, 'AP-040', 'read');
      out.push({ ...row, websitePath: row.website ? '/showcase/' + t + '/' + row.slug : null });
    } catch (e) {
      if (!['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
    }
  }
  return out;
}
export async function calendarShowcase(db: PoolClient, c: FieldRecordContext, id: string) {
  const t = c.actor.tenantId;
  const row = (await db.query("SELECT summary,job_id,review_id FROM marketing_showcases WHERE tenant_id=$1 AND id=$2 AND status IN('approved','published') FOR SHARE",
    [t, uuid(id)])).rows[0];
  if (!row) fail('CONFLICT','Select an approved showcase.');
  await source(db,c,row.job_id,row.review_id,'AP-040','read');
  const photos = (await db.query<PostPhoto>('SELECT asset_id AS "assetId",origin_key AS "originKey" FROM showcase_media WHERE tenant_id=$1 AND showcase_id=$2 AND usage_approved_at IS NOT NULL ORDER BY position',[t,id])).rows;
  return { summary: row.summary as string, photos };
}
export async function decideShowcase(
  db: PoolClient,
  c: FieldRecordContext,
  i: {
    commandId: string;
    id: string;
    expectedRevision: number;
    approve: boolean;
    title: string;
    summary: string;
    website: boolean;
    email: boolean;
    accountIds: string[];
    dueAt?: string | null;
    confirmRights: boolean;
  }
) {
  const t = c.actor.tenantId;
  if (
    !Array.isArray(i.accountIds) ||
    i.accountIds.length > 12 ||
    new Set(i.accountIds).size !== i.accountIds.length
  )
    fail('INVALID_INPUT', 'Choose distinct publishing destinations.');
  return fieldCommand(db, c, i.commandId, 'marketing.showcase.decide', i, async () => {
    const row = (
      await db.query(
        "SELECT job_id,review_id,revision,title,summary FROM marketing_showcases WHERE tenant_id=$1 AND id=$2 AND status IN('draft','declined') FOR UPDATE",
        [t, uuid(i.id)]
      )
    ).rows[0];
    if (!row || row.revision !== i.expectedRevision) fail('CONFLICT', 'Refresh this draft showcase.');
    await source(db, c, row.job_id, row.review_id, 'AP-040', 'write');
    retentionGuard(c, 'AP-043', 'write');
    const title = label(i.title, 180),
      summary = label(i.summary, 2500);
    if (i.approve && !i.confirmRights)
      fail('INVALID_INPUT', 'Confirm rights to publish the approved text and photos.');
    const photos = (
      await db.query(
        'SELECT asset_id AS "assetId",origin_key AS "originKey",position FROM showcase_media WHERE tenant_id=$1 AND showcase_id=$2 ORDER BY position',
        [t, i.id]
      )
    ).rows;
    let campaign: null | string = null;
    if (i.approve) {
      for (const pic of photos) {
        const img = await clientFileDetails(db, c, { assetId: pic.assetId, originKey: pic.originKey });
        if (i.website) {
          const photo = await libraryPhotoPreview(db, t, img);
          await db.query(
            'INSERT INTO showcase_web_photos(tenant_id,showcase_id,source_asset_id,origin_key,position,photo) VALUES($1,$2,$3,$4,$5,$6)',
            [t, i.id, pic.assetId, pic.originKey, pic.position, photo]
          );
        }
      }
      await db.query(
        'UPDATE showcase_media SET usage_approved_at=statement_timestamp(),usage_approved_by=$3 WHERE tenant_id=$1 AND showcase_id=$2',
        [t, i.id, c.actor.memberId]
      );
      if (i.email) {
        const d = await saveCampaign(db, c, {
          commandId: randomUUID(),
          expectedRevision: 0,
          name: title,
          subject: title,
          body: summary,
          filters: [],
          includeIds: [],
          excludeIds: []
        });
        campaign = d.id;
      }
      for (const account of i.accountIds) {
        const p = await saveSocialPost(db, c, {
          accountId: account,
          commandId: randomUUID(),
          expectedRevision: 0,
          body: summary,
          photos,
          approvePhotoUsage: true
        });
        await db.query('UPDATE social_posts SET showcase_id=$3 WHERE tenant_id=$1 AND id=$2', [
          t,
          p.id,
          i.id
        ]);
        if (i.dueAt)
          await scheduleSocial(db, c, {
            commandId: randomUUID(),
            id: p.id,
            expectedRevision: p.revision,
            scheduledAt: i.dueAt,
            cancel: false
          });
      }
    }
    const next = await db.query(
      'UPDATE marketing_showcases SET title=$3,summary=$4,status=$5,approved_by=$6,approved_at=CASE WHEN $6::uuid IS NOT NULL THEN statement_timestamp() END,website_published_at=CASE WHEN $7 THEN statement_timestamp() END,campaign_id=$8,revision=revision+1 WHERE tenant_id=$1 AND id=$2 RETURNING revision',
      [
        t,
        i.id,
        title,
        summary,
        i.approve ? (i.website ? 'published' : 'approved') : 'declined',
        i.approve ? c.actor.memberId : null,
        i.approve && i.website,
        campaign
      ]
    );
    return {
      id: i.id,
      revision: next.rows[0].revision,
      count: i.accountIds.length + (i.email ? 1 : 0) + (i.website ? 1 : 0)
    };
  });
}
export async function publicShowcase(db: PoolClient, t: string, slug: string, photoId?: string) {
  const r = (
    await db.query(
      "SELECT s.id,s.title,s.summary,s.approved_by,s.job_id,s.review_id,t.display_name AS business FROM marketing_showcases s JOIN tenants t ON t.id=s.tenant_id WHERE s.tenant_id=$1 AND s.public_slug=$2 AND s.website_published_at IS NOT NULL AND s.status='published' AND t.access_state='open'",
      [t, uuid(slug)]
    )
  ).rows[0];
  if (!r) return null;
  const c = await serviceMember(db, t, r.approved_by);
  if (!c) return null;
  try {
    await source(db, c, r.job_id, r.review_id, 'AP-040', 'read');
  } catch (e) {
    if (['NOT_FOUND', 'FORBIDDEN'].includes((e as { code: string }).code)) return null;
    throw e;
  }
  if (photoId) {
    const photo = (
      await db.query(
        'SELECT source_asset_id,origin_key,photo FROM showcase_web_photos WHERE tenant_id=$1 AND showcase_id=$2 AND id=$3',
        [t, r.id, uuid(photoId)]
      )
    ).rows[0];
    if (!photo) return null;
    try {
      await clientFileDetails(db, c, { assetId: photo.source_asset_id, originKey: photo.origin_key });
      return photo.photo as Buffer;
    } catch (e) {
      if (['NOT_FOUND', 'FORBIDDEN'].includes((e as { code: string }).code)) return null;
      throw e;
    }
  }
  const photos = (
    await db.query(
      'SELECT id FROM showcase_web_photos WHERE tenant_id=$1 AND showcase_id=$2 ORDER BY position',
      [t, r.id]
    )
  ).rows.map((x) => x.id as string);
  return { business: r.business, title: r.title, summary: r.summary, photos };
}
export async function withdrawShowcase(
  db: PoolClient,
  c: FieldRecordContext,
  i: { commandId: string; id: string; expectedRevision: number }
) {
  const t = c.actor.tenantId;
  return fieldCommand(db, c, i.commandId, 'marketing.showcase.withdraw', i, async () => {
    const r = (
      await db.query(
        "SELECT job_id,review_id,revision FROM marketing_showcases WHERE tenant_id=$1 AND id=$2 AND status IN('published','approved') FOR UPDATE",
        [t, uuid(i.id)]
      )
    ).rows[0];
    if (!r || r.revision !== i.expectedRevision) fail('CONFLICT', 'Refresh the approved showcase.');
    await source(db, c, r.job_id, r.review_id, 'AP-040', 'write');
    await db.query(
      "UPDATE social_posts SET status='cancelled',revision=revision+1 WHERE tenant_id=$1 AND showcase_id=$2 AND status IN('draft','scheduled')",
      [t, i.id]
    );
    await db.query(`UPDATE retention_deliveries d SET state='cancelled',last_error='showcase_withdrawn'
      FROM campaign_recipients r JOIN campaign_runs run ON (run.tenant_id,run.id)=(r.tenant_id,r.run_id)
      JOIN marketing_activities a ON (a.tenant_id,a.campaign_id)=(run.tenant_id,run.campaign_id)
      WHERE (d.tenant_id,d.campaign_recipient_id)=(r.tenant_id,r.id) AND a.tenant_id=$1 AND a.showcase_id=$2 AND d.state='queued'`,[t,i.id]);
    await db.query("UPDATE campaign_drafts d SET state='cancelled',revision=revision+1 FROM marketing_activities a WHERE (a.tenant_id,a.campaign_id)=(d.tenant_id,d.id) AND a.tenant_id=$1 AND a.showcase_id=$2 AND d.state IN('draft','scheduled')",[t,i.id]);
    await db.query("UPDATE marketing_activities SET status='cancelled',version=version+1 WHERE tenant_id=$1 AND showcase_id=$2 AND status IN('draft','scheduled','suggested','missed')",[t,i.id]);
    await db.query('DELETE FROM showcase_web_photos WHERE tenant_id=$1 AND showcase_id=$2', [t, i.id]);
    await db.query(
      "UPDATE marketing_showcases SET website_published_at=NULL,status='declined',revision=revision+1 WHERE tenant_id=$1 AND id=$2",
      [t, i.id]
    );
    return { id: i.id, revision: r.revision + 1 };
  });
}
