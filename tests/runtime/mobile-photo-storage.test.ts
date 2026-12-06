import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { fixture, photo, sample } from './fixtures/interrupted-spool.ts';

test('incomplete encrypted photo never replaces the last saved draft or posts a phantom attachment', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'field-photo-write-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const visit = randomUUID(),
    device = randomUUID();
  let phone = await fixture(dir, 'disk-full');
  try {
    await phone.store.saveSnapshot({
      tenantId: randomUUID(),
      memberId: randomUUID(),
      deviceId: device,
      localDay: '2024-01-06',
      timezone: 'UTC',
      asOf: '2024-01-06T12:00:00Z',
      visits: [
        {
          id: visit,
          jobId: randomUUID(),
          title: 'Inspection',
          instructions: '',
          clientName: 'Client',
          address: '',
          version: 1,
          startsAt: null,
          endsAt: null,
          localDay: '2024-01-06',
          timezone: 'UTC',
          routePosition: null,
          completed: false,
          allowNotes: true,
          allowTimer: true,
          activeTimerId: null,
          allowComplete: true,
          checklists: [],
        },
      ],
    });
    await phone.store.saveDraft(visit, 'Saved before photo');
    await assert.rejects(phone.store.saveDraft(visit, 'Unsaved change', photo), /storage is full/);
    assert.deepEqual(await phone.store.draft(visit), { body: 'Saved before photo', files: [] });
    assert.deepEqual(await phone.spool.keys(), []);
    assert.equal(await phone.store.cacheUsage(), 0);
    assert.deepEqual(await phone.store.queue(), []);
  } finally {
    phone.db.close();
  }
  const child = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./fixtures/interrupted-spool.ts', import.meta.url)), dir, visit],
    { encoding: 'utf8', timeout: 12000 },
  );
  assert.equal(child.status, 77, child.stderr);
  assert.deepEqual(await phone.spool.keys(), [photo.hash + '.partial']);
  phone = await fixture(dir);
  try {
    assert.deepEqual(await phone.spool.keys(), []);
    assert.equal(await phone.store.cacheUsage(), 0);
    assert.deepEqual(await phone.store.draft(visit), { body: 'Saved before photo', files: [] });
    await phone.store.saveDraft(visit, 'Saved with photo', photo);
    assert.equal(await phone.store.cacheUsage(), sample.length);
    assert.deepEqual(await phone.original(photo.hash), sample);
    await phone.store.enqueue(visit, { kind: 'add_note', body: 'Saved with photo', assetIds: [] }, [photo]);
    const asset = randomUUID();
    let uploads = 0,
      sends = 0;
    const remote = {
      upload: async () => {
        uploads++;
        assert.deepEqual(await phone.original(photo.hash), sample);
        return asset;
      },
      send: async (c: import('../../packages/contracts/src/field-offline.ts').FieldCommand) => {
        sends++;
        assert.deepEqual(c.body, { kind: 'add_note', body: 'Saved with photo', assetIds: [asset] });
        return {
          operationId: c.operationId,
          kind: c.body.kind,
          resourceId: randomUUID(),
          revision: 1,
          appliedAt: '2024-01-06T12:10:00Z',
        };
      },
    };
    await phone.store.sync(remote, () => true);
    await phone.store.sync(remote, () => true);
    assert.equal(uploads, 1);
    assert.equal(sends, 1);
    assert.equal(await phone.store.cacheUsage(), 0);
    assert.deepEqual(await phone.spool.keys(), []);
  } finally {
    phone.db.close();
  }
});
