import { randomUUID } from 'expo-crypto';
import { deleteDatabaseAsync } from 'expo-sqlite';
import { openPartition } from './field/partition';
import { receiptSchema, sqliteReceipts } from './receipt-store';
import type { StorageOwner } from './transport';

async function openReceipts(scope: string) {
  const db = await openPartition('fieldwork-receipts-' + scope + '.db', 'receipts.' + scope);
  try {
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
