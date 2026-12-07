import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import type { DayVisit, FieldSnapshot } from '../../packages/contracts/src/field-offline.ts';
import {
  currentVisitTimer,
  FieldDayStore,
  SyncIssue,
  type LocalSql,
  type OfflineTransport,
} from '../../packages/domains/src/field-sync-store.ts';

async function device(t: TestContext, beforeRemove?: () => void) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const sql: LocalSql = {
    async exec(sql) {
      db.exec(sql);
    },
    async run(sql, ...args) {
      db.prepare(sql).run(...args);
    },
    async all<T>(sql: string, ...args: (string | number | null)[]) {
      return db.prepare(sql).all(...args) as T[];
    },
  };
  const files = new Set<string>();
  const instant = new Date('2026-06-15T10:00:00Z');
  const store = new FieldDayStore(
    sql,
    {
      async store(p) {
        files.add(p.hash);
      },
      async remove(hash) {
        beforeRemove?.();
        files.delete(hash);
      },
      async keys() {
        return [...files];
      },
    },
    randomUUID,
    () => instant,
  );
  await store.open();
  const visit: DayVisit = {
    id: randomUUID(),
    jobId: randomUUID(),
    title: 'Inspection',
    clientName: 'Client',
    address: 'Test road',
    instructions: '',
    version: 1,
    startsAt: null,
    endsAt: null,
    localDay: '2026-06-15',
    timezone: 'UTC',
    routePosition: null,
    completed: false,
    allowNotes: true,
    allowTimer: true,
    activeTimerId: null,
    allowComplete: true,
    checklists: [],
  };
  const snapshot: FieldSnapshot = {
    tenantId: randomUUID(),
    memberId: randomUUID(),
    deviceId: randomUUID(),
    localDay: visit.localDay,
    timezone: 'UTC',
    asOf: instant.toISOString(),
    visits: [visit],
  };
  await store.saveSnapshot(snapshot);
  const transport: OfflineTransport = {
    async upload() {
      return randomUUID();
    },
    async send(command) {
      return {
        operationId: command.operationId,
        kind: command.body.kind,
        revision: 1,
        appliedAt: '2026-06-15T10:05:00.123456Z',
        resourceId: command.body.kind === 'timer_event' ? command.body.timerId : command.visitId,
      };
    },
  };
  return { db, store, visit, snapshot, files, transport };
}

test('an acknowledged field timer survives loss of the snapshot refresh and can stop offline', async (t) => {
  const { store, visit, transport } = await device(t);
  const timerId = randomUUID();
  const start = {
    kind: 'timer_event',
    action: 'start',
    timerId,
    instant: '2026-06-15T10:00:00Z',
  } as const;
  await store.enqueue(visit.id, start);
  await store.sync(transport, () => true);
  await store.open();
  assert.equal(currentVisitTimer((await store.snapshot())!.visits[0], await store.queue()), timerId);
  await store.enqueue(visit.id, { ...start, action: 'stop', instant: '2026-06-15T10:05:00Z' });
  await store.sync(transport, () => true);
  assert.equal(currentVisitTimer((await store.snapshot())!.visits[0], await store.queue()), null);
});

test('SQLite refuses completion with an open local visit timer', async (t) => {
  const { store, visit } = await device(t);
  await store.enqueue(visit.id, {
    kind: 'timer_event',
    action: 'start',
    timerId: randomUUID(),
    instant: '2026-06-15T10:00:00Z',
  });
  await assert.rejects(
    store.enqueue(visit.id, { kind: 'complete_visit', acceptWarnings: false }),
    /timer/i,
  );
  assert.deepEqual(
    (await store.queue()).map((x) => x.kind),
    ['timer_event'],
  );
});

