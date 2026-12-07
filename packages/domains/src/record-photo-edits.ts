import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PoolClient } from 'pg';
import sharp from 'sharp';
import {
  authorize,
  authorizeNamed,
  type Target,
  type PolicyDecision,
  type TrustedPolicyContext,
} from '../../policy/src/index.ts';
import { fieldCommand, uuid, fail, type FieldRecordContext } from './field-records-access.ts';
import { checkedMarks, compositePhoto, type Mark, type FieldTransaction } from './field-records-markup.ts';
import { renderHeif } from './field-records-heif.ts';
import { authorizeQuoteMedia } from './quote-media-access.ts';
import { inspectQuoteUpload, storeQuoteAsset, MediaError, type QuoteMediaKind } from './quote-media.ts';
import { requestScopeTarget, readIntakePhoto } from './intake.ts';
import { access, memberTarget, WorkError } from './workforce-access.ts';

export type RecordImage = {
  kind: 'request' | 'quote' | 'expense' | 'receipt';
  recordId: string;
  assetId: string;
  mediaKind?: QuoteMediaKind;
};
type Photo = {
  id: string;
  name: string;
  mime: string;
  size: number;
  owner?: string;
  mode?: string;
  editable: boolean;
  quoteKind?: QuoteMediaKind;
};
// Posting preserves the receipt artwork on the exact source image. A later expense
// edit gets its own revision without changing the submitted evidence.
const editOrigin = `FROM record_photo_edits p WHERE p.tenant_id=$1 AND (
  (p.record_kind=$2 AND p.record_id=$3) OR
  ($2='expense' AND p.record_kind='receipt' AND EXISTS(SELECT FROM expenses e
     WHERE e.tenant_id=p.tenant_id AND e.id=$3 AND e.ocr_document_id=p.record_id AND e.receipt_asset_id=p.original_id)))`;
