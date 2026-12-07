import type { PoolClient } from 'pg';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import {
  fieldParent,
  fieldDecision,
  fieldCommand,
  fail,
  uuid,
  label,
  type FieldScopeContext,
  type FieldRecordContext
} from './field-records-access.ts';
import { staffQuoteContext, decision as quoteDecision } from './quotes-access.ts';
import { withFieldImage } from './field-records-markup.ts';
import { getFieldChunk, stageFieldAsset, stageFieldFile } from './field-records-media.ts';
import { fieldRecipients } from './field-records-export.ts';
import {
  mediaEmbeddings,
  type MediaEmbeddings,
  type EmbeddingImage
} from '../../connectors/src/media-embeddings.ts';
import type { FieldAsset, FieldParent } from '../../contracts/src/field-records.ts';
import type { PolicyDecision } from '../../policy/src/index.ts';

export type LibrarySource = 'note' | 'checklist' | 'quote' | 'upload';
export interface LibraryItem extends FieldAsset {
  originKey: string;
  originalKey: string | null;
  quoteBinary: boolean;
  source: LibrarySource;
  parentKind: FieldParent['kind'];
  parentId: string;
  documentId: string;
  clientId: string;
  propertyId: string | null;
  title: string;
  sourceAuthor: string | null;
  uploadedBy: string | null;
  createdAt: string;
  sourceAuthorName: string | null;
  uploaderName: string | null;
  indexState: 'not_indexed' | 'queued' | 'leased' | 'ready' | 'failed';
  score: number | null;
}
const columns = `m.id,m.display_name name,m.mime_type AS "mimeType",m.byte_length::int AS "byteCount",
 o.origin_key AS "originKey",o.original_key AS "originalKey",(m.storage_key LIKE 'quote/%') AS "quoteBinary",o.source_type source,o.parent_kind AS "parentKind",o.parent_id AS "parentId",o.document_id AS "documentId",
 o.client_id AS "clientId",o.property_id AS "propertyId",o.title,o.source_author AS "sourceAuthor",m.created_by AS "uploadedBy",
 to_char(m.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
 author.display_name AS "sourceAuthorName",uploader.display_name AS "uploaderName",
 CASE WHEN vec.id IS NOT NULL THEN 'ready' ELSE coalesce(j.state,'not_indexed') END AS "indexState"`;
const joins = `FROM fsm.library_origins o JOIN media_assets m ON(m.tenant_id,m.id)=(o.tenant_id,o.asset_id)
 LEFT JOIN members author ON(author.tenant_id,author.id)=(o.tenant_id,o.source_author)
 LEFT JOIN members uploader ON(uploader.tenant_id,uploader.id)=(m.tenant_id,m.created_by)
 LEFT JOIN media_embeddings vec ON(vec.tenant_id,vec.asset_id,vec.model_revision)=(m.tenant_id,m.id,$2)
 LEFT JOIN media_index_jobs j ON(j.tenant_id,j.asset_id,j.model_revision)=(m.tenant_id,m.id,$2)`;
function key(value: string) {
  if (
    typeof value !== 'string' ||
    value.length > 160 ||
    !/^(?:note|checklist|quote|upload|reuse):[a-z0-9:-]+$/.test(value)
  )
    fail('INVALID_INPUT', 'Choose a file source.');
  return value;
}
export async function libraryOrigin(
  db: PoolClient,
  t: string,
  assetId: string,
  originKey: string,
  revision: string
) {
  const row = (
    await db.query<LibraryItem>(
      `SELECT ${columns},NULL::float8 score ${joins} WHERE o.tenant_id=$1 AND m.id=$3 AND o.origin_key=$4 AND m.scan_state='ready'`,
      [t, revision, uuid(assetId), key(originKey)]
    )
  ).rows[0];
  if (!row) fail('NOT_FOUND', 'Client file unavailable.');
  return row;
}
export async function authorizeLibraryOrigin(
  db: PoolClient,
  c: FieldScopeContext,
  r: LibraryItem,
  feature = 'AP-106',
  operation: 'read' | 'write' = 'read'
) {
  return checkMediaOrigin(db, c, r, feature, operation, undefined);
}