test('a crew member can withdraw a rejected completion and correct their checklist without losing other work', async (t) => {
  const { store, visit, snapshot, transport } = await device(t);
  const instanceId = randomUUID(),
    questionId = randomUUID();
  visit.checklists.push({
    id: instanceId,
    name: 'Valve inspection',
    revision: 1,
    savedAt: null,
    missing: ['Condition'],
    questions: [
      {
        id: questionId,
        section: '',
        prompt: 'Condition',
        kind: 'text',
        required: true,
        options: [],
        value: null,
        assets: [],
      },
    ],
  });
  await store.saveSnapshot(snapshot);
  const op = await store.enqueue(visit.id, { kind: 'complete_visit', acceptWarnings: false });
  await store.sync(
    {
      ...transport,
      async send() {
        throw new SyncIssue('CONFLICT', 'Required checklist answers are missing.');
      },
    },
    () => true,
  );
  assert.equal((await store.queue())[0].status, 'conflict');
  await store.discardConflict(op);
  assert.equal((await store.queue())[0].status, 'superseded');
  await store.enqueue(visit.id, {
    kind: 'save_checklist',
    instanceId,
    expectedRevision: 1,
    answers: [{ questionId, value: 'Clean' }],
  });
  await store.enqueue(visit.id, { kind: 'complete_visit', acceptWarnings: false });
  await store.sync(transport, () => true);
  assert.deepEqual(
    (await store.queue()).map((x) => x.status),
    ['superseded', 'done', 'done'],
  );
  await assert.rejects(store.discardConflict((await store.queue())[1].id), /awaiting review/i);
});

test('two queued annotations on the same photo keep separate originals and captions', async (t) => {
  const { store, visit, transport } = await device(t);
  const photo = { hash: 'a'.repeat(64), size: 256, mimeType: 'image/jpeg', name: 'Valve.jpg' };
  for (const text of ['Leak before repair', 'Seal location']) {
    await store.enqueue(visit.id, {
      kind: 'add_note', body: text, assetIds: [], captions: [{ assetId: 'local:' + photo.hash, text }],
    }, [photo]);
  }
  const attached = new Map<string, string>();
  await store.sync({
    ...transport,
    async send(command) {
      assert.ok(command.body.kind === 'add_note');
      const [caption] = command.body.captions!;
      assert.deepEqual(command.body.assetIds, [caption.assetId]);
      attached.set(caption.assetId, caption.text);
      return transport.send(command);
    },
  }, () => true);
  assert.deepEqual([...attached.values()], ['Leak before repair', 'Seal location']);
  assert.ok((await store.queue()).every(operation => operation.status === 'done'));
});

test('discarding a rejected photo preserves any other queued reference to the same bytes', async (t) => {
  const { store, visit, files, transport } = await device(t);
  const pic = { hash: 'a'.repeat(64), size: 200, name: 'visit.jpg', mimeType: 'image/jpeg' };
  const n = { kind: 'add_note', body: 'Photo taken', assetIds: [] } as const;
  const a = await store.enqueue(visit.id, { ...n, assetIds: [] }, [pic]);
  await store.enqueue(visit.id, { ...n, assetIds: [] }, [pic]);
  await store.sync(
    {
      ...transport,
      async send() {
        throw new SyncIssue('CONFLICT', 'Assignment changed.');
      },
    },
    () => true,
  );
  await store.discardConflict(a);
  assert.equal(await store.cacheUsage(), 200);
  assert.ok(files.has(pic.hash));
  await store.sync(transport, () => true);
  assert.equal(await store.cacheUsage(), 0);
  assert.equal(files.size, 0);
});

test('a rejected clock-in does not render a running visit timer', async (t) => {
  const { store, visit, transport } = await device(t);
  const timerId = randomUUID();
  await store.enqueue(visit.id, {
    kind: 'timer_event',
    action: 'start',
    timerId,
    instant: '2026-06-15T10:00:00Z',
  });
  await store.sync(
    {
      ...transport,
      async send() {
        throw new SyncIssue('CONFLICT', 'Assignment changed.');
      },
    },
    () => true,
  );
  assert.equal((await store.queue())[0].status, 'conflict');
  assert.equal(currentVisitTimer(visit, await store.queue()), null);
});

