import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

export interface PhotoStage {
  open(): Promise<{write(bytes: Uint8Array): Promise<void>; close(): Promise<void> | void}>;
  publish(): Promise<void> | void;
  discard(): Promise<void> | void;
}

/** Publish a complete, verified ciphertext file before SQLite can retain its reference. */
export async function writeEncryptedPhoto(
  expectedHash: string, read: (consume: (part: Uint8Array) => Promise<void>) => Promise<void>,
  encrypt: (part: Uint8Array) => Promise<Uint8Array>, stage: PhotoStage,
) {
  try {
    const writer = await stage.open();
    const hash = sha256.create();
    try {
      await read(async part => {
        hash.update(part);
        const bytes = await encrypt(part);
        const header = new Uint8Array(4);
        new DataView(header.buffer).setUint32(0,bytes.length);
        await writer.write(header);
        await writer.write(bytes);
      });
      if (bytesToHex(hash.digest()) !== expectedHash) throw new Error('Photo source changed during capture.');
    } finally { await writer.close(); }
    await stage.publish();
  } catch (error) {
    // A terminated process may leave this stage behind. FieldDayStore.open also
    // removes unreferenced spool files on the next successful start.
    await stage.discard();
    throw error;
  }
}
