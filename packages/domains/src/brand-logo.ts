import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import sharp from 'sharp';
import { invalid } from './intake-validation.ts';

export async function saveBrandLogo(
  db: PoolClient,
  tenant: string,
  memberId: string,
  base64: string,
  displayName: 'Business logo' | 'Team portrait' = 'Business logo'
): Promise<string> {
  if (typeof base64 !== 'string' || !base64.length || base64.length > 1_398_104)
    invalid('Choose a PNG or JPEG logo up to 1 MiB.');
  const source = Buffer.from(base64, 'base64');
  if (source.length > 1_048_576 || source.toString('base64') !== base64) invalid('Invalid logo image.');
  let png: Buffer;
  try {
    const image = sharp(source, { limitInputPixels: 9_000_000, failOn: 'warning' });
    const info = await image.metadata();
    if (!['png', 'jpeg'].includes(info.format) || (info.pages ?? 1) !== 1) throw new Error();
    png = await image
      .autoOrient()
      .resize({ width: 480, height: 480, fit: 'inside', withoutEnlargement: true })
      .png()
      .toBuffer();
  } catch {
    invalid('Choose a valid single-image PNG or JPEG logo up to 9 megapixels.');
  }
  const id = randomUUID();
  await db.query(
    `INSERT INTO media_assets(tenant_id,id,created_by,storage_key,byte_length,mime_type,display_name,sha256,scan_state)
    VALUES($1,$2,$3,$4,$5,'image/png',$7,$6,'ready')`,
    [tenant, id, memberId, 'branding/' + id, png.length, createHash('sha256').update(png).digest(),displayName]
  );
  await db.query('INSERT INTO brand_image_content(tenant_id,id,png) VALUES($1,$2,$3)', [tenant, id, png]);
  return id;
}

// Callers select the ID from the authorized form or portal settings.
export async function readBrandLogo(db: PoolClient, tenant: string, id: string): Promise<Buffer | null> {
  const result = await db.query<{ png: Buffer }>(
    `SELECT b.png FROM brand_image_content b JOIN media_assets m
    ON (m.tenant_id,m.id)=(b.tenant_id,b.id) WHERE b.tenant_id=$1 AND b.id=$2 AND m.scan_state='ready'`,
    [tenant, id]
  );
  return result.rows[0]?.png ?? null;
}