test('a later snapshot from another device wins, and an older response cannot restore the stopped timer', async (t) => {
  const { store, visit, snapshot, transport } = await device(t);
  await store.enqueue(visit.id, {
    kind: 'timer_event',
    action: 'start',
    timerId: randomUUID(),
    instant: '2026-06-15T10:00:00Z',
  });
  await store.sync(transport, () => true);
  assert.ok((await store.snapshot())?.visits[0].activeTimerId);
  const newest = { ...snapshot, asOf: '2026-06-15T10:05:01.000001Z' };
  await store.saveSnapshot(newest);
  await store.saveSnapshot(snapshot);
  assert.equal((await store.snapshot())?.asOf, newest.asOf);
  assert.equal(currentVisitTimer((await store.snapshot())!.visits[0], await store.queue()), null);
});

test('cleanup retries a filesystem failure without replaying an acknowledged photo note', async (t) => {
  let failCleanup = true;
  const { store, visit, files, transport } = await device(t, () => {
    if (failCleanup) throw new Error('Storage is busy.');
  });
  const pic = { hash: 'a'.repeat(64), size: 200, name: 'visit.jpg', mimeType: 'image/jpeg' };
  await store.enqueue(visit.id, { kind: 'add_note', body: 'Cleaned system', assetIds: [] }, [pic]);
  let sends = 0;
  const remote = {
    ...transport,
    async send(...args: Parameters<OfflineTransport['send']>) {
      sends++;
      return transport.send(...args);
    },
  };
  await assert.rejects(
    store.sync(remote, () => true),
    /storage is busy/i,
  );
  assert.equal((await store.queue())[0].status, 'done');
  failCleanup = false;
  await store.open();
  await store.sync(remote, () => true);
  assert.equal(files.size, 0);
  assert.equal(sends, 1);
});

test('opening an upgraded SQLite store heals legacy retries with an existing matching receipt', async (t) => {
  const { db, store, visit, transport } = await device(t);
  const op = await store.enqueue(visit.id, {
    kind: 'add_note',
    body: 'Previously synchronized',
    assetIds: [],
  });
  await store.sync(transport, () => true);
  db.prepare("UPDATE field_ops SET status='retry',error='Storage was busy' WHERE id=?").run(op);
  const retry = await store.enqueue(visit.id, {
    kind: 'add_note',
    body: 'Never acknowledged',
    assetIds: [],
  });
  db.prepare("UPDATE field_ops SET status='sending' WHERE id=?").run(retry);
  await store.open();
  assert.deepEqual(
    (await store.queue()).map((x) => [x.id, x.status]),
    [
      [op, 'done'],
      [retry, 'retry'],
    ],
  );
});

test('a completed cached visit can stop only the existing personal clock while offline', async (t) => {
  const { store, snapshot, visit, transport } = await device(t);
  const timerId = randomUUID();
  await store.saveSnapshot({
    ...snapshot,
    visits: [{ ...visit, completed: true, allowComplete: false, activeTimerId: timerId }],
  });
  const stop = {
    kind: 'timer_event',
    action: 'stop',
    timerId,
    instant: '2026-06-15T10:05:00.000Z',
  } as const;
  await assert.rejects(store.enqueue(visit.id, { ...stop, action: 'start' }));
  await assert.rejects(store.enqueue(visit.id, { ...stop, timerId: randomUUID() }));
  await assert.rejects(store.enqueue(visit.id, { kind: 'add_note', body: 'New work', assetIds: [] }));
  await store.enqueue(visit.id, stop);
  await assert.rejects(store.enqueue(visit.id, stop));
  await store.sync(transport, () => true);
  assert.deepEqual(
    (await store.queue()).map((op) => op.status),
    ['done'],
  );
  assert.equal(currentVisitTimer((await store.snapshot())!.visits[0], await store.queue()), null);
});

