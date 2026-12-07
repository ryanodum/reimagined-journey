import { randomUUID } from 'expo-crypto';
import { openDatabaseAsync, deleteDatabaseAsync } from 'expo-sqlite';
import { dbCipher } from './field/spool';
import { receiptSchema, sqliteReceipts } from './receipt-store';
import type { StorageOwner } from './transport';

async function openReceipts(scope: string) {
  const db = await openDatabaseAsync('fieldwork-receipts-' + scope + '.db');
  try {
    // Use a distinct Keychain/Keystore entry and database from the offline field day.
    const key = await dbCipher('receipts.' + scope);
    if (!key || !/^[\da-f]{64}$/.test(key)) throw Error('Receipt storage unavailable.');
    await db.execAsync('PRAGMA key="x\'' + key + '\'"');
    if (!await db.getFirstAsync('PRAGMA cipher_version')) throw Error('Receipt storage unavailable.');
    await db.execAsync(receiptSchema);
    return {store:sqliteReceipts(db, randomUUID),async erase(){
      await db.closeAsync();
      await deleteDatabaseAsync('fieldwork-receipts-' + scope + '.db');
    }};
  } catch (error) {
    await db.closeAsync();
    throw error;
  }
}
const partitions = new Map<string, ReturnType<typeof openReceipts>>();
export function paymentIntents(viewer: StorageOwner) {
  const scope = viewer.tenantId + '.' + viewer.memberId;
  let result = partitions.get(scope);
  if (!result) {
    result = openReceipts(scope).catch(error => { partitions.delete(scope); throw error; });
    partitions.set(scope, result);
  }
  return result.then(p => p.store);
}

export async function pendingPaymentCount(viewer: StorageOwner) {
  return (await paymentIntents(viewer)).pendingCount();
}

export async function erasePaymentIntents(viewer?: StorageOwner) {
  if (viewer) {
    const scope=viewer.tenantId+'.'+viewer.memberId;
    if (!partitions.has(scope)) await paymentIntents(viewer);
  }
  for (const [scope, partition] of partitions) {
    try { await (await partition).erase(); } finally { partitions.delete(scope); }
  }
}
