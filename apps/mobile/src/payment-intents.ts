import { randomUUID } from 'expo-crypto';
import { openDatabaseAsync } from 'expo-sqlite';
import { dbCipher } from './field/spool';
import { receiptSchema, sqliteReceipts } from './receipt-store';
import type { Viewer } from './transport';

async function openReceipts(scope: string) {
  const db = await openDatabaseAsync('fieldwork-receipts-' + scope + '.db');
  try {
    // Use a distinct Keychain/Keystore entry and database from the offline field day.
    const key = await dbCipher('receipts.' + scope);
    if (!key || !/^[\da-f]{64}$/.test(key)) throw Error('Receipt storage unavailable.');
    await db.execAsync('PRAGMA key="x\'' + key + '\'"');
    if (!await db.getFirstAsync('PRAGMA cipher_version')) throw Error('Receipt storage unavailable.');
    await db.execAsync(receiptSchema);
    return sqliteReceipts(db, randomUUID);
  } catch (error) {
    await db.closeAsync();
    throw error;
  }
}
const partitions = new Map<string, ReturnType<typeof openReceipts>>();
export function paymentIntents(viewer: Viewer) {
  const scope = viewer.tenantId + '.' + viewer.memberId;
  let result = partitions.get(scope);
  if (!result) {
    result = openReceipts(scope).catch(error => { partitions.delete(scope); throw error; });
    partitions.set(scope, result);
  }
  return result;
}