test('a stale offline clock-out can rebase only to a completed visit carrying that same clock', async (t) => {
  const { store, snapshot, visit, transport } = await device(t);
  const timerId = randomUUID();
  await store.saveSnapshot({ ...snapshot, visits: [{ ...visit, activeTimerId: timerId }] });
  const op = await store.enqueue(visit.id, {
    kind: 'timer_event',
    action: 'stop',
    timerId,
    instant: '2026-06-15T10:05:00.000Z',
  });
  await store.sync(
    {
      ...transport,
      async send() {
        throw new SyncIssue('CONFLICT', 'Visit changed.');
      },
    },
    () => true,
  );
  const completed = { ...visit, completed: true, allowComplete: false, version: 2 };
  await store.saveSnapshot({ ...snapshot, visits: [{ ...completed, activeTimerId: randomUUID() }] });
  await assert.rejects(store.rebase(op));
  await store.saveSnapshot({ ...snapshot, visits: [{ ...completed, activeTimerId: timerId }] });
  await store.rebase(op);
  await store.sync(transport, () => true);
  const entries = await store.queue();
  assert.equal(entries[0].status, 'done');
  assert.notEqual(entries[0].id, op);
  assert.equal(entries[0].version, 2);
});

test('visit drafts survive reopening and transfer their original files exactly once into the outbox', async (t) => {
  const { store, visit, snapshot, files, transport } = await device(t);
  const photo = { name: 'valve.jpg', mimeType: 'image/jpeg', size: 14, hash: 'c'.repeat(64) };
  await store.saveDraft(visit.id, 'Turn off the valve', photo);
  await store.setPreference('tab', 'Timesheet');
  await store.setPreference('search', 'north');
  await store.open();
  assert.deepEqual(await store.draft(visit.id), { body: 'Turn off the valve', files: [photo] });
  assert.equal(await store.preference('tab'), 'Timesheet');
  assert.equal(await store.preference('search'), 'north');
  const other = await device(t);
  assert.deepEqual(await other.store.draft(visit.id), { body: '', files: [] });
  await store.enqueue(visit.id, { kind: 'add_note', body: 'Turn off the valve', assetIds: [] }, [photo]);
  assert.deepEqual(await store.draft(visit.id), { body: '', files: [] });
  assert.equal(await store.cacheUsage(), 14);
  await store.sync(transport, () => true);
  assert.equal(files.size, 0);
  await store.saveDraft(visit.id, 'Private draft', photo);
  assert.ok(files.has(photo.hash));
  await store.saveSnapshot({ ...snapshot, visits: [] });
  assert.equal(files.size, 1);
  assert.deepEqual(await store.draft(visit.id), {body:'Private draft',files:[photo]});
});

test('offline previews follow fresh record permission and share the hard device budget with draft originals', async (t) => {
  const { store, visit, snapshot } = await device(t);
  const asset = { id: randomUUID(), name: 'Valve.jpg', mimeType: 'image/jpeg', byteCount: 42 };
  const note = {
    id: randomUUID(),
    body: 'Always enter through the east gate',
    pinned: true,
    revision: 1,
    authorId: snapshot.memberId,
    createdAt: snapshot.asOf,
    assets: [asset],
  };
  await store.saveSnapshot({ ...snapshot, visits: [{ ...visit, notes: [note] }] });
  const uri = 'data:image/jpeg;base64,/9j/2Q==';
  assert.equal(await store.cachePreview(visit.id, asset.id, uri), true);
  assert.equal(await store.cachePreview(visit.id, randomUUID(), uri), false);
  assert.equal(
    await store.cachePreview(visit.id, asset.id, 'data:image/jpeg;base64,' + 'A'.repeat(512 * 1024)),
    false,
  );
  assert.equal((await store.previewUris(visit.id))[asset.id], uri);
  await store.saveSnapshot({ ...snapshot, visits: [{ ...visit, notes: [] }] });
  assert.deepEqual(await store.previewUris(visit.id), {});
  assert.equal(await store.cachePreview(visit.id, asset.id, uri), false);
  await store.saveSnapshot({ ...snapshot, visits: [{ ...visit, notes: [note] }] });
  assert.equal(await store.cachePreview(visit.id, asset.id, uri), true);
  await store.saveDraft(visit.id, 'Oversized original', {
    hash: 'd'.repeat(64),
    name: 'original',
    mimeType: 'image/jpeg',
    size: 500000000,
  });
  assert.equal((await store.previewUris(visit.id))[asset.id], undefined);
  assert.equal(await store.cacheUsage(), 500000000);
  await store.revokeReadCache();
  assert.equal(await store.snapshot(), null);
  assert.deepEqual(await store.previewUris(visit.id), {});
  assert.equal(await store.cacheUsage(), 0);
});

