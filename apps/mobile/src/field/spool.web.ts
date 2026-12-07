import {t} from '../locale';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { DeviceSpool, PhotoSource } from './spool.types';
import type { StoredPhoto } from '../../../../packages/domains/src/field-sync-store';
function call<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
export async function openSpool(scope: string): Promise<DeviceSpool> {
  const request = indexedDB.open('fieldwork-photos-' + scope, 1);
  request.onupgradeneeded = () => request.result.createObjectStore('photos');
  const db = await call(request);
  const pending = new Map<string, Blob>();
  async function mutate(work: (s: IDBObjectStore) => IDBRequest) {
    const tx = db.transaction('photos', 'readwrite');
    const completed = new Promise<void>((done, fail) => {
      tx.oncomplete = () => done();
      tx.onerror = () => fail(tx.error);
      tx.onabort = () => fail(tx.error);
    });
    await call(work(tx.objectStore('photos')));
    await completed;
  }
  return {
    close() {
      pending.clear();
      db.close();
    },
    release(hash) {
      pending.delete(hash);
    },
    async prepare(source: PhotoSource) {
      const blob = source.file ?? (await (await fetch(source.uri)).blob());
      if (blob.size > 500000000 || !blob.size)
        throw new Error(t("Choose a photo between 1 byte and 500 MB."));
      const hash = sha256.create();
      const reader = blob.stream().getReader();
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          hash.update(part.value);
        }
      } finally {
        reader.releaseLock();
      }
      const id = bytesToHex(hash.digest());
      pending.set(id, blob);
      return { hash: id, size: blob.size, name: source.name, mimeType: source.mimeType };
    },
    async store(p: StoredPhoto) {
      const src = pending.get(p.hash);
      if (!src) throw new Error(t("Photo source unavailable."));
      await mutate((s) => s.put(src, p.hash));
    },
    async remove(hash) {
      await mutate((s) => s.delete(hash));
    },
    async keys() {
      return (await call(db.transaction('photos').objectStore('photos').getAllKeys())).map(String);
    },
    async upload(url, headers, hash) {
      const blob = await call<Blob>(db.transaction('photos').objectStore('photos').get(hash));
      if (!blob) throw new Error(t("The saved photo is missing."));
      return fetch(url, { method: 'POST', headers, body: blob, credentials: 'same-origin' });
    },
  };
}
export async function dbCipher(_scope: string) {
  return null;
}
