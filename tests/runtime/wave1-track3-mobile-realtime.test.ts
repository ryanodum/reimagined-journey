import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import ts from 'typescript';
import { Pool } from 'pg';
import { drainFieldPush } from '../../services/worker/src/field-push.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { seedFieldDay } from '../../apps/mobile/tests/seed-field-day.ts';
import { FieldDayStore, SyncIssue, type LocalSql } from '../../packages/domains/src/field-sync-store.ts';
import type { FieldSnapshot } from '../../packages/contracts/src/field-offline.ts';

const source = (file: string) => readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
async function phone(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const sql: LocalSql = {
    exec: async (q) => db.exec(q),
    run: async (q, ...args) => {
      db.prepare(q).run(...args);
    },
    all: async <T>(q: string, ...args: (string | number | null)[]) => db.prepare(q).all(...args) as T[],
  };
  const files = new Set<string>(),
    clock = () => new Date('2026-12-07T10:00:00Z');
  const open = async () => {
    const store = new FieldDayStore(
      sql,
      {
        keys: async () => [...files],
        remove: async (h) => {
          files.delete(h);
        },
        store: async (p) => {
          files.add(p.hash);
        },
      },
      id,
      clock,
    );
    await store.open();
    return store;
  };
  const store = await open(),
    visit = id(),
    form = id();
  const snap: FieldSnapshot = {
    tenantId: id(),
    memberId: id(),
    deviceId: id(),
    asOf: clock().toISOString(),
    localDay: '2026-12-07',
    timezone: 'UTC',
    visits: [
      {
        id: visit,
        jobId: id(),
        title: 'Inspection',
        clientName: 'Private customer',
        address: 'Site',
        instructions: '',
        version: 1,
        routePosition: null,
        startsAt: null,
        endsAt: null,
        localDay: '2026-12-07',
        timezone: 'UTC',
        completed: false,
        allowNotes: true,
        allowTimer: true,
        allowComplete: true,
        checklists: [{ id: form, name: 'Evidence', revision: 1, savedAt: null, missing: [], questions: [] }],
      },
    ],
  };
  await store.saveSnapshot(snap);
  return { db, store, files, visit, form, snap, open };
}
const photo = (n: number) => ({
  hash: n.toString(16).padStart(64, '0'),
  name: n + '.jpg',
  size: 20,
  mimeType: 'image/jpeg',
});
const complete = { kind: 'complete_visit', acceptWarnings: true } as const;

