import { getFieldChunk } from './field-records-media.ts';
import type { PoolClient } from 'pg';
import type { QuoteContext } from './quotes-types.ts';
import {
  conflict,
  invalid,
  missing,
  protectMedia,
  requireFeature,
  staffQuoteContext,
  uuid,
} from './quotes-access.ts';
import { quoteGalleryOrigin, libraryPhotoPreview } from './media-library.ts';
import { quoteMediaLimits } from './quote-media.ts';

async function draft(db: PoolClient, c: QuoteContext, quoteId: string, write: boolean) {
  const access = await staffQuoteContext(db, c, uuid(quoteId), write);
  requireFeature(access, 'FIN-013', 'read');
  const row = (
    await db.query<{ client_id: string; status: string; revision: number }>(
      'SELECT client_id,status,revision FROM quotes WHERE tenant_id=$1 AND id=$2' +
        (write ? ' FOR UPDATE' : ''),
      [c.actor.tenantId, quoteId],
    )
  ).rows[0];
  if (!row) return missing();
  if (!['draft', 'changes_requested'].includes(row.status))
    return conflict('Only an editable proposal can select gallery images.');
  const revision = String(row.revision);
  const authorized = {
    ...access,
    policy: {
      ...access.policy,
      evidence: {
        ...access.policy.evidence,
        transition: { expected: revision, current: revision, permitted: true },
      },
    },
  };
  return { ...row, access: authorized };
}
const allowedTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
export async function quoteGalleryChoices(
  db: PoolClient,
  c: QuoteContext,
  quoteId: string,
  after?: string | null,
) {
  const quote = await draft(db, c, quoteId, false);
  protectMedia(quote.access, 'FIN-023');
  let cursor = after ?? '';
  if (cursor.length > 160) invalid('Invalid file cursor.');
  const items: { assetId: string; originKey: string; name: string; source: string; title: string }[] = [];
  for (;;) {
    const rows = (
      await db.query<{ id: string; origin_key: string }>(
        `
      SELECT o.asset_id id,o.origin_key FROM fsm.library_origins o JOIN media_assets m ON(m.tenant_id,m.id)=(o.tenant_id,o.asset_id)
      WHERE o.tenant_id=$1 AND o.client_id=$2 AND o.origin_key>$3 AND m.scan_state='ready'
        AND m.byte_length BETWEEN 1 AND $4 AND m.mime_type=ANY($5::text[]) ORDER BY o.origin_key LIMIT 64`,
        [c.actor.tenantId, quote.client_id, cursor, quoteMediaLimits.gallery, allowedTypes],
      )
    ).rows;
    for (const r of rows) {
      cursor = r.origin_key;
      try {
        const o = await quoteGalleryOrigin(db, c, r.id, cursor);
        if (items.length === 25) return { items, nextCursor: items[24].originKey };
        items.push({ assetId: o.id, originKey: cursor, name: o.name, source: o.source, title: o.title });
      } catch (error) {
        if (!['FORBIDDEN', 'NOT_FOUND'].includes((error as { code?: string }).code ?? '')) throw error;
      }
    }
    if (rows.length < 64) return { items, nextCursor: null };
  }
}
export async function reuseGalleryPhoto(
  db: PoolClient,
  c: QuoteContext,
  input: { quoteId: string; assetId: string; originKey: string },
) {
  const t = c.actor.tenantId,
    quote = await draft(db, c, input.quoteId, true);
  protectMedia(quote.access, 'FIN-023');
  const origin = await quoteGalleryOrigin(db, c, input.assetId, input.originKey);
  if (origin.clientId !== quote.client_id) return missing();
  if (origin.byteCount > quoteMediaLimits.gallery || !allowedTypes.includes(origin.mimeType))
    invalid('Choose a gallery image within the size limit.');
  if (
    !origin.quoteBinary &&
    !(await db.query('SELECT 1 FROM quote_asset_content WHERE tenant_id=$1 AND id=$2', [t, origin.id]))
      .rowCount
  ) {
    const preview = await libraryPhotoPreview(db, t, origin);
    await db.query(
      "INSERT INTO quote_asset_content(tenant_id,id,preview,preview_mime) VALUES($1,$2,$3,'image/jpeg') ON CONFLICT DO NOTHING",
      [t, origin.id, preview],
    );
    for (let part=0; ; part++) {
      const bytes=await getFieldChunk(db,t,origin.id,part);
      if (!bytes) break;
      await db.query('INSERT INTO quote_asset_parts(tenant_id,asset_id,part,content) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
        [t,origin.id,part,bytes]);
    }
  }
  await db.query(
    `INSERT INTO quote_asset_links(tenant_id,quote_id,asset_id,kind,member_id,command_id)
    VALUES($1,$2,$3,'gallery',$4,gen_random_uuid()) ON CONFLICT(tenant_id,quote_id,asset_id,kind) DO NOTHING`,
    [t, input.quoteId, origin.id, c.actor.memberId],
  );
  return origin.id;
}
/** Offer the minimal active-member projection to permitted quote authors. */
export async function quoteSellerChoices(db: PoolClient, c: QuoteContext, quoteId: string) {
  requireFeature((await draft(db, c, quoteId, false)).access, 'FIN-025');
  return (
    await db.query(
      'SELECT id,display_name AS "displayName" FROM members WHERE tenant_id=$1 AND state=\'active\' ORDER BY lower(display_name),id',
      [c.actor.tenantId],
    )
  ).rows;
}