test('opening a device with 10,000 settled records bounds replay and preserves outstanding checklists and photo references', async (t) => {
  const { db, store, visit } = await device(t);
  const id = randomUUID(),
    body = JSON.stringify({ kind: 'add_note', body: 'Settled', assetIds: [] });
  db.prepare(
    `WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<10000)
    INSERT INTO field_ops(id,visit_id,version,body,status) SELECT 'history-'||x,?,1,?,'done' FROM n`,
  ).run(visit.id, body);
  const keep = 'e'.repeat(64),
    remove = 'f'.repeat(64);
  for (const hash of [keep, remove])
    db.prepare('INSERT INTO remote_photos VALUES(?,?,?,?,?)').run(
      visit.id,
      hash,
      'checklist',
      randomUUID(),
      randomUUID(),
    );
  db.prepare('INSERT INTO field_ops(id,visit_id,version,body,status) VALUES(?,?,1,?,?)').run(
    id,
    visit.id,
    JSON.stringify({
      kind: 'save_checklist',
      instanceId: randomUUID(),
      expectedRevision: 1,
      answers: [{ questionId: randomUUID(), value: ['local:' + keep] }],
    }),
    'conflict',
  );
  await store.open();
  assert.equal((await store.queue()).length, 129);
  assert.deepEqual(
    (await store.queue(true)).map((e) => e.id),
    [id],
  );
  assert.deepEqual(
    db
      .prepare('SELECT hash FROM remote_photos')
      .all()
      .map((p) => p.hash),
    [keep],
  );
  await store.discardConflict(id);
  await store.open();
  assert.equal((await store.queue()).length, 128);
  assert.deepEqual(db.prepare('SELECT hash FROM remote_photos').all(), []);
});

test('history pruning preserves an unsnapshotted completion and microsecond timer stop until the authoritative refresh', async (t) => {
  const { db, store, visit, snapshot } = await device(t);
  const timer = randomUUID();
  await store.saveSnapshot({
    ...snapshot,
    asOf: '2026-06-15T11:00:00.123Z',
    visits: [{ ...visit, activeTimerId: timer }],
  });
  for (const body of [
    { kind: 'timer_event', action: 'stop', timerId: timer },
    { kind: 'complete_visit' },
  ]) {
    const id = randomUUID();
    db.prepare(
      "INSERT INTO field_ops(id,visit_id,version,body,status,result) VALUES(?,?,1,?,'done',?)",
    ).run(
      id,
      visit.id,
      JSON.stringify(body),
      JSON.stringify({
        operationId: id,
        kind: body.kind,
        appliedAt: '2026-06-15T11:00:00.123456Z',
        resourceId: visit.id,
      }),
    );
  }
  db.prepare(
    `WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<150)
    INSERT INTO field_ops(id,visit_id,version,body,status) SELECT 'more-'||x,?,1,'{"kind":"add_note"}','done' FROM n`,
  ).run(visit.id);
  await store.open();
  assert.equal((await store.queue()).length, 130);
  const held = (await store.snapshot())!.visits[0];
  assert.equal(held.completed, true);
  assert.equal(held.activeTimerId, null);
  await store.saveSnapshot({
    ...snapshot,
    asOf: '2026-06-15T11:00:00.124Z',
    visits: [{ ...visit, completed: true, activeTimerId: null }],
  });
  assert.equal((await store.queue()).length, 128);
});