test('notes, captions, signature and checklist photos survive reopen and revision changes and block completion', async (t) => {
  const { store, visit, form, snap, open, files } = await phone(t);
  await store.saveDraft(visit, 'Notes', photo(1));
  await store.saveCaption(visit, photo(1).hash, 'Serial number');
  await assert.rejects(store.enqueue(visit, complete), { code: 'UNSAVED_DRAFTS' });
  const answers = {
    signature: { name: 'Jo', strokes: [[{ x: 3, y: 1 }]] },
    reading: '17',
    pictures: ['local:' + photo(2).hash],
  };
  await store.saveChecklistDraft(visit, form, 1, answers, photo(2));
  snap.visits[0].checklists[0].revision++;
  await store.saveSnapshot(snap);
  const restored = await open();
  assert.deepEqual(await restored.checklistDraft(visit, form), { revision: 1, answers, photos: [photo(2)] });
  assert.deepEqual((await restored.draft(visit)).captions, { [photo(1).hash]: 'Serial number' });
  await restored.enqueue(visit, { kind: 'add_note', body: 'Notes', assetIds: [] }, [photo(1)]);
  await assert.rejects(restored.enqueue(visit, complete), { code: 'UNSAVED_DRAFTS' });
  await restored.enqueue(
    visit,
    {
      kind: 'save_checklist',
      instanceId: form,
      expectedRevision: 2,
      answers: Object.entries(answers).map(([questionId, value]) => ({ questionId, value })),
    },
    [photo(2)],
  );
  await restored.enqueue(visit, complete);
  assert.deepEqual(
    (await restored.queue()).map((o) => o.kind),
    ['add_note', 'save_checklist', 'complete_visit'],
  );
  assert.equal(files.size, 2);
});
test('limits new notes and splits an old oversized queue entry ahead of its dependent completion', async (t) => {
  const { store, visit, db, open, files } = await phone(t);
  const photos = Array.from({ length: 27 }, (_, i) => photo(i + 1));
  for (const p of photos.slice(0, 25)) await store.saveDraft(visit, 'Original note', p);
  await assert.rejects(store.saveDraft(visit, 'Original note', photos[25]), /25/);
  const body = {
    kind: 'add_note' as const,
    body: 'Original note',
    assetIds: [],
    captions: photos.map((p) => ({ assetId: 'local:' + p.hash, text: p.name })),
  };
  await assert.rejects(store.enqueue(visit, body, photos), /25/);
  const op = await store.enqueue(visit, body, photos.slice(0, 25));
  for (const p of photos.slice(25)) {
    db.prepare('INSERT INTO spool_files VALUES(?,?,?,?)').run(p.hash, p.size, p.name, p.mimeType);
    db.prepare('INSERT INTO op_photos VALUES(?,?)').run(op, p.hash);
    files.add(p.hash);
  }
  await store.enqueue(visit, complete);
  const restored = await open();
  assert.equal((await restored.queue())[0].status, 'conflict');
  await restored.splitNote(op);
  const rows = await restored.queue();
  assert.deepEqual(
    rows.map((o) => [o.kind, o.photoHashes.length]),
    [
      ['add_note', 25],
      ['add_note', 2],
      ['complete_visit', 0],
    ],
  );
  assert.deepEqual(rows.flatMap((o) => o.photoHashes).sort(), photos.map((p) => p.hash).sort());
  for (const o of rows)
    if (o.body.kind === 'add_note')
      assert.deepEqual(o.body.captions?.map((c) => c.assetId.slice(6)).sort(), o.photoHashes.sort());
});
test('clock overlap, billable part conflicts, quantity repair, and cancellation survive replay', async (t) => {
  const { store, snap, visit } = await phone(t);
  await store.saveSnapshot({ ...snap, activeShiftTimerId: id() });
  await assert.rejects(
    store.enqueue(visit, { kind: 'timer_event', action: 'start', instant: snap.asOf, timerId: id() }),
    /shift timer/,
  );
  const stock = await store.enqueue(visit, {
    kind: 'deduct_stock',
    locationId: id(),
    catalogItemId: id(),
    quantity: '5',
  });
  const job = snap.visits[0].jobId;
  assert.ok(await store.pendingParts(job));
  await store.sync(
    {
      upload: async () => id(),
      send: async () => {
        throw new SyncIssue('STORAGE_QUOTA_EXCEEDED', 'storage');
      },
    },
    () => true,
  );
  assert.equal((await store.queue())[0].status, 'conflict');
  assert.ok(await store.pendingParts(job));
  await store.rebase(stock, '2');
  let started!: () => void;
  const starting = new Promise<void>((r) => {
    started = r;
  });
  const stalled = store.sync(
    {
      upload: async () => id(),
      send: async () => {
        started();
        return new Promise(() => {});
      },
    },
    () => true,
  );
  await starting;
  store.cancelSync();
  await stalled;
  await store.sync(
    {
      upload: async () => id(),
      send: async (c) => {
        assert.equal(c.body.kind === 'deduct_stock' && c.body.quantity, '2');
        return { operationId: c.operationId, kind: c.body.kind, resourceId: id(), revision: null };
      },
    },
    () => true,
    true,
  );
  assert.equal(await store.pendingParts(job), false);
});
function mobileImports(stubs: Record<string, string>) {
  return registerHooks({
    resolve(name, ctx, next) {
      if (ctx.parentURL?.includes('/apps/mobile/src/') && Object.hasOwn(stubs, name))
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stubs[name]) };
      return next(name, ctx);
    },
  });
}
test('mounted expiry locks without deleting drafts; cancelling a handoff preserves receipts and confirmation waits for the wipe', async (t) => {
  const { store, visit, snap } = await phone(t);
  await store.enqueue(visit, { kind: 'add_note', assetIds: [], body: 'Unsent evidence' });
  await store.saveDraft(visit, 'Private text', photo(1));
  const vault = new Map();
  let receipt = 1,
    approve = false,
    prompts = 0,
    locked = 0,
    release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  Object.assign(globalThis, {
    trackVault: vault,
    __DEV__: true,
    trackLocal: {
      fieldStorage: async () => ({ store }),
      eraseFieldStorage: async () => {
        await gate;
        await store.signOut();
      },
      pendingPaymentCount: async () => receipt,
      erasePaymentIntents: async () => {
        receipt = 0;
      },
    },
  });
  const hooks = mobileImports({
    'react-native': "export const Platform={OS:'ios'}",
    'expo-secure-store':
      'export const getItemAsync=k=>trackVault.get(k),setItemAsync=(k,v)=>trackVault.set(k,v),deleteItemAsync=k=>trackVault.delete(k)',
    './locale': 'export const t=x=>x,translateError=x=>x',
    './upload': 'export const pickAndSend=()=>{}',
    '../../../packages/domains/src/field-sync-store': 'export class SyncIssue extends Error{}',
    './field/local': 'export const {fieldStorage,eraseFieldStorage}=trackLocal',
    './payment-intents': 'export const {erasePaymentIntents,pendingPaymentCount}=trackLocal',
    './vehicle/driver': 'export const clearVehicle=async()=>{}',
    './field/location-driver': 'export const forgetLocation=async()=>{}',
  });
  t.after(() => hooks.deregister());
  const path = '../../apps/mobile/src/transport.ts',
    mobile = await import(path);
  let member = snap.memberId,
    expiresAt = new Date(Date.now() + 150).toISOString();
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      viewer: { tenantId: snap.tenantId, memberId: member, roleKey: 'owner' },
      accessToken: id(),
      expiresAt,
    }),
  );
  mobile.onSessionExpired(() => locked++);
  mobile.onOwnerHandoff(async (...info: unknown[]) => {
    assert.equal(info.length, 0);
    prompts++;
    return approve;
  });
  await mobile.login(snap.tenantId, 'test', 'test');
  for (let i = 0; !locked && i < 100; i++) await delay(10);
  assert.equal(locked, 1);
  assert.equal(await store.unsyncedCount(), 2);
  member = id();
  expiresAt = new Date(Date.now() + 60000).toISOString();
  await assert.rejects(mobile.login(snap.tenantId, 'test', 'test'), /previous worker/);
  assert.equal(await store.unsyncedCount(), 2);
  assert.equal(receipt, 1);
  approve = true;
  let shown = false;
  const incoming = mobile.login(snap.tenantId, 'test', 'test').then(() => {
    shown = true;
  });
  while (prompts < 2) await delay(2);
  assert.equal(shown, false);
  release();
  await incoming;
  assert.equal(await store.unsyncedCount(), 0);
  assert.equal(receipt, 0);
});
test('a restore without the SQLCipher key deletes only the unreadable partition and retries once', async (t) => {
  const events: string[] = [];
  let failure = 'file is not a database';
  Object.assign(globalThis, {
    trackDb: async (filename: string) => ({
      execAsync: async () => {},
      getFirstAsync: async (q: string) => {
        if (q.includes('cipher_version')) return { cipher_version: 4 };
        if (failure) {
          const msg = failure;
          failure = '';
          throw Error(msg);
        }
        return { count: 0 };
      },
      closeAsync: async () => {
        events.push('close ' + filename);
      },
    }),
    trackDelete: async (name: string) => events.push('delete ' + name),
  });
  const hooks = mobileImports({
    'react-native': "export const Platform={OS:'ios'}",
    'expo-sqlite':
      "export const openDatabaseAsync=trackDb,deleteDatabaseAsync=trackDelete,defaultDatabaseDirectory='/SQLite'",
    expo: 'export const requireOptionalNativeModule=()=>null',
    './spool': "export const dbCipher=async()=>'1'.repeat(64)",
  });
  t.after(() => hooks.deregister());
  const path = '../../apps/mobile/src/field/partition.ts',
    partition = await import(path);
  await partition.openPartition('a.db', 'a');
  assert.deepEqual(events, ['close a.db', 'delete a.db']);
  failure = 'device locked';
  await assert.rejects(partition.openPartition('b.db', 'b'), /device locked/);
  assert.deepEqual(events.slice(2), ['close b.db']);
});

