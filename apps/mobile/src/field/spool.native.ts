import {t} from '../locale';
import * as SecureStore from 'expo-secure-store';
import {
  AESEncryptionKey,
  AESSealedData,
  aesEncryptAsync,
  aesDecryptAsync,
  getRandomBytesAsync,
  randomUUID,
} from 'expo-crypto';
import { File, Directory, Paths, FileMode } from 'expo-file-system';
import { fetch as nativeFetch } from 'expo/fetch';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { DeviceSpool, PhotoSource } from './spool.types';
const chunk = 256 * 1024;
async function vault(id: string) {
  const name = 'fieldwork.offline.' + id;
  let hex = await SecureStore.getItemAsync(name);
  if (!hex) {
    hex = bytesToHex(await getRandomBytesAsync(32));
    await SecureStore.setItemAsync(name, hex, {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
  }
  return hex;
}
export function dbCipher(scope: string) {
  return vault('db.' + scope);
}
export async function openSpool(scope: string): Promise<DeviceSpool> {
  const key = await AESEncryptionKey.import(await vault('media.' + scope), 'hex');
  const dir = new Directory(Paths.document, 'field-media-' + scope);
  dir.create({ idempotent: true, intermediates: true });
  const staging = new Directory(Paths.cache, 'field-upload-' + scope);
  staging.create({ idempotent: true, intermediates: true });
  for (const old of staging.list()) if (old instanceof File) old.delete();
  const pending = new Map<string, File>();
  async function walk(file: File, cb: (bytes: Uint8Array) => Promise<void>) {
    const h = file.open(FileMode.ReadOnly);
    try {
      while (true) {
        const part = await h.readBytes(chunk);
        if (!part.length) break;
        await cb(part);
      }
    } finally {
      h.close();
    }
  }
  return {
    release(hash) {
      pending.delete(hash);
    },
    async prepare(source: PhotoSource) {
      const f = new File(source.uri);
      if (!f.exists || !f.size || f.size > 500000000)
        throw new Error(t("Choose a photo between 1 byte and 500 MB."));
      const hash = sha256.create();
      await walk(f, async (part) => {
        hash.update(part);
      });
      const id = bytesToHex(hash.digest());
      pending.set(id, f);
      return { hash: id, size: f.size, mimeType: source.mimeType, name: source.name };
    },
    async store(photo) {
      const src = pending.get(photo.hash);
      if (!src) throw new Error(t("Photo source unavailable."));
      const out = new File(dir, photo.hash + '.partial');
      out.create({ overwrite: true });
      const writer = out.open(FileMode.WriteOnly);
      const hash = sha256.create();
      try {
        await walk(src, async (part) => {
          hash.update(part);
          const encrypted = await aesEncryptAsync(part, key);
          const bytes = await encrypted.combined();
          const header = new Uint8Array(4);
          new DataView(header.buffer).setUint32(0, bytes.length);
          await writer.writeBytes(header);
          await writer.writeBytes(bytes);
        });
        if (bytesToHex(hash.digest()) !== photo.hash)
          throw new Error(t("Photo source changed during capture."));
      } finally {
        writer.close();
      }
      out.move(new File(dir, photo.hash));
    },
    async keys() {
      return dir
        .list()
        .filter((x) => x instanceof File)
        .map((f) => f.name);
    },
    async remove(hash) {
      const f = new File(dir, hash);
      if (f.exists) f.delete();
    },
    async upload(url, headers, hash) {
      const enc = new File(dir, hash),
        plain = new File(staging, randomUUID());
      plain.create();
      const source = enc.open(FileMode.ReadOnly),
        dest = plain.open(FileMode.WriteOnly);
      const verify = sha256.create();
      try {
        try {
          while (true) {
            const head = await source.readBytes(4);
            if (!head.length) break;
            if (head.length !== 4) throw new Error(t("Corrupted local photo."));
            const n = new DataView(head.buffer, head.byteOffset, 4).getUint32(0);
            if (n > chunk + 64 || n < 29) throw new Error(t("Invalid local photo block."));
            const data = await source.readBytes(n);
            if (data.length !== n) throw new Error(t("Truncated local photo."));
            const decrypted = await aesDecryptAsync(AESSealedData.fromCombined(data), key, {
              output: 'bytes',
            });
            verify.update(decrypted);
            await dest.writeBytes(decrypted);
          }
        } finally {
          source.close();
          dest.close();
        }
        if (bytesToHex(verify.digest()) !== hash) throw new Error(t("Photo integrity check failed."));
        return (await nativeFetch(url, { method: 'POST', headers, body: plain })) as Response;
      } finally {
        if (plain.exists) plain.delete();
      }
    },
  };
}