test('an upgraded offline store indexes eligible visits and keeps cross-visit clock and revocation boundaries', async (t) => {
  const { db, store, visit, snapshot } = await device(t);
  const timerId = randomUUID();
  const second = { ...visit, id: randomUUID(), activeTimerId: timerId };
  await store.saveSnapshot({ ...snapshot, visits: [visit, second] });
  const projected = db.prepare('SELECT * FROM field_visit_state ORDER BY id').all();
  db.exec('DROP TABLE field_visit_state');
  await store.open();
  assert.deepEqual(db.prepare('SELECT * FROM field_visit_state ORDER BY id').all(), projected,
    'a fresh compact projection and migration from a legacy offline snapshot must agree on every field');
  assert.equal(db.prepare('SELECT count(*) AS n FROM field_visit_state').get()!.n, 2);
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM field_ops WHERE visit_id=?
    AND status!='superseded' AND json_extract(body,'$.kind')='complete_visit' LIMIT 1`).all(visit.id);
  assert.ok(plan.some((r) => String(r.detail).includes('field_completion')));
  for (const [table, index] of [['op_photos', 'field_photo_references'], ['draft_files', 'field_draft_photo_references']]) {
    const photoPlan = db.prepare('EXPLAIN QUERY PLAN SELECT 1 FROM ' + table + ' WHERE hash=?').all('b'.repeat(64));
    assert.ok(photoPlan.some((r) => String(r.detail).includes(index)));
  }
  const start = { kind: 'timer_event', action: 'start', timerId: randomUUID(), instant: snapshot.asOf } as const;
  await assert.rejects(store.enqueue(visit.id, start), /Stop the running timer first/);
  await store.enqueue(second.id, { ...start, action: 'stop', timerId });
  await store.enqueue(visit.id, start);
  await store.revokeReadCache();
  assert.equal(db.prepare('SELECT count(*) AS n FROM field_visit_state').get()!.n, 0);
  await assert.rejects(store.enqueue(visit.id, { kind: 'add_note', body: 'Old visit', assetIds: [] }), /assigned visit/);
  assert.equal((await store.queue(true)).length, 2, 'revoking the read cache leaves unsent work intact');
});

test('grouped review binds the current visit and exact unsent append-only notes while preserving attachments, order and command IDs', async (t) => {
  const { db, store, visit, snapshot, transport } = await device(t);
  const note = (body: string) => ({ kind: 'add_note' as const, body, assetIds: [] });
  const photo = { hash: 'a'.repeat(64), size: 340, name: 'Valve.jpg', mimeType: 'image/jpeg' };
  const first = await store.enqueue(visit.id, note('First note'), [photo]);
  const second = await store.enqueue(visit.id, note('Second note'), [photo]);
  const timer = await store.enqueue(visit.id, {kind:'timer_event', action:'start', instant:snapshot.asOf, timerId:randomUUID()});
  const later = await store.enqueue(visit.id, note('After the timer'));
  await store.sync({ ...transport, send: async () => { throw new SyncIssue('CONFLICT','Changed visit'); } }, () => true);
  await store.saveSnapshot({ ...snapshot, visits: [{ ...visit, version: 2 }] });
  const review = await store.reviewQueuedNotes(first);
  assert.deepEqual(review, { visitId:visit.id, version:2, notes:[
    {id:first, body:'First note', files:[{name:photo.name,hash:photo.hash}]}, {id:second, body:'Second note', files:[{name:photo.name,hash:photo.hash}]}
  ]});
  db.prepare("UPDATE field_ops SET attempts=1 WHERE id=?").run(second);
  await assert.rejects(store.retryReviewedNotes(review!), /Review them again/);
  db.prepare("UPDATE field_ops SET attempts=0 WHERE id=?").run(second);
  await store.saveSnapshot({ ...snapshot, visits:[{...visit,version:3,allowNotes:false}] });
  await assert.rejects(store.retryReviewedNotes(review!), /Review them again/);
  await store.saveSnapshot({ ...snapshot, visits:[{...visit,version:3}] });
  await assert.rejects(store.retryReviewedNotes(review!), /Review them again/);
  await store.retryReviewedNotes((await store.reviewQueuedNotes(first))!);
  const current = await store.queue(true);
  assert.deepEqual(current.map((o) => [o.id,o.version,o.status,o.photoHashes]),[
    [first,3,'pending',[photo.hash]], [second,3,'pending',[photo.hash]], [timer,1,'pending',[]], [later,1,'pending',[]]
  ]);
  assert.equal(await store.cacheUsage(), photo.size);
});

test('oversized field notes stay editable and older rejected notes can be repaired without blocking later work', async (t) => {
  const { db, store, visit, transport, files } = await device(t);
  const oversized = '🌿'.repeat(20001);
  const boundary = '🌿'.repeat(20000);
  const photo = { hash: 'a'.repeat(64), size: 128, name: 'valve.jpg', mimeType: 'image/jpeg' };
  const note = (body: string) => ({ kind: 'add_note' as const, body, assetIds: [] });
  await store.saveDraft(visit.id, oversized, photo);
  await assert.rejects(store.enqueue(visit.id, note(oversized), [photo]), /20,000/);
  assert.equal((await store.draft(visit.id)).body, oversized);
  assert.equal((await store.queue()).length, 0);
  // Seed the exact retry state and attachment links left on disk by the older app.
  const first = await store.enqueue(visit.id, note(boundary), [photo]);
  const next = await store.enqueue(visit.id, note('Following valid work'));
  db.prepare("UPDATE field_ops SET body=?,status='retry',attempts=2 WHERE id=?").run(JSON.stringify(note(oversized)), first);
  await store.open();
  assert.deepEqual((await store.queue()).map((op) => op.status), ['conflict', 'pending']);
  await assert.rejects(store.correctOversizedNote(first, oversized), /20,000/);
  await assert.rejects(store.rebase(first), /20,000/);
  const sent: { id: string; text: string; images: number }[] = [];
  const remote = { ...transport, async send(command: Parameters<OfflineTransport['send']>[0]) {
    if (command.body.kind === 'add_note') sent.push({id: command.operationId, text: command.body.body, images: command.body.assetIds.length});
    return transport.send(command);
  }};
  await store.sync(remote, () => true, true);
  assert.equal(sent.length, 0);
  await store.correctOversizedNote(first, boundary);
  await store.sync(remote, () => true);
  assert.deepEqual(sent, [{ id: first, text: boundary, images: 1 }, { id: next, text: 'Following valid work', images: 0 }]);
  await store.sync(remote, () => true, true);
  assert.equal(sent.length, 2);
  assert.deepEqual((await store.queue()).map((op) => op.status), ['done','done']);
  assert.equal(files.has(photo.hash), true, 'the unsubmitted draft still references its picture');
});

test('permanent wire validation rejections can be discarded while a transient error stays retryable', async (t) => {
  const { store, visit, transport } = await device(t);
  const first = await store.enqueue(visit.id, {kind:'add_note', body:'old incompatible payload', assetIds:[]});
  await store.enqueue(visit.id, {kind:'add_note', body:'following', assetIds:[]});
  const remote = (code: string) => ({ ...transport, async send() { throw new SyncIssue(code, 'Request failed'); } });
  await store.sync(remote('503'), () => true);
  assert.equal((await store.queue())[0].status, 'retry');
  await store.sync(remote('invalid_request'), () => true, true);
  assert.equal((await store.queue())[0].status, 'conflict');
  await store.discardConflict(first);
  await store.sync(transport, () => true);
  assert.deepEqual((await store.queue()).map((x) => x.status), ['superseded', 'done']);
});