test('realtime banner retains unread count through reconnect, uses backoff, and stops on an unauthorized probe', async (t) => {
  const channels: {
    onerror: () => void;
    onopen: () => void;
    listeners: Map<string, (e: { data: string }) => void>;
  }[] = [];
  const effects: (() => void | (() => void))[] = [];
  const timers: { run: () => Promise<void>; delay: number }[] = [];
  class Events {
    listeners = new Map();
    onerror = () => {};
    onopen = () => {};
    constructor() {
      channels.push(this);
    }
    addEventListener(k: string, fn: unknown) {
      this.listeners.set(k, fn);
    }
    close() {}
  }
  const mock = { useEffect: (fn: () => void) => effects.push(fn), useState: (v: unknown) => [v, () => {}] };
  // Execute the component's own effect with an EventSource and clock controlled by the test.
  const js = ts.transpileModule(source('apps/web/components/LiveCommsBanner.tsx'), {
    compilerOptions: {
      jsx: ts.JsxEmit.React,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const exports: Record<string, Function> = {};
  new Function('require', 'exports', 'EventSource', 'window', 'setTimeout', 'clearTimeout', js)(
    (name: string) =>
      name === 'react'
        ? mock
        : name.includes('WebLocale')
          ? { useWebLocale: () => ({ t: (s: string) => s }) }
          : { closePhone: () => {} },
    exports,
    Events,
    { dispatchEvent() {} },
    (run: () => Promise<void>, delay: number) => {
      const timer = { run, delay };
      timers.push(timer);
      return timer;
    },
    (timer: (typeof timers)[number]) => {
      const index = timers.indexOf(timer);
      if (index >= 0) timers.splice(index, 1);
    },
  );
  const unread: number[] = [];
  exports.LiveCommsBanner({ onUnread: (n: number) => unread.push(n) });
  const cleanup = effects[0]()!;
  let status = 200;
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status }));
  channels[0].listeners.get('sms')!({ data: '{"unread":7}' });
  channels[0].onerror();
  assert.deepEqual(unread, [7]);
  assert.ok(timers[0].delay >= 750 && timers[0].delay <= 1250);
  await timers[0].run();
  channels[1].onerror();
  assert.ok(timers[1].delay >= 1500 && timers[1].delay <= 2500);
  status = 401;
  await timers[1].run();
  assert.deepEqual(unread, [7, 0]);
  assert.equal(channels.length, 2);
  cleanup();
});

