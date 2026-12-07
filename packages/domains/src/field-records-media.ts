import { uploadDriver, readStoredObject, storageChunkSize, type StoredObject } from './media-storage.ts';
import { checklistPhotoMimeTypes as imageKinds } from '../../contracts/src/field-records.ts';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import type { PoolClient } from 'pg';
import sharp from 'sharp';
import { decodeIntakePhoto } from './intake.ts';
import {
  fieldParent,
  fieldDecision,
  fieldCommand,
  requireVisitWorkDay,
  label,
  uuid,
  fail,
  type FieldRecordContext
} from './field-records-access.ts';
import type { FieldAsset, FieldParent } from '../../contracts/src/field-records.ts';
type Input = {
  commandId: string;
  parent: FieldParent;
  name: string;
  mimeType: string;
  purpose?: 'note' | 'checklist' | 'library';
};
export function mediaLimit(purpose: string) {
  return purpose === 'checklist' ? 49999999 : 500000000;
}
// Readers may cross the offload commit between two chunks. Keep every
// nonfinal database part aligned with the same range in the immutable object.
async function* storageParts(chunks: AsyncIterable<Buffer> | Iterable<Buffer>) {
  let tail: Buffer[] = [];
  let length = 0;
  for await (const chunk of chunks) {
    for (let offset = 0; offset < chunk.length;) {
      const part = chunk.subarray(offset, offset + storageChunkSize - length);
      tail.push(part);
      length += part.length;
      offset += part.length;
      if (length === storageChunkSize) {
        yield tail.length === 1 ? part : Buffer.concat(tail, length);
        tail = [];
        length = 0;
      }
    }
  }
  if (length) yield tail.length === 1 ? tail[0] : Buffer.concat(tail, length);
}
async function saveSource(
  db: PoolClient,
  ctx: FieldRecordContext,
  input: Input,
  size: number,
  hash: Buffer,
  chunks: AsyncIterable<Buffer> | Iterable<Buffer>,
  offlineVisit = false
) {
  const b = await fieldParent(db, ctx, input.parent);
  if(input.purpose==='library'){if(input.parent.kind!=='client')fail('INVALID_INPUT','Select a client library.');fieldDecision(b,'AP-108','write','uploadLibraryAsset');}
  else fieldDecision(b, input.purpose === 'checklist' ? 'OPS073' : 'OPS068');
  const name = label(input.name, 255);
  if (/[\x00-\x1f/\\]/.test(name)) fail('INVALID_INPUT', 'Invalid attachment name.');
  if (!Number.isInteger(size) || size < 1 || size > mediaLimit(input.purpose ?? 'note'))
    fail('INVALID_INPUT', 'Attachment exceeds its size limit.');
  if (
    !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(input.mimeType) ||
    input.mimeType.length > 100 ||
    (input.purpose === 'checklist' && !imageKinds.includes(input.mimeType))
  )
    fail('INVALID_INPUT', 'Unsupported media type.');
  return fieldCommand(
    db,
    ctx,
    input.commandId,
    'media.upload',
    { ...input, byteCount: size, hash: hash.toString('hex') },
    async () => {
      if (offlineVisit && input.parent.kind === 'visit') await requireVisitWorkDay(db, ctx.actor.tenantId, input.parent.id);
      const id = randomUUID(),
        t = ctx.actor.tenantId;
      await db.query(
        "INSERT INTO media_assets(tenant_id,id,created_by,storage_key,byte_length,mime_type,display_name,sha256,scan_state,storage_driver) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'ready',$9)",
        [t, id, ctx.actor.memberId, 'field/' + id, size, input.mimeType, name, hash, await uploadDriver(db)]
      );
      await db.query(
        'INSERT INTO field_asset_uploads(tenant_id,id,author_id,parent_kind,parent_id,purpose) VALUES($1,$2,$3,$4,$5,$6)',
        [t, id, ctx.actor.memberId, input.parent.kind, input.parent.id, input.purpose ?? 'note']
      );
      let written = 0,
        position = 0;
      const checksum = createHash('sha256');
      for await (const part of storageParts(chunks)) {
        written += part.length;
        if (written > size) fail('CONFLICT', 'Attachment changed during upload.');
        checksum.update(part);
        await db.query(
          'INSERT INTO field_asset_chunks(tenant_id,asset_id,position,content) VALUES($1,$2,$3,$4)',
          [t, id, position++, part]
        );
      }
      if (written !== size || !checksum.digest().equals(hash))
        fail('CONFLICT', 'Attachment changed during upload.');
      return { id, name, mimeType: input.mimeType, byteCount: size };
    }
  );
}
export async function stageFieldAsset(
  db: PoolClient,
  ctx: FieldRecordContext,
  input: Input & { bytes: Buffer }
): Promise<FieldAsset> {
  const { bytes, ...meta } = input;
  if (!Buffer.isBuffer(bytes) || bytes.length > mediaLimit(meta.purpose ?? 'note'))
    fail('INVALID_INPUT', 'Attachment exceeds its size limit.');
  const b = await fieldParent(db, ctx, meta.parent);
  if(meta.purpose==='library')fieldDecision(b,'AP-108','write','uploadLibraryAsset');
  else fieldDecision(b, meta.purpose === 'checklist' ? 'OPS073' : 'OPS068');
  if (
    imageKinds.includes(meta.mimeType) &&
    (meta.purpose === 'checklist' || !meta.mimeType.startsWith('image/hei') || bytes.length < 50000000)
  )
    await decodeIntakePhoto({ mimeType: meta.mimeType, bytes });
  return saveSource(db, ctx, meta, bytes.length, createHash('sha256').update(bytes).digest(), [bytes]);
}
export async function inspectFieldFile(meta: Pick<Input, 'mimeType' | 'purpose'>, path: string) {
  const size = (await stat(path)).size;
  if (size > mediaLimit(meta.purpose ?? 'note')) fail('INVALID_INPUT', 'Attachment exceeds its size limit.');
  if (imageKinds.includes(meta.mimeType)) {
    if (meta.mimeType === 'image/heic' || meta.mimeType === 'image/heif') {
      if (meta.purpose === 'checklist' || size < 50000000)
        await decodeIntakePhoto({ mimeType: meta.mimeType, bytes: await readFile(path) });
    } else {
      try {
        const pic = sharp(path, { limitInputPixels: 64000000, failOn: 'warning' }),
          m = await pic.metadata();
        if (m.format !== (meta.mimeType === 'image/jpeg' ? 'jpeg' : 'png')) throw new Error();
        await pic.resize({ width: 32, height: 32, fit: 'inside' }).raw().toBuffer();
      } catch {
        fail('INVALID_INPUT', 'The selected image could not be decoded.');
      }
    }
  }
  return { path, size };
}
export async function stageFieldFile(
  db: PoolClient,
  ctx: FieldRecordContext,
  meta: Input,
  file: Awaited<ReturnType<typeof inspectFieldFile>>,
  hash: Buffer,
  offlineVisit = false
) {
  const { path, size } = file;
  return saveSource(db, ctx, meta, size, hash, createReadStream(path, { highWaterMark: 1048576 }), offlineVisit);
}
export async function ownedAsset(db: PoolClient, ctx: FieldRecordContext, parent: FieldParent, id: string) {
  const row = (
    await db.query<FieldAsset>(
      `SELECT m.id,m.display_name name,m.mime_type AS "mimeType",m.byte_length::int AS "byteCount" FROM field_asset_uploads u
 JOIN media_assets m ON(m.tenant_id,m.id)=(u.tenant_id,u.id) WHERE u.tenant_id=$1 AND u.id=$2 AND u.author_id=$3 AND u.parent_kind=$4 AND u.parent_id=$5 AND m.scan_state='ready'`,
      [ctx.actor.tenantId, uuid(id), ctx.actor.memberId, parent.kind, parent.id]
    )
  ).rows[0];
  if (!row) fail('NOT_FOUND', 'Staged attachment is unavailable for this work record.');
  return row;
}
export async function getFieldAsset(
  db: PoolClient,
  ctx: FieldRecordContext,
  parent: FieldParent,
  id: string
) {
  const b = await fieldParent(db, ctx, parent),
    t = ctx.actor.tenantId;
  const row = (
    await db.query<
      FieldAsset & {
        staged_note: boolean;
        staged_checklist: boolean;
        linked_note: boolean;
        checklist_photo: boolean;
      }
    >(
      `SELECT m.id,m.display_name name,m.mime_type AS "mimeType",m.byte_length::int AS "byteCount",
 (u.author_id=$3 AND u.parent_kind=$4 AND u.parent_id=$5 AND u.purpose='note') staged_note,
 (u.author_id=$3 AND u.parent_kind=$4 AND u.parent_id=$5 AND u.purpose='checklist') staged_checklist,
 EXISTS(SELECT FROM field_attachments f JOIN note_links l ON(l.tenant_id,l.note_id)=(f.tenant_id,f.record_id)
 WHERE f.record_kind='note' AND f.tenant_id=m.tenant_id AND f.asset_id IN(m.id,a.asset_id) AND l.record_kind=$4 AND l.record_id=$5) linked_note,
 EXISTS(SELECT FROM checklist_photos p JOIN checklist_instances i ON(i.tenant_id,i.id)=(p.tenant_id,p.instance_id)
 WHERE p.tenant_id=m.tenant_id AND p.asset_id IN(m.id,a.asset_id) AND i.schedule_item_id=$6) checklist_photo
 FROM field_asset_uploads u JOIN media_assets m ON(m.tenant_id,m.id)=(u.tenant_id,u.id)
 LEFT JOIN media_annotations a ON(a.tenant_id,a.rendered_asset_id)=(m.tenant_id,m.id)
 WHERE u.tenant_id=$1 AND u.id=$2 AND m.scan_state='ready'`,
      [t, uuid(id), ctx.actor.memberId, parent.kind, parent.id, b.itemId]
    )
  ).rows[0];
  if (!row) fail('NOT_FOUND', 'Field attachment unavailable.');
  let permitted = false;
  if (row.staged_note || row.linked_note) {
    try {
      fieldDecision(b, 'OPS068', 'read', 'readFieldNotes');
      permitted = true;
    } catch (e) {
      if ((e as { code: string }).code !== 'FORBIDDEN') throw e;
    }
  }
  if (!permitted && (row.staged_checklist || row.checklist_photo)) {
    fieldDecision(b, 'OPS073', 'read', 'readFieldChecklists');
    permitted = true;
  }
  if (!permitted) fail('NOT_FOUND', 'Field attachment unavailable.');
  const { name, mimeType, byteCount } = row;
  return { id: row.id, name, mimeType, byteCount };
}
export async function getFieldChunk(db: PoolClient, tenant: string, id: string, index: number) {
  const asset = (await db.query<StoredObject & {storage_offloaded:boolean; size:number; content:Buffer|null}>(
    `SELECT m.storage_offloaded,m.storage_driver,m.storage_key,m.sha256,m.byte_length::int size,c.content
     FROM media_assets m LEFT JOIN field_asset_chunks c ON(c.tenant_id,c.asset_id,c.position)=(m.tenant_id,m.id,$3)
     WHERE m.tenant_id=$1 AND m.id=$2`, [tenant,id,index]
  )).rows[0];
  if (!asset?.storage_offloaded) return asset?.content ?? undefined;
  const start = index * storageChunkSize;
  if (start >= asset.size) return undefined;
  return readStoredObject(tenant,asset,{start,end:Math.min(asset.size,start+storageChunkSize)-1});
}