// Invoice-only selection checks a live invoice publish permission at the call site,
// then the originating record and its file grant here, including reused originals.
async function checkMediaOrigin(
  db: PoolClient,
  c: FieldScopeContext,
  r: LibraryItem,
  feature: string,
  operation: 'read' | 'write',
  picker?: 'quote' | 'invoice'
) {
  const client = await fieldParent(db, c, { kind: 'client', id: r.clientId });
  if (!picker) fieldDecision(client, 'AP-106', 'read');
  if (r.originalKey) {
    const original = await libraryOrigin(
      db,
      c.actor.tenantId,
      r.id,
      r.originalKey,
      mediaEmbeddings().revision
    );
    // A reuse can only reference an original. Both relationships must still be readable.
    if (original.originalKey) fail('NOT_FOUND', 'Original file unavailable.');
    await checkMediaOrigin(db, c, original, picker ? feature : 'AP-106', 'read', picker);
  }
  const source = await fieldParent(db, c, { kind: r.parentKind, id: r.parentId });
  if (source.clientId !== r.clientId) fail('NOT_FOUND', 'This source no longer belongs to the client.');
  let proof: PolicyDecision = source.proof;
  if (r.source === 'note') proof = fieldDecision(source, 'OPS068', 'read', 'readFieldNotes');
  if (r.source === 'checklist') proof = fieldDecision(source, 'OPS073', 'read', 'readFieldChecklists');
  if (r.source === 'quote') {
    const q = await staffQuoteContext(db, { actor: c.actor, policy: source.policy }, r.parentId);
    proof = quoteDecision(q, 'FIN-013', 'read');
    if (!proof.allowed) fail('FORBIDDEN', 'Quote file unavailable for this member.');
  }
  if (!proof.allowed) fail('FORBIDDEN', 'File source is unavailable.');
  const evidence = {
    requiredChecks: [{ kind: 'parent_media' as const, featureId: proof.featureId, targetId: proof.targetId }],
    nestedChecks: [{ kind: 'parent_media' as const, decision: proof }],
  };
  const result = fieldDecision(
    source,
    feature,
    operation,
    picker === 'invoice' ? 'readInvoiceAttachmentSource' : picker === 'quote' ? 'readQuoteGallerySource' : undefined,
    evidence
  );
  return { source, proof, result, evidence };
}
export interface MediaFilter {
  propertyId?: string;
  source?: LibrarySource;
  parentKind?: FieldParent['kind'];
  mime?: string;
  from?: string;
  through?: string;
  authorId?: string;
}
export type LibrarySearch = {
  clientId: string;
  filter?: MediaFilter;
  query?: string;
  limit?: number;
  after?: string;
};
function day(s: string | undefined) {
  if (s == null || s === '') return null;
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(s) ||
    !Number.isFinite(Date.parse(s)) ||
    new Date(s).toISOString().slice(0, 10) !== s
  )
    fail('INVALID_INPUT', 'Enter a valid filter date.');
  return s;
}
interface PageCursor {
  digest: string;
  rank: number;
  created: string;
  origin: string;
}
function inputCursor(raw: string | undefined, digest: string) {
  if (!raw) return null;
  try {
    if (raw.length > 1100) throw Error();
    const x = JSON.parse(Buffer.from(raw, 'base64url').toString()) as PageCursor;
    if (
      x.digest !== digest ||
      !Number.isFinite(x.rank) ||
      !Number.isFinite(Date.parse(x.created)) ||
      !x.origin
    )
      throw Error();
    return x;
  } catch {
    fail('INVALID_INPUT', 'The page cursor does not belong to these filters.');
  }
}
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/heif', 'image/heic']);
async function queueIndex(db: PoolClient, c: FieldScopeContext, r: LibraryItem, revision: string) {
  if (!imageTypes.has(r.mimeType) || r.indexState === 'ready') return;
  await db.query(
    `INSERT INTO media_index_jobs(tenant_id,asset_id,model_revision,state,requested_by,origin_key)
 VALUES($1,$2,$3,'queued',$4,$5) ON CONFLICT(tenant_id,asset_id,model_revision) DO UPDATE SET requested_by=excluded.requested_by,origin_key=excluded.origin_key,state='queued',due_at=now(),attempts=0,last_error=NULL
 WHERE media_index_jobs.state='failed' AND media_index_jobs.last_error='source_unavailable'`,
    [c.actor.tenantId, r.id, revision, c.actor.memberId, r.originKey]
  );
}
export async function clientMedia(
  db: PoolClient,
  c: FieldRecordContext,
  input: LibrarySearch,
  adapter: MediaEmbeddings = mediaEmbeddings()
) {
  const t = c.actor.tenantId,
    clientId = uuid(input.clientId),
    client = await fieldParent(db, c, { kind: 'client', id: clientId });
  const search = (input.query ?? '').trim(),
    f = input.filter ?? {},
    limit = input.limit ?? 30;
  fieldDecision(client, search ? 'AP-107' : 'AP-106', 'read');
  if (search.length > 512 || !Number.isInteger(limit) || limit < 1 || limit > 100)
    fail('INVALID_INPUT', 'Invalid media search.');
  if (
    (f.source && !['note', 'checklist', 'quote', 'upload'].includes(f.source)) ||
    (f.mime && f.mime !== 'image' && f.mime !== 'document' && !/^[a-z0-9.-]+\/[a-z0-9.+-]+$/.test(f.mime))
  )
    fail('INVALID_INPUT', 'Invalid media filter.');
  const from = day(f.from),
    through = day(f.through);
  if (from && through && through < from) fail('INVALID_INPUT', 'End date must follow the start date.');
  const vector = search ? await adapter.embedQuery(t, search) : null;
  const property = f.propertyId ? uuid(f.propertyId) : null,
    author = f.authorId ? uuid(f.authorId) : null;
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        t,
        clientId,
        search,
        property,
        author,
        f.source ?? '',
        f.parentKind ?? '',
        f.mime ?? '',
        from,
        through,
        adapter.revision
      ])
    )
    .digest('hex');
  let cursor = inputCursor(input.after, digest);
  const items: LibraryItem[] = [];
  // Bound each database page, and continue past hidden records. A cursor is
  // tied to the actual evaluated score, timestamp and source identity.
  let more = false,
    token: string | null = null;
  while (items.length <= limit) {
    const batch = (
      await db.query<LibraryItem & { rank: number; orderingAt: string }>(
        `WITH candidates AS (
   SELECT ${columns},m.created_at ordering, to_char(m.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "orderingAt",
    CASE WHEN $4::vector IS NOT NULL AND vec.id IS NOT NULL THEN 1-(vec.embedding <=> $4::vector) END::float8 score,
    ($5<>'' AND (strpos(lower(m.display_name),lower($5))>0 OR strpos(lower(coalesce(o.search_title,'')),lower($5))>0
      OR strpos(lower(coalesce(author.display_name,'')),lower($5))>0 OR strpos(lower(coalesce(uploader.display_name,'')),lower($5))>0)) exact
    ${joins} JOIN tenants tenant ON tenant.id=m.tenant_id
   WHERE o.tenant_id=$1 AND o.client_id=$3 AND m.scan_state='ready' AND ($6::uuid IS NULL OR o.property_id=$6)
    AND ($7::text IS NULL OR o.source_type=$7) AND ($8::text IS NULL OR o.parent_kind=$8)
    AND ($9::text IS NULL OR m.mime_type=$9 OR $9='image' AND m.mime_type LIKE 'image/%' OR $9='document' AND m.mime_type NOT LIKE 'image/%')
    AND ($10::date IS NULL OR m.created_at>=($10::date::timestamp AT TIME ZONE tenant.timezone))
    AND ($11::date IS NULL OR m.created_at<(($11::date+1)::timestamp AT TIME ZONE tenant.timezone))
    AND ($12::uuid IS NULL OR o.source_author=$12 OR m.created_by=$12)
   ), ranked AS (SELECT *,CASE WHEN exact THEN 2.0::float8 ELSE coalesce(score,0) END rank FROM candidates WHERE $5='' OR exact OR score>0.001)
   SELECT * FROM ranked WHERE $13::float8 IS NULL OR rank<$13 OR(rank=$13 AND (ordering<$14::timestamptz OR ordering=$14 AND "originKey">$15))
   ORDER BY rank DESC,ordering DESC,"originKey" LIMIT 64`,
        [
          t,
          adapter.revision,
          clientId,
          vector ? JSON.stringify(vector) : null,
          search,
          property,
          f.source ?? null,
          f.parentKind ?? null,
          f.mime ?? null,
          from,
          through,
          author,
          cursor?.rank ?? null,
          cursor?.created ?? null,
          cursor?.origin ?? null
        ]
      )
    ).rows;
    if (!batch.length) break;
    for (const r of batch) {
      cursor = { digest, rank: r.rank, created: r.orderingAt, origin: r.originKey };
      try {
        await authorizeLibraryOrigin(db, c, r, search ? 'AP-107' : 'AP-106');
      } catch (e) {
        if (['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) continue;
        throw e;
      }
      if (items.length === limit) {
        more = true;
        break;
      }
      items.push(r);
      token = Buffer.from(JSON.stringify(cursor)).toString('base64url');
      if (!search) await queueIndex(db, c, r, adapter.revision);
    }
    if (more || batch.length < 64) break;
  }
  return { items, nextCursor: more ? token : null };
}
export async function clientFileDetails(
  db: PoolClient,
  c: FieldScopeContext,
  input: { assetId: string; originKey: string }
) {
  const r = await libraryOrigin(
    db,
    c.actor.tenantId,
    input.assetId,
    input.originKey,
    mediaEmbeddings().revision
  );
  await authorizeLibraryOrigin(db, c, r, 'AP-109');
  return r;
}
export async function quoteGalleryOrigin(db:PoolClient,c:FieldScopeContext,assetId:string,originKey:string) {
  const origin = await libraryOrigin(db,c.actor.tenantId,assetId,originKey,mediaEmbeddings().revision);
  await checkMediaOrigin(db,c,origin,'FIN-023','read','quote');
  return origin;
}
export async function invoicePickerOrigin(
  db: PoolClient,
  c: FieldScopeContext,
  assetId: string,
  originKey: string
) {
  const origin = await libraryOrigin(db, c.actor.tenantId, assetId, originKey, mediaEmbeddings().revision);
  await checkMediaOrigin(db, c, origin, 'OPS-SUP10', 'read', 'invoice');
  return origin;
}
export async function libraryChunk(db: PoolClient, t: string, r: LibraryItem, part: number) {
  if (r.quoteBinary)
    return (
      await db.query<{ content: Buffer }>(
        'SELECT content FROM quote_asset_parts WHERE tenant_id=$1 AND asset_id=$2 AND part=$3',
        [t, r.id, part]
      )
    ).rows[0]?.content;
  return getFieldChunk(db, t, r.id, part);
}
async function withLibraryPhoto<T>(db: PoolClient, t: string, r: LibraryItem, transform: (source: ReturnType<typeof sharp>) => Promise<T>) {
  if (!imageTypes.has(r.mimeType)) fail('INVALID_INPUT', 'Only images can be indexed.');
  const read = (input: string | Buffer) => transform(
    sharp(input, { limitInputPixels: 64000000, failOn: 'warning' }).rotate().removeAlpha().toColourspace('srgb')
  );
  if (r.quoteBinary) {
    const data = (
      await db.query<{ preview: Buffer | null }>(
        'SELECT preview FROM quote_asset_content WHERE tenant_id=$1 AND id=$2',
        [t, r.id]
      )
    ).rows[0];
    if (!data?.preview) fail('NOT_FOUND', 'Quote image preview unavailable.');
    return read(data.preview);
  }
  return withFieldImage(db, t, r, read);
}

function previewJpeg(source: ReturnType<typeof sharp>) {
  return source.resize({ width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 83 }).toBuffer();
}

export function libraryPhotoPreview(db: PoolClient, t: string, r: LibraryItem) {
  return withLibraryPhoto(db, t, r, previewJpeg);
}

export function libraryPhotoInput(db: PoolClient, t: string, r: LibraryItem): Promise<EmbeddingImage> {
  return withLibraryPhoto(db, t, r, async source => {
    const jpeg = await previewJpeg(source.clone());
    const rgb227 = await source.resize(227, 227, { fit: 'cover' }).raw().toBuffer();
    if (rgb227.length !== 227 * 227 * 3) fail('INVALID_INPUT', 'Unexpected photo channels.');
    return { jpeg, rgb227 };
  });
}

type Upload = { clientId: string; propertyId?: string; commandId: string; name: string; mimeType: string };
async function uploadInto(
  db: PoolClient,
  c: FieldRecordContext,
  i: Upload,
  store: (p: FieldParent) => Promise<FieldAsset>
) {
  const clientId = uuid(i.clientId),
    parent: FieldParent = { kind: 'client', id: clientId },
    b = await fieldParent(db, c, parent);
  fieldDecision(b, 'AP-108', 'write', 'uploadLibraryAsset');
  if (
    i.propertyId &&
    !(
      await db.query(
        'SELECT FROM properties WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND merged_into IS NULL',
        [c.actor.tenantId, clientId, uuid(i.propertyId)]
      )
    ).rowCount
  )
    fail('INVALID_INPUT', 'Choose a property belonging to the client.');
  const asset = await store(parent),
    r = await db.query(
      'INSERT INTO client_library_uploads(tenant_id,id,client_id,property_id,uploaded_by) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id',
      [c.actor.tenantId, asset.id, clientId, i.propertyId ?? null, c.actor.memberId]
    );
  if (
    !r.rowCount &&
    !(
      await db.query(
        'SELECT FROM client_library_uploads WHERE tenant_id=$1 AND id=$2 AND property_id IS NOT DISTINCT FROM $3::uuid',
        [c.actor.tenantId, asset.id, i.propertyId ?? null]
      )
    ).rowCount
  )
    fail('CONFLICT', 'Upload command was already used for another property.');
  const revision = mediaEmbeddings().revision,
    origin = await libraryOrigin(db, c.actor.tenantId, asset.id, 'upload:' + asset.id, revision);
  await queueIndex(db, c, origin, revision);
  return origin;
}
export async function uploadLibraryFile(
  db: PoolClient,
  c: FieldRecordContext,
  i: Upload,
  file: Parameters<typeof stageFieldFile>[3],
  digest: Buffer
) {
  return uploadInto(db, c, i, (p) =>
    stageFieldFile(
      db,
      c,
      { parent: p, commandId: i.commandId, name: i.name, mimeType: i.mimeType, purpose: 'library' },
      file,
      digest
    )
  );
}
export async function uploadLibraryBytes(db: PoolClient, c: FieldRecordContext, i: Upload, bytes: Buffer) {
  return uploadInto(db, c, i, (p) =>
    stageFieldAsset(db, c, {
      parent: p,
      commandId: i.commandId,
      name: i.name,
      mimeType: i.mimeType,
      purpose: 'library',
      bytes
    })
  );
}
export async function reuseExistingAsset(
  db: PoolClient,
  c: FieldRecordContext,
  i: { commandId: string; assetId: string; originKey: string; parent: FieldParent; noteId: string }
) {
  const t = c.actor.tenantId,
    r = await libraryOrigin(db, t, i.assetId, i.originKey, mediaEmbeddings().revision);
  await authorizeLibraryOrigin(db, c, r, 'AP-108', 'write');
  const dest = await fieldParent(db, c, i.parent);
  fieldDecision(dest, 'OPS069');
  fieldDecision(dest, 'AP-108');
  if (
    !(
      await db.query(
        'SELECT FROM note_links WHERE tenant_id=$1 AND note_id=$2 AND record_kind=$3 AND record_id=$4',
        [t, uuid(i.noteId), i.parent.kind, uuid(i.parent.id)]
      )
    ).rowCount
  )
    fail('NOT_FOUND', 'Destination note unavailable.');
  return fieldCommand(db, c, i.commandId, 'media.reuse', i, async () => {
    const created = (
      await db.query<{ id: string }>(
        'INSERT INTO media_library_reuses(tenant_id,asset_id,origin_key,client_id,note_id,target_kind,target_id,linked_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING id',
        [
          t,
          r.id,
          r.originalKey ?? r.originKey,
          dest.clientId,
          i.noteId,
          i.parent.kind,
          i.parent.id,
          c.actor.memberId
        ]
      )
    ).rows[0];
    if (!created) fail('CONFLICT', 'This asset is already linked to that note.');
    return { id: created.id };
  });
}
export async function reusedNoteFiles(
  db: PoolClient,
  c: FieldScopeContext,
  parent: FieldParent,
  noteId: string
) {
  const dest = await fieldParent(db, c, parent);
  fieldDecision(dest, 'OPS068', 'read', 'readFieldNotes');
  fieldDecision(dest, 'AP-106', 'read');
  const refs = (
    await db.query<{ asset_id: string; origin_key: string }>(
      'SELECT asset_id,origin_key FROM media_library_reuses WHERE tenant_id=$1 AND target_kind=$2 AND target_id=$3 AND note_id=$4 ORDER BY linked_at,id',
      [c.actor.tenantId, parent.kind, uuid(parent.id), uuid(noteId)]
    )
  ).rows;
  const items = [];
  for (const ref of refs) {
    try {
      items.push(await clientFileDetails(db, c, { assetId: ref.asset_id, originKey: ref.origin_key }));
    } catch (e) {
      if (!['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
    }
  }
  return items;
}
export async function permittedLibraryRecipients(db: PoolClient, c: FieldScopeContext, r: LibraryItem) {
  const current = await fieldRecipients(db, c, { kind: r.parentKind, id: r.parentId }, r.propertyId);
  if (!r.originalKey) return current;
  const source = await libraryOrigin(db, c.actor.tenantId, r.id, r.originalKey, mediaEmbeddings().revision);
  if (source.clientId !== r.clientId) return [];
  const originContacts = await fieldRecipients(
    db,
    c,
    { kind: source.parentKind, id: source.parentId },
    source.propertyId
  );
  return current.filter((contact) =>
    originContacts.some((original) => original.id === contact.id && original.email === contact.email)
  );
}
export async function libraryContacts(
  db: PoolClient,
  c: FieldScopeContext,
  i: { assetId: string; originKey: string }
) {
  const r = await clientFileDetails(db, c, i);
  return permittedLibraryRecipients(db, c, r);
}
export async function shareLibraryFile(
  db: PoolClient,
  c: FieldRecordContext,
  i: { commandId: string; assetId: string; originKey: string; contactId: string; message: string }
) {
  const t = c.actor.tenantId,
    r = await libraryOrigin(db, t, i.assetId, i.originKey, mediaEmbeddings().revision);
  await authorizeLibraryOrigin(db, c, r, 'AP-108', 'write');
  if (r.byteCount > 10000000) fail('INVALID_INPUT', 'Email attachments must total at most 10 MB.');
  const dest = { kind: r.parentKind, id: r.parentId },
    recipient = (await permittedLibraryRecipients(db, c, r)).find((x) => x.id === uuid(i.contactId));
  if (!recipient) fail('FORBIDDEN', 'Choose a permitted contact for the source record.');
  return fieldCommand(db, c, i.commandId, 'library.email', i, async () => {
    const parts = [];
    let size = 0;
    for (let part = 0; size < r.byteCount; part++) {
      const data = await libraryChunk(db, t, r, part);
      if (!data) fail('CONFLICT', 'Stored file is incomplete.');
      parts.push(data);
      size += data.length;
    }
    const files = [{ name: r.name, mime: r.mimeType, base64: Buffer.concat(parts).toString('base64') }];
    const row = (
      await db.query<{ id: string; state: string }>(
        `INSERT INTO field_share_deliveries(tenant_id,requested_by,client_id,contact_id,parent_kind,parent_id,kind,document_id,destination,subject,body,attachments) VALUES($1,$2,$3,$4,$5,$6,'asset',$7,$8,'Service file',$9,$10) RETURNING id,state`,
        [
          t,
          c.actor.memberId,
          r.clientId,
          recipient.id,
          dest.kind,
          dest.id,
          r.id,
          recipient.email,
          label(i.message, 10000),
          JSON.stringify(files)
        ]
      )
    ).rows[0];
    await db.query(
      'INSERT INTO library_share_sources(tenant_id,id,asset_id,origin_key) VALUES($1,$2,$3,$4)',
      [t, row.id, r.id, r.originKey]
    );
    return row;
  });
}
export async function clientForVisitLibrary(db: PoolClient, c: FieldScopeContext, visitId: string) {
  const visit = await fieldParent(db, c, { kind: 'visit', id: uuid(visitId) }),
    client = await fieldParent(db, c, { kind: 'client', id: visit.clientId });
  fieldDecision(client, 'AP-106', 'read');
  return { id: visit.clientId };
}
