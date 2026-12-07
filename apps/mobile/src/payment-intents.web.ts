import * as Crypto from 'expo-crypto';
import { receiptStore, type Change } from './receipt-store';
import type { StorageOwner } from './transport';

let opened: Promise<IDBDatabase> | undefined;
function database() {
  if (!opened) {
    opened = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('fieldwork-received-payments', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('receipts');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); opened = undefined; };
        resolve(db);
      };
    }).catch(error => { opened = undefined; throw error; });
  }
  return opened;
}
// IndexedDB serializes these transactions across tabs. A command is sendable only
// after the transaction completes, never merely after the put request succeeds.
function withReceipt<T>(
  db: IDBDatabase, key: string[], mode: IDBTransactionMode,
  change: Change<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('receipts', mode, {durability: 'strict'});
    const store = tx.objectStore('receipts');
    const read = store.get(key);
    let result: T;
    tx.onabort = () => reject(tx.error ?? new Error('Receipt storage unavailable.'));
    tx.oncomplete = () => resolve(result);
    read.onsuccess = () => {
      try {
        const next = change(read.result ?? null);
        if (next.save) store.put(next.save, key);
        result = next.result;
      }
      catch (error) { tx.abort(); reject(error); }
    };
  });
}
export async function paymentIntents(viewer: StorageOwner) {
  const db = await database();
  return receiptStore((invoiceId, write, change) =>
    withReceipt(db, [viewer.tenantId, viewer.memberId, invoiceId], write ? 'readwrite' : 'readonly', change),
    Crypto.randomUUID);
}

export async function pendingPaymentCount(viewer: StorageOwner) {
  const db = await database();
  const prefix = [viewer.tenantId, viewer.memberId];
  return new Promise<number>((resolve, reject) => {
    const tx = db.transaction('receipts', 'readonly');
    const rows = tx.objectStore('receipts').openCursor(IDBKeyRange.bound(prefix, [...prefix, []]));
    let count = 0;
    rows.onsuccess = () => {
      const cursor = rows.result;
      if (cursor) {
        if (cursor.value.input) count++;
        cursor.continue();
      }
    };
    tx.oncomplete = () => resolve(count);
    tx.onabort = () => reject(tx.error);
  });
}

export async function erasePaymentIntents(viewer?: StorageOwner) {
  if (!viewer) return;
  const db=await database();
  await new Promise<void>((resolve,reject)=>{
    const tx=db.transaction('receipts','readwrite');
    tx.oncomplete=()=>resolve();
    tx.onabort=()=>reject(tx.error);
    const prefix=[viewer.tenantId,viewer.memberId];
    tx.objectStore('receipts').delete(IDBKeyRange.bound(prefix,[...prefix,[]]));
  });
}
