import type { Pool, PoolClient } from 'pg';
import {
  globalStorageLimit,
  objectStorage,
  storageDriver,
  type StorageDriver
} from '../../connectors/src/object-storage.ts';
import { recurringTransaction } from './recurring-transaction.ts';

export const storageChunkSize = 1048576;
export async function uploadDriver(db: PoolClient) {
  const limit = globalStorageLimit();
  if (limit !== undefined)
    await db.query("SELECT set_config('fsm.max_total_storage_bytes',$1,true)", [limit]);
  return storageDriver();
}
export interface StoredObject {
  storage_driver: Exclude<StorageDriver, 'postgres'>;
  storage_key: string;
  sha256: Buffer;
}
export function objectKey(tenant: string, asset: StoredObject) {
  return tenant + '/' + asset.sha256.toString('hex') + '/' + asset.storage_key;
}
export async function readStoredObject(
  t: string,
  asset: StoredObject,
  range?: { start: number; end: number }
) {
  return objectStorage(asset.storage_driver).get(objectKey(t, asset), range);
}

// The database commit publishes a complete upload. Until the worker commits the
// driver switch, every reader can still use the original transactional bytes.
export function offloadMedia(pool: Pool, tenant: string, deletionsOnly = false) {
  return recurringTransaction(pool, tenant, async (db) => {
    const deletion = (
      await db.query<StoredObject & { id: string }>(
        'SELECT * FROM media_object_deletions WHERE tenant_id=$1 ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED',
        [tenant]
      )
    ).rows[0];
    if (deletion) {
      await objectStorage(deletion.storage_driver).delete(objectKey(tenant, deletion));
      await db.query('DELETE FROM media_object_deletions WHERE tenant_id=$1 AND id=$2', [
        tenant,
        deletion.id
      ]);
      return true;
    }
    if (deletionsOnly) return false;
    const asset = (
      await db.query<StoredObject & { id: string; byte_length: string }>(
        `SELECT id,storage_driver,storage_key,sha256,byte_length FROM media_assets
       WHERE tenant_id=$1 AND storage_driver<>'postgres' AND NOT storage_offloaded
       ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [tenant]
      )
    ).rows[0];
    if (!asset) return false;
    const intake = asset.storage_key.startsWith('intake/');
    const args = [tenant, asset.id];
    async function* chunks() {
      if (intake) {
        const { rows } = await db.query(
          'SELECT content FROM intake_image_content WHERE tenant_id=$1 AND id=$2',
          args
        );
        if (rows.length) yield rows[0].content as Buffer;
      } else {
        for (let n = 0; ; n++) {
          const { rows } = await db.query(
            'SELECT content FROM field_asset_chunks WHERE tenant_id=$1 AND asset_id=$2 AND position=$3',
            [...args, n]
          );
          if (!rows.length) break;
          yield rows[0].content as Buffer;
        }
      }
    }
    await objectStorage(asset.storage_driver).put(objectKey(tenant, asset), {
      bytes: chunks(),
      size: Number(asset.byte_length),
      sha256: asset.sha256.toString('hex')
    });
    await db.query(
      intake
        ? 'DELETE FROM intake_image_content WHERE tenant_id=$1 AND id=$2'
        : 'DELETE FROM field_asset_chunks WHERE tenant_id=$1 AND asset_id=$2',
      args
    );
    await db.query('UPDATE media_assets SET storage_offloaded=true WHERE tenant_id=$1 AND id=$2', args);
    return true;
  });
}
