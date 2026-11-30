import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { inspectQuoteUpload, MediaError, quoteMediaLimits } from '../src/quote-media.ts';

test('quote uploads check raw byte limits, decode the declared image format, and preserve orientation in safe previews', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quote-inspection-'));
  try {
    const path = join(dir, 'garden.jpg');
    const source = await readFile(
      new URL('../../../tests/runtime/fixtures/inspection-flower.jpg', import.meta.url)
    );
    await writeFile(
      path,
      await sharp(source).rotate().resize(60, 40).withMetadata({ orientation: 6 }).jpeg().toBuffer()
    );
    const image = await inspectQuoteUpload(path, 'image/jpeg', 'line');
    assert.equal(image.size, (await stat(path)).size);
    assert(image.preview);
    const oriented = await sharp(image.preview).metadata();
    assert.equal(oriented.width, 40);
    assert.equal(oriented.height, 60);
    assert.equal(oriented.orientation, undefined);
    const status = (n: number) => (err: unknown) => err instanceof MediaError && err.status === n;
    await assert.rejects(inspectQuoteUpload(path, 'image/png', 'gallery'), status(422));
    await writeFile(path, '%PDF-1.7\nno trailer');
    await assert.rejects(inspectQuoteUpload(path, 'application/pdf', 'attachment'), status(422));
    for (const [kind, limit] of Object.entries(quoteMediaLimits)) {
      await truncate(path, limit + 1);
      await assert.rejects(
        inspectQuoteUpload(path, 'image/jpeg', kind as keyof typeof quoteMediaLimits),
        status(413)
      );
    }
    await truncate(path, 0);
    await assert.rejects(inspectQuoteUpload(path, 'image/jpeg', 'line'), status(413));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