async function source(db: PoolClient, ctx: FieldRecordContext, i: RecordImage, changing = false) {
  const t = ctx.actor.tenantId,
    r = uuid(i.recordId),
    a = uuid(i.assetId);
  if (!['request', 'quote', 'expense', 'receipt'].includes(i.kind))
    fail('INVALID_INPUT', 'Choose a supported record.');
  const original =
    (
      await db.query<{ id: string }>(`SELECT original_id AS id ${editOrigin} AND rendered_id=$4`, [
        t,
        i.kind,
        r,
        a,
      ])
    ).rows[0]?.id ?? a;
  let proof: PolicyDecision,
    target: Target,
    policy: TrustedPolicyContext = ctx.policy,
    photo: Photo | undefined;
  const fields = 'm.id,m.display_name name,m.mime_type mime,m.byte_length::int size';
  const ready =
    " AND m.scan_state='ready' AND m.mime_type IN('image/png','image/jpeg','image/heic','image/heif','image/webp')";
  if (i.kind === 'quote') {
    photo = (
      await db.query<Photo>(
        `SELECT ${fields},l.kind AS "quoteKind",q.status IN ('draft','changes_requested') editable FROM quote_asset_links l
       JOIN quotes q ON(q.tenant_id,q.id)=(l.tenant_id,l.quote_id) JOIN media_assets m ON(m.tenant_id,m.id)=(l.tenant_id,$3::uuid)
       WHERE l.tenant_id=$1 AND l.quote_id=$2 AND (l.asset_id=$3 OR EXISTS(
         SELECT FROM record_photo_edits prior WHERE prior.tenant_id=l.tenant_id AND prior.record_kind='quote'
           AND prior.record_id=l.quote_id AND prior.original_id=$3 AND prior.rendered_id=l.asset_id))
       AND ($4::text IS NULL OR l.kind=$4) ${ready} ORDER BY (l.asset_id=$5) DESC,l.kind LIMIT 1`,
        [t, r, original, i.mediaKind ?? null, a]
      )
    ).rows[0];
    if (!photo) fail('NOT_FOUND', 'Photo unavailable.');
    const auth = await authorizeQuoteMedia(db, policy, r, changing ? photo.quoteKind : undefined, changing);
    if (!changing && photo.editable) {
      try {
        await authorizeQuoteMedia(db, policy, r, photo.quoteKind);
      } catch (error) {
        if (error instanceof MediaError && [403, 409].includes(error.status)) photo.editable = false;
        else throw error;
      }
    }
    proof = auth.read;
    target = auth.auth.target;
    policy = auth.auth.policy;
  } else if (i.kind === 'request') {
    target = { ...(await requestScopeTarget(db, t, r)), fields: { uploads: 'internal' } };
    const crews = (
      await db.query<{ id: string }>(
        'SELECT crew_id AS id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND member_id=$2',
        [t, ctx.actor.memberId]
      )
    ).rows;
    policy = { ...policy, principal: { ...policy.principal, crewIds: crews.map((c) => c.id) } };
    proof = authorizeNamed(policy, 'intakeRequest', {
      featureId: 'OPS022',
      operation: 'read',
      surface: 'api',
      target,
      requestedFields: ['uploads'],
    });
    if (!proof.allowed || !proof.fields.includes('uploads'))
      fail('FORBIDDEN', 'Request attachments are restricted.');
    photo = (
      await db.query<Photo>(
        `SELECT ${fields},q.status NOT IN ('converted','archived','declined') editable FROM request_uploads u
      JOIN requests q ON(q.tenant_id,q.id)=(u.tenant_id,u.request_id) JOIN media_assets m ON(m.tenant_id,m.id)=(u.tenant_id,u.asset_id)
      WHERE u.tenant_id=$1 AND u.request_id=$2 AND u.asset_id=$3 ${ready}` +
          (changing ? ' FOR SHARE OF q' : ''),
        [t, r, original]
      )
    ).rows[0];
  } else {
    const from =
      i.kind === 'expense'
        ? `e.worker_id AS owner,'manual' AS mode,e.paid_period_id IS NULL editable FROM expenses e
      JOIN media_assets m ON (m.tenant_id,m.id)=(e.tenant_id,e.receipt_asset_id) WHERE e.tenant_id=$1 AND e.id=$2 AND m.id=$3`
        : `s.member_id AS owner,s.requested_mode AS mode,d.state IN ('needs_manual','extracted') editable
        FROM ocr_documents d JOIN ocr_submissions s ON(s.tenant_id,s.id)=(d.tenant_id,d.submission_id)
        JOIN expense_file_slots f ON f.tenant_id=d.tenant_id AND f.batch_id=s.id AND(s.channel IN('mobile','job') OR f.ordinal=d.ordinal)
        JOIN media_assets m ON(m.tenant_id,m.id)=(f.tenant_id,f.asset_id) WHERE d.tenant_id=$1 AND d.id=$2 AND m.id=$3`;
    photo = (
      await db.query<Photo>(
        'SELECT ' +
          fields +
          ',' +
          from +
          ready +
          (changing ? ' FOR SHARE OF ' + (i.kind === 'expense' ? 'e' : 'd') : ''),
        [t, r, original]
      )
    ).rows[0];
    if (!photo) fail('NOT_FOUND', 'Photo unavailable.');
    const bound = await memberTarget(db, ctx, photo.owner!, r);
    target = bound.target;
    policy = bound.ctx.policy;
    proof = access(bound.ctx, 'OPS098', target, 'read');
    if (photo.mode !== 'manual') access(bound.ctx, 'EXT-003', target, 'read');
    if (changing || photo.editable) {
      try {
        const editContext = {
          ...bound.ctx,
          policy: {
            ...bound.ctx.policy,
            evidence: {
              ...bound.ctx.policy.evidence,
              transition: { expected: 'editable', current: 'editable', permitted: photo.editable },
            },
          },
        };
        if (i.kind === 'expense') access(editContext, 'OPS098', target, 'write', 'editFieldExpense');
        else access(editContext, photo.mode === 'manual' ? 'OPS096' : 'EXT-004', target, 'write');
      } catch (error) {
        if (!changing && error instanceof WorkError && error.code === 'FORBIDDEN') photo.editable = false;
        else throw error;
      }
    }
  }
  if (!photo) fail('NOT_FOUND', 'Photo unavailable.');
  const editable =
    photo.editable &&
    authorize(
      {
        ...policy,
        evidence: {
          ...policy.evidence,
          transition: { expected: 'editable', current: 'editable', permitted: true },
          requiredChecks: [{ kind: 'parent_media', targetId: r, featureId: proof.featureId }],
          nestedChecks: [{ kind: 'parent_media', decision: proof }],
        },
      },
      { featureId: 'OPS-SUP12', operation: 'write', surface: 'api', target }
    ).allowed;
  if (changing && !editable) fail('FORBIDDEN', 'Photo markup is unavailable for this record.');
  return { photo, editable };
}
async function withOriginal<T>(
  read: FieldTransaction,
  i: RecordImage,
  photo: Photo,
  fn: (path: string, dir: string) => Promise<T>
) {
  const dir = await mkdtemp(join(tmpdir(), 'fsm-record-image-')),
    path = join(dir, 'source');
  try {
    await read(async (db, ctx) => {
      const live = await source(db, ctx, i);
      if (live.photo.id !== photo.id) fail('CONFLICT', 'Source image has changed.');
      if (i.kind === 'request') {
        const image = await readIntakePhoto(db, ctx.actor, i.recordId, photo.id);
        await writeFile(path, image.bytes, { mode: 0o600 });
      } else {
        const f = await open(path, 'wx', 0o600);
        const table = i.kind === 'quote' ? 'quote_asset_parts' : 'expense_file_chunks',
          seq = i.kind === 'quote' ? 'part' : 'seq';
        try {
          let count = 0;
          for (let n = 0; count < photo.size; n++) {
            const chunk = (
              await db.query<{ content: Buffer }>(
                'SELECT content FROM ' + table + ' WHERE tenant_id=$1 AND asset_id=$2 AND ' + seq + '=$3',
                [ctx.actor.tenantId, photo.id, n]
              )
            ).rows[0]?.content;
            if (!chunk?.length || count + chunk.length > photo.size)
              fail('CONFLICT', 'Source image is incomplete.');
            await f.writeFile(chunk);
            count += chunk.length;
          }
        } finally {
          await f.close();
        }
      }
    });
    if (photo.mime === 'image/heic' || photo.mime === 'image/heif') {
      const png = join(dir, 'decoded');
      await writeFile(png, await renderHeif(path), { mode: 0o600 });
      return await fn(png, dir);
    }
    return await fn(path, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const latest = (db: PoolClient, t: string, i: RecordImage, a: string) =>
  db.query<{ revision: number; drawing: Mark[]; renderedId: string }>(
    `SELECT revision,drawing,rendered_id AS "renderedId" ${editOrigin} AND original_id=$4 ORDER BY (p.record_kind=$2) DESC, revision DESC LIMIT 1`,
    [t, i.kind, i.recordId, a]
  );
export async function readRecordPhoto(db: PoolClient, ctx: FieldRecordContext, i: RecordImage) {
  const { photo, editable } = await source(db, ctx, i);
  return {
    ...((await latest(db, ctx.actor.tenantId, i, photo.id)).rows[0] ?? {
      revision: 0,
      drawing: [],
      renderedId: null,
    }),
    originalId: photo.id,
    editable,
  };
}
export async function previewRecordPhoto(read: FieldTransaction, i: RecordImage) {
  const stored = await read(async (db, ctx) => {
    const { photo } = await source(db, ctx, i);
    if (i.assetId.toLowerCase() !== photo.id) {
      if (i.kind !== 'quote')
        return {
          png: (
            await db.query<{ png: Buffer }>(`SELECT png ${editOrigin} AND rendered_id=$4`, [
              ctx.actor.tenantId,
              i.kind,
              i.recordId,
              i.assetId
            ])
          ).rows[0].png
        };
      const preview = (
        await db.query<{ preview: Buffer }>(
          'SELECT preview FROM quote_asset_content WHERE tenant_id=$1 AND id=$2',
          [ctx.actor.tenantId, i.assetId]
        )
      ).rows[0];
      if (!preview?.preview) fail('NOT_FOUND', 'Photo unavailable.');
      return { preview: preview.preview };
    }
    return { photo };
  });
  if (stored.png) return stored.png;
  if (stored.preview) return sharp(stored.preview).png().toBuffer();
  return withOriginal(read, i, stored.photo!, (path) =>
    sharp(path, { limitInputPixels: 64000000 })
      .rotate()
      .resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true })
      .png()
      .toBuffer()
  );
}
type RecordAnnotation = RecordImage & { commandId: string; expectedRevision: number; drawing: Mark[] };
export async function annotateRecordPhoto(
  read: FieldTransaction,
  write: FieldTransaction,
  i: RecordAnnotation
) {
  const snapshot = await write(async (db, ctx) => {
    const { photo } = await source(db, ctx, i, true);
    const previous = (await latest(db, ctx.actor.tenantId, i, photo.id)).rows[0]?.revision ?? 0;
    return { photo, previous, marks: checkedMarks(i.drawing) };
  });
  const { marks } = snapshot;
  const apply = (image?: {
    bytes: Buffer;
    path: string;
    inspection?: Awaited<ReturnType<typeof inspectQuoteUpload>>;
  }) =>
    write(async (db, ctx) => {
      const t = ctx.actor.tenantId,
        { photo } = await source(db, ctx, i, true);
      return fieldCommand(db, ctx, i.commandId, 'record-photo.annotate', i, async () => {
        await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          t + '/photo/' + i.kind + '/' + i.recordId + '/' + photo.id
        ]);
        const previous = (await latest(db, t, i, photo.id)).rows[0]?.revision ?? 0;
        if (previous !== i.expectedRevision) fail('CONFLICT', 'This photo annotation has changed.');
        if (!image || photo.id !== snapshot.photo.id || photo.quoteKind !== snapshot.photo.quoteKind)
          fail('CONFLICT', 'Source image has changed.');
        let renderedId: string = randomUUID();
        if (i.kind === 'quote') {
          const kind = photo.quoteKind!;
          renderedId = (
            await storeQuoteAsset(db, {
              tenant: t,
              quote: i.recordId,
              member: ctx.actor.memberId,
              command: randomUUID(),
              name: photo.name.replace(/\.[^.]+$/, '') + '-marked.png',
              type: 'image/png',
              kind,
              path: image.path,
              hash: createHash('sha256').update(image.bytes).digest(),
              inspection: image.inspection!
            })
          ).assetId;
        }
        await db.query(
          `INSERT INTO record_photo_edits(tenant_id,record_kind,record_id,original_id,revision,author_id,rendered_id,drawing,png)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            t,
            i.kind,
            i.recordId,
            photo.id,
            previous + 1,
            ctx.actor.memberId,
            renderedId,
            JSON.stringify(marks),
            i.kind === 'quote' ? null : image.bytes
          ]
        );
        return { originalId: photo.id, editable: true, revision: previous + 1, drawing: marks, renderedId };
      });
    });
  if (snapshot.previous !== i.expectedRevision) return apply(); // Still honor an already completed command.
  return withOriginal(read, i, snapshot.photo, async (path, dir) => {
    const { bytes } = await compositePhoto(path, marks);
    const target = join(dir, 'rendered.png');
    if (i.kind !== 'quote') return apply({ bytes, path: target });
    await writeFile(target, bytes, { mode: 0o600 });
    const inspection = await inspectQuoteUpload(target, 'image/png', snapshot.photo.quoteKind!);
    return apply({ bytes, path: target, inspection });
  });
}
