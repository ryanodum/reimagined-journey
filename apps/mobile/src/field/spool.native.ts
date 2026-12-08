import {t} from '../locale';
import { writeEncryptedPhoto } from './encrypted-photo';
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
import { createUploadTask, FileSystemUploadType, FileSystemSessionType } from 'expo-file-system/legacy';
import { excludeFromBackup } from './partition';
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
  await excludeFromBackup(dir.uri);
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
  async function openPreview(hash:string, signal?:AbortSignal) {
      const enc = new File(dir, hash),
        plain = new File(staging, randomUUID());
      plain.create();
      const source = enc.open(FileMode.ReadOnly),
        dest = plain.open(FileMode.WriteOnly);
      const verify = sha256.create();
      try {
        try {
          while (true) {
            if (signal?.aborted) throw new Error(t('Connection interrupted.'));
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
        return plain;
      } catch (error) {
        if (plain.exists) plain.delete();
        throw error;
      }
  }
  return {
    close() {
      pending.clear();
      for (const file of staging.list()) if (file instanceof File) file.delete();
    },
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
      await writeEncryptedPhoto(photo.hash, consume => walk(src,consume),
        async part => (await aesEncryptAsync(part,key)).combined(), {
          open: async () => {
            out.create({overwrite:true});
            const writer = out.open(FileMode.WriteOnly);
            return {write: bytes => writer.writeBytes(bytes),close: () => writer.close()};
          },
          publish: () => out.move(new File(dir,photo.hash)),
          discard: () => {if (out.exists) out.delete();},
        });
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
    async preview(hash) {
      const file=await openPreview(hash);
      return {uri:file.uri,release:()=>{if(file.exists) file.delete();}};
    },
    async upload(url, headers, hash, signal) {
      const plain=await openPreview(hash,signal);
      try {
        let idle: ReturnType<typeof setTimeout>;
        let settled = false;
        let interrupted!: () => void;
        const cancelled = new Promise<never>((_, reject) => {
          interrupted = () => reject(new Error(t('Connection interrupted.')));
        });
        const abort = () => {
          if (settled) return;
          interrupted();
          void task.cancelAsync().catch(() => {});
        };
        const progress = () => {
          if (settled) return;
          clearTimeout(idle);
          idle = setTimeout(abort, 25000);
        };
        const task = createUploadTask(
          url,
          plain.uri,
          {
            httpMethod: 'POST',
            headers,
            uploadType: FileSystemUploadType.BINARY_CONTENT,
            sessionType: FileSystemSessionType.FOREGROUND,
          },
          progress,
        );
        if (signal?.aborted) throw new Error(t('Connection interrupted.'));
        signal?.addEventListener('abort', abort);
        progress();
        try {
          const result = await Promise.race([task.uploadAsync(), cancelled]);
          if (!result) throw new Error(t('Connection interrupted.'));
          return new Response(result.body, { status: result.status, headers: result.headers });
        } finally {
          settled = true;
          clearTimeout(idle!);
          signal?.removeEventListener('abort', abort);
        }
      } finally {
        if (plain.exists) plain.delete();
      }
    },
  };
}
