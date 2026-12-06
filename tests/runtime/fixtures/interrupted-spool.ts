/** Exercise the native chunk writer against real files with controlled process death and ENOSPC. */
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { open, mkdir, readdir, rm, rename, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { writeEncryptedPhoto } from '../../../apps/mobile/src/field/encrypted-photo.ts';
import {
  FieldDayStore,
  type LocalSql,
  type PhotoSpool,
} from '../../../packages/domains/src/field-sync-store.ts';

const chunkSize = 256 * 1024;
const key = Buffer.alloc(32, 17);
export const sample = Buffer.alloc(chunkSize + 974, 41);
export const photo = {
  name: 'label.jpg',
  size: sample.length,
  mimeType: 'image/jpeg',
  hash: createHash('sha256').update(sample).digest('hex'),
};
export async function fixture(dir: string, mode: 'ok' | 'disk-full' | 'terminate' = 'ok') {
  const media = join(dir, 'photos');
  await mkdir(media, { recursive: true });
  const db = new DatabaseSync(join(dir, 'data.sqlite'));
  const sql: LocalSql = {
    exec: async (q) => db.exec(q),
    run: async (q, ...args) => {
      db.prepare(q).run(...args);
    },
    all: async <T>(q: string, ...args: (string | number | null)[]) => db.prepare(q).all(...args) as T[],
  };
  const spool: PhotoSpool = {
    keys: () => readdir(media),
    remove: (h) => rm(join(media, h), { force: true }),
    store: async (file) => {
      const target = join(media, file.hash),
        partial = target + '.partial';
      let writes = 0;
      await writeEncryptedPhoto(
        file.hash,
        async (consume) => {
          for (let i = 0; i < sample.length; i += chunkSize) await consume(sample.subarray(i, i + chunkSize));
        },
        async (bytes) => {
          const iv = randomBytes(12),
            cipher = createCipheriv('aes-256-gcm', key, iv);
          return Buffer.concat([iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
        },
        {
          open: async () => {
            const out = await open(partial, 'w');
            return {
              write: async (bytes) => {
                if (++writes === 3) {
                  if (mode === 'terminate') process.exit(77);
                  if (mode === 'disk-full')
                    throw Object.assign(Error('Device storage is full.'), { code: 'ENOSPC' });
                }
                await out.writeFile(bytes);
              },
              close: () => out.close(),
            };
          },
          publish: () => rename(partial, target),
          discard: () => rm(partial, { force: true }),
        },
      );
    },
  };
  const store = new FieldDayStore(sql, spool, randomUUID, () => new Date('2024-01-06T12:00:00Z'));
  await store.open();
  async function original(hash: string) {
    const disk = await readFile(join(media, hash)),
      parts: Buffer[] = [];
    for (let at = 0; at < disk.length;) {
      const length = disk.readUInt32BE(at),
        block = disk.subarray(at + 4, at + 4 + length);
      const cipher = createDecipheriv('aes-256-gcm', key, block.subarray(0, 12));
      cipher.setAuthTag(block.subarray(-16));
      parts.push(cipher.update(block.subarray(12, -16)), cipher.final());
      at += 4 + length;
    }
    return Buffer.concat(parts);
  }
  return { db, store, spool, original };
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , dir, visit] = process.argv;
  const { store } = await fixture(dir, 'terminate');
  await store.saveDraft(visit, 'Unconfirmed edit', photo);
  throw Error('Interrupted capture unexpectedly completed');
}
