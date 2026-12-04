import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { open, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { renderHeif } from './field-records-heif.ts';
import type { FieldParent, FieldAsset } from '../../contracts/src/field-records.ts';
import {
  fieldParent,
  fieldDecision,
  fieldCommand,
  fail,
  label,
  type FieldRecordContext
} from './field-records-access.ts';
import { getFieldAsset, getFieldChunk, stageFieldAsset } from './field-records-media.ts';

type Point = { x: number; y: number };
export type Mark = {
  kind: 'stroke' | 'rectangle' | 'ellipse' | 'text';
  color: string;
  width: number;
  points: Point[];
  text?: string;
};
export function checkedMarks(input: Mark[]): Mark[] {
  if (!Array.isArray(input) || !input.length || input.length > 200)
    fail('INVALID_INPUT', 'Choose one to 200 annotations.');
  return input.map((m) => {
    if (
      !m ||
      !['stroke', 'rectangle', 'ellipse', 'text'].includes(m.kind) ||
      !/^#[\da-f]{6}$/i.test(m.color) ||
      !Number.isFinite(m.width) ||
      m.width < 0.001 ||
      m.width > 0.2
    )
      fail('INVALID_INPUT', 'Invalid drawing style.');
    if (
      !Array.isArray(m.points) ||
      m.points.length > (m.kind === 'stroke' ? 4000 : m.kind === 'text' ? 1 : 2) ||
      m.points.length < (m.kind === 'text' ? 1 : 2) ||
      !m.points.every(
        (p) =>
          p && Number.isFinite(p.x) && p.x >= 0 && p.x <= 1 && Number.isFinite(p.y) && p.y >= 0 && p.y <= 1
      )
    )
      fail('INVALID_INPUT', 'Annotation coordinates must lie within the photo.');
    return {
      ...m,
      points: m.points.map(({ x, y }) => ({ x, y })),
      text: m.kind === 'text' ? label(m.text, 250) : undefined
    };
  });
}
export async function withFieldImage<T>(
  db: PoolClient,
  tenant: string,
  asset: FieldAsset,
  use: (p: string) => Promise<T>
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'fsm-photo-')),
    path = join(dir, 'input');
  try {
    const file = await open(path, 'wx', 0o600);
    try {
      let size = 0;
      for (let index = 0; size < asset.byteCount; index++) {
        const c = await getFieldChunk(db, tenant, asset.id, index);
        if (!c) fail('CONFLICT', 'Stored attachment is incomplete.');
        await file.writeFile(c);
        size += c.length;
      }
    } finally {
      await file.close();
    }
    if (asset.mimeType === 'image/heic' || asset.mimeType === 'image/heif') {
      const png = join(dir, 'preview.png');
      await writeFile(png, await renderHeif(path), { mode: 0o600 });
      return await use(png);
    }
    return await use(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
function overlay(marks: Mark[], w: number, h: number) {
  const tags = marks.map((m) => {
    const pts = m.points.map((p) => ({ x: p.x * w, y: p.y * h })),
      a = pts[0],
      b = pts.at(-1)!,
      width = Math.max(1, m.width * Math.min(w, h));
    const style = ' fill="none" stroke="' + m.color + '" stroke-width="' + width + '"';
    if (m.kind === 'stroke')
      return (
        '<polyline' +
        style +
        ' stroke-linejoin="round" stroke-linecap="round" points="' +
        pts.map((p) => p.x + ',' + p.y).join(' ') +
        '"/>'
      );
    if (m.kind === 'rectangle')
      return (
        '<rect' +
        style +
        ' x="' +
        Math.min(a.x, b.x) +
        '" y="' +
        Math.min(a.y, b.y) +
        '" width="' +
        Math.abs(a.x - b.x) +
        '" height="' +
        Math.abs(a.y - b.y) +
        '"/>'
      );
    if (m.kind === 'ellipse')
      return (
        '<ellipse' +
        style +
        ' cx="' +
        (a.x + b.x) / 2 +
        '" cy="' +
        (a.y + b.y) / 2 +
        '" rx="' +
        Math.abs(a.x - b.x) / 2 +
        '" ry="' +
        Math.abs(a.y - b.y) / 2 +
        '"/>'
      );
    const text = m.text!.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    return (
      '<text fill="' +
      m.color +
      '" x="' +
      a.x +
      '" y="' +
      a.y +
      '" font-family="sans-serif" font-size="' +
      Math.max(10, width * 4) +
      '">' +
      text +
      '</text>'
    );
  });
  return Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '">' + tags.join('') + '</svg>'
  );
}
export async function readFieldAnnotation(
  db: PoolClient,
  ctx: FieldRecordContext,
  parent: FieldParent,
  assetId: string
) {
  await getFieldAsset(db, ctx, parent, assetId);
  return (
    (
      await db.query(
        'SELECT revision,drawing,rendered_asset_id AS "renderedId" FROM media_annotations WHERE tenant_id=$1 AND asset_id=$2 ORDER BY revision DESC LIMIT 1',
        [ctx.actor.tenantId, assetId]
      )
    ).rows[0] ?? { revision: 0, drawing: [], renderedId: null }
  );
}
export async function annotateFieldPhoto(
  db: PoolClient,
  ctx: FieldRecordContext,
  input: {
    parent: FieldParent;
    commandId: string;
    assetId: string;
    expectedRevision: number;
    drawing: Mark[];
    purpose: 'note' | 'checklist';
  }
) {
  const b = await fieldParent(db, ctx, input.parent);
  fieldDecision(b, 'OPS-SUP12');
  if (!['note', 'checklist'].includes(input.purpose))
    fail('INVALID_INPUT', 'Choose an attachment destination.');
  const asset = await getFieldAsset(db, ctx, input.parent, input.assetId);
  if (!['image/png', 'image/jpeg', 'image/heif', 'image/heic'].includes(asset.mimeType))
    fail('INVALID_INPUT', 'Select a photo for markup.');
  const marks = checkedMarks(input.drawing);
  return fieldCommand(db, ctx, input.commandId, 'photo.annotate', input, async () => {
    const t = ctx.actor.tenantId;
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [t + '/annotation/' + asset.id]);
    if ((await readFieldAnnotation(db, ctx, input.parent, asset.id)).revision !== input.expectedRevision)
      fail('CONFLICT', 'This photo annotation has changed.');
    const composite = await withFieldImage(db, t, asset, async (path) => {
      return compositePhoto(path,marks);
    });
    const out = await stageFieldAsset(db, ctx, {
      commandId: randomUUID(),
      parent: input.parent,
      name: asset.name.replace(/\.[^.]+$/, '') + '-marked.png',
      mimeType: 'image/png',
      bytes: composite.bytes,
      purpose: input.purpose
    });
    const revision = input.expectedRevision + 1;
    await db.query(
      'INSERT INTO media_annotations(tenant_id,asset_id,rendered_asset_id,author_id,revision,canvas_width,canvas_height,drawing) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [
        t,
        asset.id,
        out.id,
        ctx.actor.memberId,
        revision,
        composite.width,
        composite.height,
        JSON.stringify(marks)
      ]
    );
    return { revision, drawing: marks, renderedId: out.id };
  });
}

export async function fieldImagePreview(db: PoolClient, t: string, asset: FieldAsset, offline = false) {
  if (offline) return withFieldImage(db,t,asset,path=>sharp(path,{limitInputPixels:64000000}).rotate().resize({width:512,height:512,fit:"inside",withoutEnlargement:true}).jpeg({quality:72}).toBuffer());
  return withFieldImage(db, t, asset, (path) =>
    sharp(path, { limitInputPixels: 64000000 })
      .rotate()
      .resize({ width: 1536, height: 1536, fit: 'inside', withoutEnlargement: true })
      .png()
      .toBuffer()
  );
}

export async function compositePhoto(path:string,marks:Mark[]){
      try {
        const base = await sharp(path, { limitInputPixels: 64000000 })
          .rotate()
          .resize({ width: 3072, height: 3072, fit: 'inside', withoutEnlargement: true })
          .png()
          .toBuffer({ resolveWithObject: true });
        const { width, height } = base.info,
          bytes = await sharp(base.data)
            .composite([{ input: overlay(marks, width, height) }])
            .png()
            .toBuffer();
        return { bytes, width, height };
      } catch {
        fail('INVALID_INPUT', 'This photo could not be rendered.');
      }
}
