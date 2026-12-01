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
    () => instant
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
  const start = { kind: 'timer_event', action: 'start', timerId, instant: '2026-06-15T10:00:00Z' } as const;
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
  await assert.rejects(store.enqueue(visit.id, { kind: 'complete_visit', acceptWarnings: false }), /timer/i);
  assert.deepEqual(
    (await store.queue()).map((x) => x.kind),
    ['timer_event']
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
    () => true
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
    ['superseded', 'done', 'done']
  );
  await assert.rejects(store.discardConflict((await store.queue())[1].id), /awaiting review/i);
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
    () => true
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
    () => true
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
    /storage is busy/i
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
  const retry = await store.enqueue(visit.id, { kind: 'add_note', body: 'Never acknowledged', assetIds: [] });
  db.prepare("UPDATE field_ops SET status='sending' WHERE id=?").run(retry);
  await store.open();
  assert.deepEqual(
    (await store.queue()).map((x) => [x.id, x.status]),
    [
      [op, 'done'],
      [retry, 'retry'],
    ]
  );
});

test('a completed cached visit can stop only the existing personal clock while offline', async (t) => {
  const { store, snapshot, visit, transport } = await device(t);
  const timerId = randomUUID();
  await store.saveSnapshot({
    ...snapshot,
    visits: [{ ...visit, completed: true, allowComplete: false, activeTimerId: timerId }],
  });
  const stop = { kind: 'timer_event', action: 'stop', timerId, instant: '2026-06-15T10:05:00.000Z' } as const;
  await assert.rejects(store.enqueue(visit.id, { ...stop, action: 'start' }));
  await assert.rejects(store.enqueue(visit.id, { ...stop, timerId: randomUUID() }));
  await assert.rejects(store.enqueue(visit.id, { kind: 'add_note', body: 'New work', assetIds: [] }));
  await store.enqueue(visit.id, stop);
  await assert.rejects(store.enqueue(visit.id, stop));
  await store.sync(transport, () => true);
  assert.deepEqual(
    (await store.queue()).map((op) => op.status),
    ['done']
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
    () => true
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