test('field API protects expiry, evidence recovery, terminal reservations, clocks and live dispatch', async (suite) => {
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identities = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const statements: string[] = [];
  appPool.on('connect', (c) => {
    c.query = new Proxy(c.query, {
      apply(fn, self, args) {
        statements.push(String(args[0]));
        return Reflect.apply(fn, self, args);
      },
    });
  });
  const api = await buildServer({ appPool, identityPool: identities });
  const origin = await api.listen({ host: '127.0.0.1', port: 0 });
  suite.after(async () => {
    await api.close();
    await Promise.all([admin.end(), appPool.end(), identities.end()]);
  });
  const tenant = id(),
    member = id(),
    email = id() + '@example.test',
    password = id();
  const q = (sql: string, ...args: unknown[]) => admin.query(sql, [tenant, ...args]);
  await q(
    "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Track three','US','USD','UTC')",
  );
  await q(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now()-interval '1 day',null),49900)",
  );
  await admin.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
    member,
    email,
    await hashPassword(password),
  ]);
  await q(
    "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$2,'Tech','owner','active')",
    member,
  );
  const field = await seedFieldDay(admin, tenant);
  const login = async () =>
    (
      await api.inject({
        method: 'POST',
        url: '/v1/session/login',
        payload: { tenantId: tenant, email, password },
      })
    ).json().accessToken as string;
  let token = await login();
  const post = (url: string, payload: object) =>
    api.inject({ method: 'POST', url, headers: { authorization: 'Bearer ' + token }, payload });
  const day = { installKey: id(), platform: 'ios', locale: 'en' };
  const snapshot = async (extra: object = {}) => {
    const r = await post('/v1/field/snapshot', { ...day, ...extra });
    assert.equal(r.statusCode, 200, r.body);
    return r.json<FieldSnapshot>();
  };
  const snap = await snapshot(),
    device = snap.deviceId,
    visit = snap.visits.find((v) => v.id === field.today.id)!;
  const sync = (body: object) =>
    post('/v1/field/sync', {
      visitId: visit.id,
      deviceId: device,
      operationId: id(),
      baseVersion: visit.version,
      body,
    });
  await suite.test(
    'a blocked snapshot expires after authentication and preserves its 401 classification',
    async () => {
      const lock = await admin.connect();
      try {
        await lock.query('BEGIN');
        await lock.query('SELECT FROM tenants WHERE id=$1 FOR UPDATE', [tenant]);
        const blocker = (await lock.query('SELECT pg_backend_pid() pid')).rows[0].pid;
        const waiting = post('/v1/field/snapshot', day).then((r) => r);
        let blocked = false;
        for (let i = 0; i < 200 && !blocked; i++) {
          blocked = !!(
            await admin.query('SELECT FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [blocker])
          ).rowCount;
          if (!blocked) await delay(10);
        }
        assert.ok(blocked);
        await q(
          'UPDATE access_sessions SET expires_at=clock_timestamp() WHERE tenant_id=$1 AND member_id=$2',
          member,
        );
        await lock.query('COMMIT');
        const r = await waiting;
        assert.equal(r.statusCode, 401, r.body);
        assert.equal(r.json().error.code, 'SESSION_EXPIRED');
      } finally {
        await lock.query('ROLLBACK');
        lock.release();
      }
      token = await login();
    },
  );
  await suite.test(
    'same-boot elapsed time wins over a backward clock and prior-day notes sync during the grace window',
    async () => {
      const bootId = id(),
        timerId = id(),
        wall = Date.now() - 300000;
      let r = await sync({
        kind: 'timer_event',
        timerId,
        action: 'start',
        instant: new Date(wall).toISOString(),
        bootId,
        monotonicMs: 2000,
      });
      assert.equal(r.statusCode, 200, r.body);
      await q(
        'UPDATE schedule_items SET local_day=local_day-1 WHERE tenant_id=$1 AND id=$2',
        field.today.item,
      );
      assert.ok((await snapshot()).visits.some((v) => v.id === visit.id && v.activeTimerId === timerId));
      r = await sync({
        kind: 'timer_event',
        timerId,
        action: 'stop',
        instant: new Date(wall - 10000).toISOString(),
        bootId,
        monotonicMs: 62000,
      });
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(
        (
          await q(
            'SELECT extract(epoch FROM ended_at-started_at)::int seconds FROM time_entries WHERE tenant_id=$1 AND id=$2',
            timerId,
          )
        ).rows[0].seconds,
        60,
      );
      assert.equal((await sync({ kind: 'add_note', body: 'Late', assetIds: [] })).statusCode, 200);
      assert.ok(!(await snapshot()).visits.some((v) => v.id === visit.id));
      assert.ok((await snapshot({ recoveryVisitIds: [visit.id] })).visits.some((v) => v.id === visit.id));
      await q(
        'UPDATE schedule_items SET local_day=local_day+1 WHERE tenant_id=$1 AND id=$2',
        field.today.item,
      );
      const shift = id();
      const timer = (action: string) =>
        post('/api/graphql/2026-11-01', {
          query: 'mutation($i:WorkTimerInput!){workTimer(input:$i){id}}',
          variables: {
            i: { memberId: member, timerId: shift, commandId: id(), action, category: 'general' },
          },
        });
      assert.equal((await timer('start')).json().errors, undefined);
      assert.equal((await snapshot()).activeShiftTimerId, shift);
      await delay(20);
      assert.equal((await timer('stop')).json().errors, undefined);
    },
  );
  await suite.test('visits use their schedule timezone on both reads and writes', async () => {
    const zone = (
      await admin.query(`SELECT z FROM unnest(ARRAY['Pacific/Kiritimati','Etc/GMT+12']) z
      WHERE (now() AT TIME ZONE z)::date<>(now() AT TIME ZONE 'UTC')::date LIMIT 1`)
    ).rows[0].z;
    await q(
      'UPDATE schedule_items SET tzid=$3,local_day=(now() AT TIME ZONE $3)::date WHERE tenant_id=$1 AND id=$2',
      field.today.item,
      zone,
    );
    assert.ok((await snapshot()).visits.some((v) => v.id === visit.id));
    const r = await sync({ kind: 'add_note', body: 'Local day evidence', assetIds: [] });
    assert.equal(r.statusCode, 200, r.body);
    await q(
      "UPDATE schedule_items SET tzid='UTC',local_day=(now() AT TIME ZONE 'UTC')::date WHERE tenant_id=$1 AND id=$2",
      field.today.item,
    );
  });
  await suite.test(
    'scoped background fixes and device-bound mention delivery survive hourly expiry and respect revocation',
    async () => {
      const share = id();
      await q(
        "INSERT INTO visit_arrival_shares(tenant_id,id,visit_id,member_id,schedule_revision,token_digest,eta_minutes,expires_at) VALUES($1,$2,$3,$4,$5,gen_random_bytes(32),15,now()+interval '1 hour')",
        share,
        visit.id,
        member,
        visit.version,
      );
      const issued = await post('/v1/field/arrival/' + visit.id + '/credential', {});
      assert.equal(issued.statusCode, 200, issued.body);
      const grant = issued.json(),
        fix = (key: string) =>
          api.inject({
            method: 'POST',
            url: '/v1/field/arrival/' + tenant + '/' + share + '/fix',
            headers: { authorization: 'Arrival ' + key },
            payload: { latitude: 44.5, longitude: -73, observedAt: new Date().toISOString() },
          });
      assert.equal((await fix('0'.repeat(64))).json().active, false);
      const subscribe = await post('/api/graphql/2026-11-01', {
        query: 'mutation($i:FieldPushInput!){setFieldPush(input:$i){enabled}}',
        variables: { i: { deviceId: device, enabled: true } },
      });
      assert.equal(subscribe.json().data.setFieldPush.enabled, true, subscribe.body);
      async function mention() {
        const note = id(),
          mention = id();
        await q(
          "INSERT INTO field_notes(tenant_id,id,author_id,body) VALUES($1,$2,$3,'Hello')",
          note,
          member,
        );
        await q(
          "INSERT INTO note_links(tenant_id,note_id,record_kind,record_id) VALUES($1,$2,'visit',$3)",
          note,
          visit.id,
        );
        await q(
          "INSERT INTO note_mentions(tenant_id,id,note_id,member_id,parent_kind,parent_id) VALUES($1,$2,$3,$4,'visit',$5)",
          mention,
          note,
          member,
          visit.id,
        );
        await q(
          'INSERT INTO field_mention_pushes(tenant_id,mention_id,device_id,subscription_revision) SELECT tenant_id,$2,device_id,revision FROM field_push_subscriptions WHERE tenant_id=$1 AND device_id=$3',
          mention,
          device,
        );
        await drainFieldPush(admin, tenant);
        return (
          await q('SELECT state FROM field_mention_pushes WHERE tenant_id=$1 AND mention_id=$2', mention)
        ).rows[0].state;
      }
      await q('UPDATE access_sessions SET expires_at=now() WHERE tenant_id=$1 AND member_id=$2', member);
      assert.equal((await fix(grant.token)).json().active, true);
      assert.equal(await mention(), 'delivered');
      token = await login();
      await snapshot();
      const original = (
        await q('SELECT report_session_id FROM visit_arrival_shares WHERE tenant_id=$1 AND id=$2', share)
      ).rows[0].report_session_id;
      await q('UPDATE access_sessions SET revoked_at=now() WHERE tenant_id=$1 AND id=$2', original);
      assert.equal((await fix(grant.token)).json().active, false);
      await post('/v1/session/logout', {});
      assert.equal(await mention(), 'cancelled');
      token = await login();
    },
  );
  await suite.test(
    'only the originating device can recover and cancel a delayed terminal payment',
    async () => {
      const gateway = id(),
        invoice = id();
      await q(
        "INSERT INTO payment_gateways(tenant_id,id,provider,country,credential_ref,merchant_ref,enabled) VALUES($1,$2,'stripe_connect','US','simulator:field','acct_sim',true)",
        gateway,
      );
      await q(
        "INSERT INTO field_terminal_devices(tenant_id,device_id,mode,model,os_version,nfc,approved,location_ref,gateway_id) VALUES($1,$2,'tap','iPhone 15','18.2',true,true,'tml_simtest',$3)",
        device,
        gateway,
      );
      await q(
        "INSERT INTO terminal_sim_rules(tenant_id,device_id,outcome,available_at) VALUES($1,$2,'delay',now()+interval '2 hours')",
        device,
      );
      await q(
        "INSERT INTO invoices(tenant_id,id,number,client_id,property_id,state,currency,issued_on,subtotal_minor) VALUES($1,$2,'TR3',$3,$4,'issued','USD',current_date,10000)",
        invoice,
        field.client,
        field.property,
      );
      await q(
        "INSERT INTO invoice_sources(tenant_id,invoice_id,job_id,tax_fingerprint) VALUES($1,$2,$3,'local')",
        invoice,
        field.job,
      );
      const base = '/v1/field/visits/' + visit.id,
        path = base + '/card-present',
        commandId = id(),
        body = { deviceId: device, invoiceId: invoice, commandId };
      const pending = (await post(path, body)).json();
      assert.equal(pending.status, 'processing');
      const lookup = await api.inject({
        url: base + '/collectible-invoices?deviceId=' + device,
        headers: { authorization: 'Bearer ' + token },
      });
      const found = lookup.json().invoices.find((i: { id: string }) => i.id === invoice);
      assert.equal(found.collectionId, pending.id);
      assert.equal(found.commandId, commandId);
      assert.equal((await post(path, body)).json().id, pending.id);
      assert.equal((await post(path + '/' + pending.id + '/cancel', { deviceId: id() })).statusCode, 404);
      assert.equal(
        (await post(path + '/' + pending.id + '/cancel', { deviceId: device })).json().status,
        'declined',
      );
      const second = (await post(path, { ...body, commandId: id() })).json();
      assert.notEqual(second.id, pending.id);
      await q(
        "UPDATE terminal_sessions SET expires_at=now()-interval '1 second' WHERE tenant_id=$1 AND attempt_id=$2",
        second.id,
      );
      assert.equal((await post(path + '/' + second.id + '/refresh', {})).json().status, 'declined');
      assert.equal(
        (
          await q('SELECT FROM payments WHERE tenant_id=$1 AND attempt_id=ANY($2::uuid[])', [
            pending.id,
            second.id,
          ])
        ).rowCount,
        0,
      );
    },
  );
  await suite.test(
    'committed schedule changes emit invalidations and heartbeat checks only session validity',
    async (t) => {
      let ping: (() => void) | undefined;
      t.mock.method(
        globalThis,
        'setInterval',
        new Proxy(setInterval, {
          apply(fn, self, args) {
            if (args[1] === 25000) ping = args[0];
            return Reflect.apply(fn, self, args);
          },
        }),
      );
      const controller = new AbortController();
      const stream = await fetch(origin + '/v1/events/stream', {
        headers: { authorization: 'Bearer ' + token },
        signal: controller.signal,
      });
      assert.equal(stream.status, 200);
      const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
      let data = '';
      async function until(marker: string) {
        const timeout = setTimeout(() => controller.abort(), 5000);
        try {
          while (!data.includes(marker)) {
            const block = await reader.read();
            if (block.done) break;
            data += block.value;
          }
          assert.ok(data.includes(marker));
        } finally {
          clearTimeout(timeout);
        }
      }
      try {
        await until('event: sms');
        await q(
          'UPDATE visits SET instruction_override=$3 WHERE tenant_id=$1 AND id=$2',
          visit.id,
          'Changed',
        );
        await until('event: schedule');
        statements.length = 0;
        assert.ok(ping);
        ping();
        await until(': heartbeat');
        assert.ok(statements.some((s) => s.includes('s.expires_at>clock_timestamp()')));
        assert.ok(
          !statements.some((s) => /voip_calls|communication_threads|ring_group|role_capabilities/.test(s)),
        );
      } finally {
        controller.abort();
        await reader.cancel().catch(() => {});
      }
    },
  );
});

