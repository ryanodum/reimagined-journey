import { randomUUID, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import type { PoolClient } from 'pg';
import { digest } from './intake-validation.ts';
import {
  access,
  bad,
  conflict,
  id,
  lost,
  note,
  workJob,
  tenantTarget,
  type WorkContext,
} from './workforce-access.ts';
import type { ReceiptChannel, ReceiptFile, SubmitExpenses } from '../../contracts/src/expense-intake.ts';

export function expenseTarget(c: WorkContext, owner = c.actor.memberId, key = owner) {
  return { id: key, tenantId: c.actor.tenantId, ownerId: owner, memberIds: [owner] };
}
export const allowedExpense = (
  c: WorkContext,
  feature: string,
  owner = c.actor.memberId,
  key = owner,
  write = false,
) => {
  try {
    access(c, feature, expenseTarget(c, owner, key), write ? 'write' : 'read');
    return true;
  } catch (e) {
    if ((e as { code?: string }).code === 'FORBIDDEN') return false;
    throw e;
  }
};
export function checkUpload(c: WorkContext, mode: string, channel: ReceiptChannel) {
  access(
    c,
    mode === 'manual'
      ? 'OPS096'
      : channel === 'mobile'
        ? 'EXT-005'
        : channel === 'job'
          ? 'EXT-006'
          : 'EXT-001',
    expenseTarget(c),
  );
}
type Submission = Omit<SubmitExpenses, 'channel'> & {
  channel: ReceiptChannel;
  dropbox?: string;
  source?: string;
};
export async function beginExpenseBatch(db: PoolClient, c: WorkContext, input: Submission) {
  const t = c.actor.tenantId,
    k = id(input.commandId),
    mobile = ['job', 'mobile'].includes(input.channel);
  if (
    !['mobile', 'job', 'supplier_upload', 'email'].includes(input.channel) ||
    !['auto', 'manual'].includes(input.mode) ||
    !Array.isArray(input.files) ||
    input.files.length < 1 ||
    input.files.length > (mobile ? 5 : 25)
  )
    return bad('Select one to ' + (mobile ? 'five images.' : '25 files.'));
  if (input.channel === 'job' && !input.jobId) return bad('Choose a job for this receipt.');
  checkUpload(c, input.mode, input.channel);
  if (input.jobId) await workJob(db, c, input.jobId);
  for (const f of input.files) {
    if (
      !f ||
      !note(f.name, 180) ||
      /[\\/\x00-\x1f]/.test(f.name) ||
      !Number.isSafeInteger(f.size) ||
      f.size <= 0 ||
      f.size > 500_000_000 ||
      !/^[-a-z0-9]+\/[-a-z0-9+.]+$/.test(f.mime) ||
      f.mime.length > 120
    )
      return bad('Invalid attachment metadata.');
    if (mobile && !['image/jpeg', 'image/png', 'image/heic', 'image/heif'].includes(f.mime))
      return bad('Select a receipt photo.');
  }
  const hash = digest(input),
    key = input.source ?? k;
  const old = (
    await db.query(
      'SELECT id,request_hash,member_id FROM ocr_submissions WHERE tenant_id=$1 AND source_key=$2',
      [t, key],
    )
  ).rows[0];
  if (old) {
    if (old.member_id !== c.actor.memberId || !old.request_hash.equals(hash))
      return conflict('Submission key used with different files.');
    return { batchId: old.id as string };
  }
  const batchId = randomUUID();
  await db.query(
    'INSERT INTO ocr_submissions(tenant_id,id,channel,dropbox_id,job_hint_id,member_id,source_key,expected_files,requested_mode,request_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
    [
      t,
      batchId,
      input.channel,
      input.dropbox ?? null,
      input.jobId ?? null,
      c.actor.memberId,
      key,
      input.files.length,
      input.mode,
      hash,
    ],
  );
  let ordinal = 0;
  for (const f of input.files)
    await db.query(
      'INSERT INTO expense_file_slots(tenant_id,batch_id,ordinal,name,mime,expected_bytes) VALUES($1,$2,$3,$4,$5,$6)',
      [t, batchId, ++ordinal, f.name, f.mime, f.size],
    );
  return { batchId };
}
export async function expenseSlot(db: PoolClient, c: WorkContext, batchId: string, ordinal: number) {
  const slot = (
    await db.query(
      `SELECT f.name,f.mime,f.expected_bytes::int size,f.asset_id,s.sealed_at,s.channel,s.requested_mode,s.job_hint_id,m.sha256
 FROM expense_file_slots f JOIN ocr_submissions s ON(s.tenant_id,s.id)=(f.tenant_id,f.batch_id) LEFT JOIN media_assets m ON(m.tenant_id,m.id)=(f.tenant_id,f.asset_id)
 WHERE f.tenant_id=$1 AND f.batch_id=$2 AND f.ordinal=$3 AND s.member_id=$4`,
      [c.actor.tenantId, id(batchId), ordinal, c.actor.memberId],
    )
  ).rows[0];
  if (!slot) return lost('Receipt upload slot unavailable.');
  checkUpload(c, slot.requested_mode, slot.channel);
  if (slot.job_hint_id) await workJob(db, c, slot.job_hint_id);
  return slot;
}
export async function storeReceiptFile(
  db: PoolClient,
  c: WorkContext,
  batchId: string,
  ordinal: number,
  path: string,
  sha: Buffer,
) {
  const t = c.actor.tenantId,
    slot = await expenseSlot(db, c, batchId, ordinal);
  if ((await stat(path)).size !== slot.size) return bad('Receipt does not match its declared size.');
  if (slot.asset_id) {
    if (!sha.equals(slot.sha256)) return conflict('Different file already occupies this position.');
    return { assetId: slot.asset_id as string };
  }
  if (slot.sealed_at) return conflict('Submission already sealed.');
  const fd = await open(path, 'r'),
    head = Buffer.alloc(16);
  try {
    await fd.read(head, 0, 16, 0);
  } finally {
    await fd.close();
  }
  if (
    (slot.mime === 'application/pdf' && head.toString('ascii', 0, 5) !== '%PDF-') ||
    (slot.mime === 'image/png' && !head.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) ||
    (slot.mime === 'image/jpeg' && head.readUInt16BE(0) !== 0xffd8) ||
    (['image/heic', 'image/heif'].includes(slot.mime) && head.toString('ascii', 4, 8) !== 'ftyp')
  )
    return bad('The file contents do not match their type.');
  const assetId = randomUUID();
  await db.query(
    "INSERT INTO media_assets(tenant_id,id,created_by,storage_key,byte_length,mime_type,display_name,sha256,scan_state) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'ready')",
    [t, assetId, c.actor.memberId, 'expense/' + assetId, slot.size, slot.mime, slot.name, sha],
  );
  let n = 0;
  for await (const bytes of createReadStream(path, { highWaterMark: 1_048_576 }))
    await db.query('INSERT INTO expense_file_chunks(tenant_id,asset_id,seq,content) VALUES($1,$2,$3,$4)', [
      t,
      assetId,
      n++,
      bytes,
    ]);
  await db.query(
    'UPDATE expense_file_slots SET asset_id=$4 WHERE tenant_id=$1 AND batch_id=$2 AND ordinal=$3',
    [t, batchId, ordinal, assetId],
  );
  return { assetId };
}
export async function sealExpenseBatch(db: PoolClient, c: WorkContext, batchId: string) {
  const slot = await expenseSlot(db, c, batchId, 1),
    t = c.actor.tenantId;
  if (!slot.sealed_at) {
    const all = (
      await db.query<ReceiptFile & { ordinal: number; asset_id: string | null }>(
        'SELECT * FROM expense_file_slots WHERE tenant_id=$1 AND batch_id=$2 ORDER BY ordinal',
        [t, batchId],
      )
    ).rows;
    if (all.some((f) => !f.asset_id)) return conflict('Upload every file before submitting.');
    const group = ['mobile', 'job'].includes(slot.channel);
    for (const f of group ? [all[0]] : all) {
      const queue = slot.requested_mode === 'auto' && (group || f.mime === 'application/pdf');
      await db.query(
        'INSERT INTO ocr_documents(tenant_id,submission_id,asset_id,ordinal,state,proposed_job_id,match_reason) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [
          t,
          batchId,
          f.asset_id,
          f.ordinal,
          queue ? 'queued' : 'needs_manual',
          slot.job_hint_id,
          slot.job_hint_id ? 'Upload job' : null,
        ],
      );
    }
    await db.query('UPDATE ocr_submissions SET sealed_at=now() WHERE tenant_id=$1 AND id=$2', [t, batchId]);
  }
  return {
    batchId,
    documents: (
      await db.query<{ id: string }>(
        'SELECT id FROM ocr_documents WHERE tenant_id=$1 AND submission_id=$2 ORDER BY ordinal',
        [t, batchId],
      )
    ).rows.map((r) => r.id),
  };
}
export function forwardDomain() {
  const value =
    process.env.FSM_EXPENSE_FORWARD_DOMAIN ??
    (process.env.NODE_ENV === 'production' ? '' : 'expenses.localhost');
  if (!/^[a-z0-9.-]+$/.test(value)) throw Error('Configure the inbound email domain.');
  return value;
}
export async function expenseForwarding(
  db: PoolClient,
  c: WorkContext,
  action: 'enable' | 'rotate' | 'disable',
) {
  access(c, 'EXT-002', tenantTarget(c));
  if (!['enable', 'rotate', 'disable'].includes(action)) return bad('Invalid forwarding setting.');
  const t = c.actor.tenantId,
    existing = (
      await db.query('SELECT address_key FROM expense_dropboxes WHERE tenant_id=$1 AND active', [t])
    ).rows[0];
  if (action === 'enable' && existing) return { address: existing.address_key + '@' + forwardDomain() };
  if (existing)
    await db.query(
      'UPDATE expense_dropboxes SET active=false,rotated_at=now() WHERE tenant_id=$1 AND active',
      [t],
    );
  if (action === 'disable') return { address: null };
  const tag = 'receipts-' + randomBytes(20).toString('hex');
  await db.query('INSERT INTO expense_dropboxes(tenant_id,address_key,owner_member_id) VALUES($1,$2,$3)', [
    t,
    tag,
    c.actor.memberId,
  ]);
  return { address: tag + '@' + forwardDomain() };
}
