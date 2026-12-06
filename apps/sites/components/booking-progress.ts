import type { Address, Answer, Receipt, Slot } from './model';

export interface BookingProgress {
  version: number;
  page: number;
  name: string;
  email: string;
  phone: string;
  summary: string;
  address: Address;
  selected: Record<string, number>;
  answers: Record<string, Answer>;
  day: string;
  slot: Slot | null;
  attempt: { fingerprint: string; key: string };
  photoPages: string[];
  photoKey?: string;
  receipt: Receipt | null;
  booked: boolean;
  timezone: string;
}

const lifetime = 24 * 60 * 60 * 1000;
export function loadProgress(key: string): BookingProgress | null {
  try {
    const item = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (item?.until > Date.now() && item.data?.address && Array.isArray(item.data.photoPages)) return item.data;
    sessionStorage.removeItem(key);
  } catch { /* Storage may be disabled for an embedded form. */ }
  return null;
}
export function saveProgress(key: string, data: BookingProgress) {
  try {
    sessionStorage.setItem(key, JSON.stringify({ until: Date.now() + lifetime, data }));
  } catch { /* Booking remains available without storage. */ }
}

type Photos = Record<string, File[]>;
async function photoStore<T>(access: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('fieldwork-booking-photos', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('uploads').createIndex('expires', 'until');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise<T>((resolve,reject) => {
      const tx = db.transaction('uploads', access), store = tx.objectStore('uploads');
      if (access === 'readwrite') {
        const expired = store.index('expires').openCursor(IDBKeyRange.upperBound(Date.now()));
        expired.onsuccess = () => { const row = expired.result; if (row) { row.delete(); row.continue(); } };
      }
      const req = operation(store);
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}
export const restorePhotos = async (key: string): Promise<Photos> => {
  const entry = await photoStore('readwrite', store => store.get(key));
  return entry?.until > Date.now() ? entry.files : {};
};
export const storePhotos = (key: string, files: Photos) => photoStore('readwrite', store => store.add({ files, until: Date.now()+lifetime }, key));
