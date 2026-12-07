import { randomUUID, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import sharp from 'sharp';
import type { PoolClient } from 'pg';
import type { TrustedPolicyContext } from '../../policy/src/index.ts';
import { contentKey, fail } from './receptionist-core.ts';
import { threadTarget, humanNumber, permission, smsConsent } from './communications.ts';
import { phoneOrigin } from '../../connectors/src/telephony.ts';
export async function inspectTextImage(bytes: Buffer, mime: string) {
  if (
    bytes.length < 1 ||
    bytes.length > 5_000_000 ||
    !['image/jpeg', 'image/png', 'image/webp'].includes(mime)
  )
    fail('INVALID_INPUT', 'Upload a JPEG, PNG or WebP image up to 5 MB.');
  const digest = createHash('sha256').update(bytes).digest();
  try {
    const image = sharp(bytes, { limitInputPixels: 32_000_000, failOn: 'error' });
    const meta = await image.metadata();
    if ('image/' + meta.format !== mime || (meta.pages && meta.pages > 1))
      fail('INVALID_INPUT', 'Image content does not match its file type.');
    await image.stats();
  } catch {
    fail('INVALID_INPUT', 'The complete image could not be decoded.');
  }
  return { bytes, mime, digest };
}
export async function storeTextImage(
  db: PoolClient,
  t: string,
  thread: string,
  member: string | null,
  command: string,
  image: Awaited<ReturnType<typeof inspectTextImage>>
) {
  const { bytes, mime, digest } = image;
  const saved = (
    await db.query<{ id: string; thread_id: string; uploader_id: string | null; sha256: Buffer }>(
      'SELECT b.id,b.thread_id,b.uploader_id,m.sha256 FROM comms_image_bytes b JOIN media_assets m ON(m.tenant_id,m.id)=(b.tenant_id,b.id) WHERE b.tenant_id=$1 AND b.command_id=$2',
      [t, command]
    )
  ).rows[0];
  if (saved) {
    if (saved.thread_id !== thread || saved.uploader_id !== member || !saved.sha256.equals(digest))
      fail('CONFLICT', 'Upload ID already used.');
    return saved.id;
  }
  const id = randomUUID(),
    name = 'Message image.' + (mime === 'image/jpeg' ? 'jpg' : mime.substring(6));
  await db.query(
    "INSERT INTO media_assets(tenant_id,id,storage_key,byte_length,mime_type,display_name,sha256,scan_state) VALUES($1,$2,$3,$4,$5,$6,$7,'ready')",
    [t, id, 'communications/' + id, bytes.length, mime, name, digest]
  );
  await db.query(
    'INSERT INTO comms_image_bytes(tenant_id,id,thread_id,uploader_id,bytes,command_id) VALUES($1,$2,$3,$4,$5,$6)',
    [t, id, thread, member, bytes, command]
  );
  return id;
}
export async function authorizeTextImage(db: PoolClient, p: TrustedPolicyContext, thread: string) {
  const { target, r } = await threadTarget(db, p, thread),
    n = await humanNumber(db, p.account.id, r.local_number_id);
  permission(p, 'AP-102', 'write', target, {
    humanBoundNumber: n?.id === r.local_number_id,
    communication: await smsConsent(db, p.account.id, r.remote_address, r.local_number_id)
  });
}
export async function uploadTextImage(
  db: PoolClient,
  p: TrustedPolicyContext,
  thread: string,
  cmd: string,
  image: Awaited<ReturnType<typeof inspectTextImage>>
) {
  await authorizeTextImage(db, p, thread);
  return storeTextImage(db, p.account.id, thread, p.principal.id, cmd, image);
}
export async function bindTextImages(
  db: PoolClient,
  t: string,
  thread: string,
  id: string,
  member: string | null,
  ids: string[]
) {
  if (!Array.isArray(ids) || ids.length > 10 || new Set(ids).size !== ids.length)
    fail('INVALID_INPUT', 'Select up to ten different images.');
  const prior = (
    await db.query<{ asset_id: string }>(
      'SELECT asset_id FROM message_media WHERE tenant_id=$1 AND message_id=$2 ORDER BY position',
      [t, id]
    )
  ).rows;
  if (prior.length) {
    if (JSON.stringify(prior.map((x) => x.asset_id)) !== JSON.stringify(ids))
      fail('CONFLICT', 'Message image selection changed.');
    return;
  }
  if (!ids.length) return;
  const r = (
    await db.query<{ id: string; byte_length: string }>(
      "SELECT b.id,m.byte_length FROM comms_image_bytes b JOIN media_assets m ON(m.tenant_id,m.id)=(b.tenant_id,b.id) WHERE b.tenant_id=$1 AND b.thread_id=$2 AND b.uploader_id IS NOT DISTINCT FROM $3::uuid AND b.id=ANY($4) AND m.scan_state='ready' AND b.created_at>now()-interval '24 hours' AND NOT EXISTS(SELECT FROM message_media mx WHERE mx.tenant_id=b.tenant_id AND mx.asset_id=b.id)",
      [t, thread, member, ids]
    )
  ).rows;
  if (r.length !== ids.length) fail('FORBIDDEN', 'One or more message images are unavailable.');
  for (const [i, asset] of ids.entries())
    await db.query(
      'INSERT INTO message_media(tenant_id,message_id,asset_id,position,mms,byte_count) VALUES($1,$2,$3,$4,true,$5)',
      [t, id, asset, i + 1, r.find((x) => x.id === asset)!.byte_length]
    );
  await db.query("UPDATE communication_messages SET channel='mms' WHERE tenant_id=$1 AND id=$2", [t, id]);
}
const sign = (key: Buffer, t: string, id: string, asset: string, until: string) =>
  createHmac('sha256', key).update(`provider-media/${t}/${id}/${asset}/${until}`).digest('hex');
export async function outboundImages(db: PoolClient, t: string, id: string) {
  const rows = (
    await db.query<{ asset_id: string }>(
      'SELECT asset_id FROM message_media WHERE tenant_id=$1 AND message_id=$2 ORDER BY position',
      [t, id]
    )
  ).rows;
  if (!rows.length) return [];
  const until = String(Math.floor(Date.now() / 1000) + 86400),
    key = await contentKey(db, t);
  return rows.map(
    (x) =>
      `${phoneOrigin()}/provider-media/${t}/${id}/${x.asset_id}?expires=${until}&sig=${sign(key, t, id, x.asset_id, until)}`
  );
}
export async function providerImage(
  db: PoolClient,
  t: string,
  id: string,
  asset: string,
  until: string,
  token: string
) {
  const now = Math.floor(Date.now() / 1000);
  if (
    !/^\d{10}$/.test(until) ||
    Number(until) < now ||
    Number(until) > now + 86400 ||
    !/^[\da-f]{64}$/.test(token) ||
    !timingSafeEqual(Buffer.from(token), Buffer.from(sign(await contentKey(db, t), t, id, asset, until)))
  )
    fail('FORBIDDEN', 'Media access expired.');
  const r = (
    await db.query<{ bytes: Buffer; mime_type: string }>(
      "SELECT b.bytes,a.mime_type FROM message_media m JOIN comms_image_bytes b ON(b.tenant_id,b.id)=(m.tenant_id,m.asset_id) JOIN media_assets a ON(a.tenant_id,a.id)=(b.tenant_id,b.id) JOIN comms_sms_queue q ON(q.tenant_id,q.message_id)=(m.tenant_id,m.message_id) WHERE m.tenant_id=$1 AND m.message_id=$2 AND m.asset_id=$3 AND q.state IN('submitting','accepted','delivered') AND a.scan_state='ready'",
      [t, id, asset]
    )
  ).rows[0];
  if (!r) fail('NOT_FOUND', 'Media unavailable.');
  return r;
}