test('job billing checks the queue again when issuing and requires review of changed committed lines', async () => {
  const text = source('apps/mobile/src/field/VisitServices.tsx') + '\nexport { JobBilling };';
  const js = ts.transpileModule(text, {
    compilerOptions: {
      jsx: ts.JsxEmit.React,
      jsxFactory: 'el',
      jsxFragmentFactory: 'el',
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const job = {
    id: id(),
    clientId: id(),
    version: 1,
    currency: 'USD',
    canEdit: true,
    canPrice: true,
    lines: [{ description: 'Installed', quantity: '1', unitPriceMinor: '500' }],
  };
  let pending = true,
    changed = false,
    issued = 0;
  const hooks = {
    useEffect: () => {},
    useRef: (value: unknown) => ({ current: value }),
    useState: (initial: unknown) => [
      initial === undefined ? { financialChoices: { items: [{ id: job.id }] } } : initial,
      () => {},
    ],
  };
  const ui = { Button: 'button', Input: 'input', Notice: 'notice', s: {} };
  const deps: Record<string, unknown> = {
    react: hooks,
    '../ui': ui,
    'react-native': { View: 'view' },
    '../locale': { t: (x: string) => x },
    '../quotes': { reusableCommand: () => () => id() },
    '../transport': {
      describe: String,
      graph: async (query: string) => {
        if (query.includes('issueFinancialInvoice')) {
          issued++;
          return { issueFinancialInvoice: { number: 'PAID' } };
        }
        return { job: { ...job, version: changed ? 2 : 1 } };
      },
    },
  };
  type Tree = { tag: unknown; props: Record<string, any>; children: unknown[] };
  function find(root: unknown): Tree | undefined {
    if (!root || typeof root !== 'object') return;
    if (Array.isArray(root)) return root.map(find).find(Boolean);
    const e = root as Tree;
    if (e.tag === 'button' && e.children.includes('Issue invoice from saved lines')) return e;
    return (e.children ?? []).map(find).find(Boolean);
  }
  const exports: Record<string, Function> = {};
  new Function('require', 'exports', 'el', js)(
    (name: string) => deps[name] ?? {},
    exports,
    (tag: unknown, props: object | null, ...children: unknown[]) => ({ tag, props: props ?? {}, children }),
  );
  const render = (visiblePending: boolean) =>
    find(
      exports.JobBilling({
        initial: job,
        day: '2026-12-07',
        pendingParts: visiblePending,
        checkBilling: async () => {
          if (pending) throw Error('Sync queued parts first');
        },
      }),
    )!;
  assert.equal(render(true).props.disabled, true);
  const issue = async () => {
    render(false).props.onPress();
    await delay(0);
  };
  await issue();
  assert.equal(issued, 0);
  pending = false;
  changed = true;
  await issue();
  assert.equal(issued, 0);
  changed = false;
  await issue();
  assert.equal(issued, 1);
});
test('the invoice command reservation is atomic and the pending collection survives a remount', async (t) => {
  const { store, visit, open } = await phone(t),
    invoice = id();
  const [first, second] = await Promise.all([
    store.reserveTerminal(visit, invoice),
    store.reserveTerminal(visit, invoice),
  ]);
  assert.equal(first, second);
  const attempt = { visitId: visit, invoiceId: invoice, commandId: first, collectionId: id() };
  await store.setPreference(`terminal:${invoice}`, JSON.stringify(attempt));
  const restored = await open();
  assert.deepEqual(await restored.pendingTerminal(visit), attempt);
  assert.equal(await restored.reserveTerminal(visit, invoice), first);
});
