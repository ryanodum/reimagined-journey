import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { readFile, stat } from 'node:fs/promises';
import sharp from 'sharp';
type Frame = {
  width: number;
  height: number;
  decode(): Promise<{ width: number; height: number; data: Uint8Array }>;
};
type Frames = Frame[] & { dispose(): void };
if (!isMainThread && workerData?.kind === 'field-heif-preview') {
  try {
    const size = (await stat(workerData.path as string)).size;
    if (size > 50000000) throw new Error('HEIF rendering limit');
    const decode = createRequire(import.meta.url)('heic-decode') as {
      all(opts: { buffer: Buffer }): Promise<Frames>;
    };
    const frames = await decode.all({ buffer: await readFile(workerData.path as string) });
    try {
      const frame = frames[0],
        pixels = frames.reduce((n, f) => n + f.width * f.height, 0);
      if (!frame || frames.length > 32 || !Number.isSafeInteger(pixels) || pixels < 1 || pixels > 64000000)
        throw new Error('Invalid image dimensions');
      const pic = await frame.decode();
      const preview = await sharp(pic.data, { raw: { width: pic.width, height: pic.height, channels: 4 } })
        .resize({ width: 3072, height: 3072, fit: 'inside', withoutEnlargement: true })
        .png()
        .toBuffer();
      parentPort!.postMessage(preview);
    } finally {
      frames.dispose();
    }
  } catch {
    parentPort!.postMessage(null);
  }
}
export async function renderHeif(path: string) {
  const worker = new Worker(new URL('./field-records-heif.ts', import.meta.url), {
    workerData: { kind: 'field-heif-preview', path },
    resourceLimits: { maxOldGenerationSizeMb: 256 }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Image preview timed out')), 18000);
      worker.once('message', (v) =>
        v instanceof Uint8Array ? resolve(Buffer.from(v)) : reject(new Error('Cannot render HEIF image'))
      );
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('Image worker stopped')));
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}
