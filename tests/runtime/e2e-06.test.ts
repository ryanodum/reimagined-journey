import assert from 'node:assert/strict';
import { simulatorTerminalReferences } from '../../packages/connectors/src/field-terminal.ts';
import { test } from 'node:test';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { seedFieldDay } from '../../apps/mobile/tests/seed-field-day.ts';
import {
  FieldDayStore,
  SyncIssue,
  onlineOnly,
  type LocalSql,
  type OfflineTransport,
  type PhotoSpool,
} from '../../packages/domains/src/field-sync-store.ts';
import type { FieldAck, FieldSnapshot } from '../../packages/contracts/src/field-offline.ts';

test('E2E-06 offline field day survives restart, replays files, checklists, timer, note and completion once, and separates online collection', async (t) => {
  assert.ok(
    process.env.FSM_TEST_DATABASE_URL &&
      process.env.FSM_DATABASE_URL &&
      process.env.FSM_IDENTITY_DATABASE_URL
  );
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const api = await buildServer({ appPool, identityPool });
  const origin = await api.listen({ host: '127.0.0.1', port: 0 });
  const dir = await mkdtemp(join(tmpdir(), 'fsm-field-day-')),
    sqlFile = join(dir, 'device.sqlite');
  t.after(async () => {
    await api.close();
    await Promise.all([fixture.end(), appPool.end(), identityPool.end()]);
    await rm(dir, { recursive: true, force: true });
  });
  const tenant = randomUUID(),
    identity = randomUUID(),
    email = identity + '@example.test',
    password = 'Field offline fixture password';
  await fixture.query(
    "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Offline Operations','US','USD')",
    [tenant]
  );
  await fixture.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),49900)",
    [tenant]
  );
  await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
    identity,
    email,
    await hashPassword(password),
  ]);
  await fixture.query(
    "INSERT INTO members(tenant_id,identity_id,display_name,role_key,state) VALUES($1,$2,'Owner','owner','active')",
    [tenant, identity]
  );
  const f = await seedFieldDay(fixture, tenant);
  const sign = await fetch(origin + '/v1/session/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tenantId: tenant, email, password }),
  });
  assert.equal(sign.status, 200);
  const token = ((await sign.json()) as { accessToken: string }).accessToken;
  let online = true;
  async function http<T>(path: string, body?: unknown, principal = token): Promise<T> {
    assert(online, 'An offline call reached transport');
    const res = await fetch(origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + principal },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await res.json()) as { error?: { code: string; message: string } };
    if (!res.ok)
      throw new SyncIssue(
        data.error?.code ?? String(res.status),
        data.error?.message ?? JSON.stringify(data)
      );
    return data as T;
  }
  const bytes = await readFile(new URL('./fixtures/inspection-flower.jpg', import.meta.url)),
    hash = createHash('sha256').update(bytes).digest('hex');
  const picture = { hash, size: bytes.length, name: 'valve.jpg', mimeType: 'image/jpeg' };
  const spool: PhotoSpool = {
    store: async (p) => writeFile(join(dir, p.hash), bytes),
    keys: async () => (await readdir(dir)).filter((n) => /^[a-f0-9]{64}$/.test(n)),
    remove: async (h) => rm(join(dir, h), { force: true }),
  };
  let sqlite: DatabaseSync;
  async function openStore(filename = sqlFile) {
    sqlite = new DatabaseSync(filename);
    const sql: LocalSql = {
      exec: async (q) => {
        sqlite.exec(q);
      },
      run: async (q, ...p) => {
        sqlite.prepare(q).run(...p);
      },
      all: async <T>(q: string, ...p: (string | number | null)[]) =>
        sqlite.prepare(q).all(...p) as T[],
    };
    const store = new FieldDayStore(sql, spool, randomUUID);
    await store.open();
    return store;
  }
  let store = await openStore();
  t.after(() => sqlite.close());
  const installKey = await store.installKey();
  const fresh = () =>
    http<FieldSnapshot>('/v1/field/snapshot', { installKey, platform: 'ios', locale: 'en' });
  const truck = randomUUID(),
    part = randomUUID();
  await fixture.query(
    "INSERT INTO inventory_locations(tenant_id,id,name,kind) VALUES($1,$2,'Van 1','truck')",
    [tenant, truck],
  );
  await fixture.query(
    "INSERT INTO catalog_items(tenant_id,id,kind,name,currency,unit_price_minor,unit_cost_minor) VALUES($1,$2,'material','Valve','USD',900,300)",
    [tenant, part],
  );
  await fixture.query(
    'INSERT INTO inventory_stock_levels(tenant_id,location_id,catalog_item_id,quantity_on_hand) VALUES($1,$2,$3,4)',
    [tenant, truck, part],
  );
  const snapshot = await fresh();
  assert.deepEqual(new Set(snapshot.visits.map((v) => v.id)), new Set([f.today.id, f.changed.id]));
  assert(!snapshot.visits.some((v) => v.id === f.tomorrow.id || v.id === f.other.id));
  const visit = snapshot.visits.find((v) => v.id === f.today.id)!;
  assert.equal(visit.checklists[0].id, f.checklist);
  assert.equal(visit.allowNotes, true);
  assert.equal(visit.allowTimer, true);
  assert.equal(visit.allowComplete, true);
  await store.saveSnapshot(snapshot);
  const t0 = new Date(Date.now() - 120000).toISOString(),
    t1 = new Date(Date.now() - 20000).toISOString(),
    timer = randomUUID();
  online = false;
  await store.enqueue(visit.id, {
    kind: 'timer_event',
    action: 'start',
    instant: t0,
    timerId: timer,
  });
  assert.equal((await store.snapshot())?.truckStock?.[0].catalogItemId, part);
  await store.enqueue(visit.id, { kind: 'deduct_stock', locationId: truck, catalogItemId: part, quantity: '2' });
  await store.enqueue(visit.id, { kind: 'add_note', body: 'Flushed the valve.', assetIds: [],
    captions: [{ assetId: 'local:' + hash, text: 'Valve replaced' }] }, [
    picture,
  ]);
  await store.enqueue(
    visit.id,
    {
      kind: 'save_checklist',
      instanceId: f.checklist,
      expectedRevision: 1,
      answers: [
        { questionId: f.question, value: 'Clean' },
        { questionId: f.photoQuestion, value: ['local:' + hash] },
      ],
    },
    [picture]
  );
  assert.equal(await store.cacheUsage(), bytes.length);
  assert.equal((await spool.keys()).length, 1);
  await store.enqueue(visit.id, {
    kind: 'timer_event',
    action: 'stop',
    instant: t1,
    timerId: timer,
  });
  await store.enqueue(visit.id, { kind: 'complete_visit', acceptWarnings: false });
  await assert.rejects(
    store.enqueue(f.changed.id, { kind: 'add_note', body: 'Over budget', assetIds: [] }, [
      { ...picture, hash: '0'.repeat(64), size: 500000000 },
    ]),
    /cache limit/
  );
  const collectionKey = randomUUID();
  const invoice = randomUUID(),
    collect = () =>
      http<{ status: string; id: string }>('/v1/field/visits/' + visit.id + '/card-present', {
        deviceId: snapshot.deviceId,
        invoiceId: invoice,
        commandId: collectionKey,
      });
  assert.throws(() => onlineOnly(() => online, collect), /internet connection/);
  assert.equal(
    (
      await fixture.query('SELECT count(*)::int n FROM terminal_sim_intents WHERE tenant_id=$1', [
        tenant,
      ])
    ).rows[0].n,
    0
  );
  const interrupted = await store.enqueue(f.changed.id, {
    kind: 'add_note',
    body: 'Verify moved assignment',
    assetIds: [],
  });
  await fixture.query('UPDATE schedule_items SET version=version+1 WHERE tenant_id=$1 AND id=$2', [
    tenant,
    f.changed.item,
  ]);
  sqlite!.close();
  store = await openStore();
  assert.equal(await store.installKey(), installKey);
  assert.equal((await store.queue()).length, 7);
  assert.equal((await readFile(join(dir, hash))).length, bytes.length);
  online = true;
  let lostNote = true;
  let stockCommand: Parameters<OfflineTransport['send']>[0] | undefined;
  const remote: OfflineTransport = {
    upload: async (v, p, file, key) => {
      const res = await fetch(origin + '/v1/field-records/visit/' + v + '/assets?purpose=' + p, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-command-id': key,
          'x-field-filename': encodeURIComponent(file.name),
          'x-field-mime': file.mimeType,
          authorization: 'Bearer ' + token,
        },
        body: await readFile(join(dir, file.hash)),
      });
      const data = (await res.json()) as { id: string; error?: { message: string } };
      assert.equal(res.status, 201, JSON.stringify(data));
      return data.id;
    },
    send: async (cmd) => {
      const ack = await http<FieldAck>('/v1/field/sync', cmd);
      if (cmd.body.kind === 'deduct_stock') stockCommand = cmd;
      if (lostNote && cmd.body.kind === 'add_note' && cmd.visitId === visit.id) {
        lostNote = false;
        throw new Error('Connection dropped after commit');
      }
      return ack;
    },
  };
  await store.sync(remote, () => online, true);
  const partial = await store.queue();
  assert.equal(
    partial.find((o) => o.visitId === visit.id && o.kind === 'add_note')?.status,
    'retry',
    JSON.stringify(partial.map((o) => [o.kind, o.status, o.error]))
  );
  assert.equal(partial.find((o) => o.id === interrupted)?.status, 'conflict');
  const liveComplete = () =>
    http<FieldAck>('/v1/field/sync', {
      operationId: randomUUID(),
      deviceId: snapshot.deviceId,
      visitId: visit.id,
      baseVersion: visit.version,
      body: { kind: 'complete_visit', acceptWarnings: true },
    });
  await assert.rejects(
    liveComplete,
    (e: unknown) => e instanceof SyncIssue && e.code === 'CONFLICT' && /timer/i.test(e.message),
    'An open visit timer should prevent a second device from closing the job.'
  );
  assert.equal(
    (
      await fixture.query('SELECT completed_at FROM visits WHERE tenant_id=$1 AND id=$2', [
        tenant,
        visit.id,
      ])
    ).rows[0].completed_at,
    null
  );
  await store.sync(remote, () => online, true);
  const result = await store.queue();
  assert(
    result.filter((o) => o.visitId === visit.id).every((o) => o.status === 'done'),
    JSON.stringify(result.map((o) => [o.kind, o.status, o.error]))
  );
  assert.equal(await store.cacheUsage(), 0);
  assert.equal((await spool.keys()).length, 0);
  assert.ok(stockCommand);
  await http<FieldAck>('/v1/field/sync', stockCommand);
  assert.deepEqual(
    (
      await fixture.query(
        "SELECT quantity_delta::int AS quantity FROM inventory_movements WHERE tenant_id=$1 AND visit_id=$2 AND catalog_item_id=$3 AND kind='deduct'",
        [tenant, visit.id, part],
      )
    ).rows,
    [{ quantity: -2 }],
  );
  const refreshed = await fresh();
  assert.equal(Number(refreshed.truckStock?.[0].quantityOnHand), 2);
  const finished = refreshed.visits.find((row) => row.id === visit.id)!;
  assert.equal(finished.completed, true);
  assert.equal(finished.allowComplete, false);
  assert.equal(finished.notes?.[0].body,'Flushed the valve.');
  const marked = finished.notes?.[0].assets[0];
  assert.ok(marked);
  const annotation = await fixture.query(
    'SELECT drawing FROM media_annotations WHERE tenant_id=$1 AND rendered_asset_id=$2',
    [tenant, marked.id],
  );
  assert.equal(annotation.rows[0].drawing[0].text, 'Valve replaced');
  const attachment=finished.checklists[0].questions.find(q=>q.id===f.photoQuestion)!.assets[0];
  assert.equal(attachment.name,'valve.jpg');
  await store.saveSnapshot(refreshed);
  const thumb=await http<{uri:string}>('/v1/field-records/visit/'+finished.id+'/assets/'+attachment.id+'/preview?size=offline');
  assert.equal((Buffer.from(thumb.uri.split(',')[1],'base64')).subarray(0,2).toString('hex'),'ffd8');
  assert.equal(await store.cachePreview(finished.id,attachment.id,thumb.uri),true);
  const offlineStore=await openStore();
  assert.equal((await offlineStore.previewUris(finished.id))[attachment.id],thumb.uri);
  assert.equal((await offlineStore.snapshot())?.visits.find(v=>v.id===finished.id)?.notes?.[0].body,'Flushed the valve.');

  await assert.rejects(
    () =>
      http('/v1/field/sync', {
        operationId: randomUUID(),
        deviceId: snapshot.deviceId,
        visitId: finished.id,
        baseVersion: finished.version,
        body: { kind: 'add_note', body: 'Post-completion offline capture', assetIds: [] },
      }),
    (error: unknown) => error instanceof SyncIssue && error.code === 'CONFLICT',
    'A closed field capture session cannot accept new offline work.'
  );
  await store.saveSnapshot(refreshed);
  await store.rebase(interrupted);
  await store.sync(remote, () => online, true);
  assert.equal(
    (
      await fixture.query(
        "SELECT count(*)::int n FROM field_notes WHERE tenant_id=$1 AND body='Flushed the valve.'",
        [tenant]
      )
    ).rows[0].n,
    1
  );
  assert.equal(
    (
      await fixture.query(
        'SELECT count(*)::int n FROM checklist_photos WHERE tenant_id=$1 AND instance_id=$2',
        [tenant, f.checklist]
      )
    ).rows[0].n,
    1
  );
  assert.equal(
    (
      await fixture.query(
        'SELECT frozen_hourly_minor::int rate FROM time_entries WHERE tenant_id=$1 AND id=$2',
        [tenant, timer]
      )
    ).rows[0]?.rate,
    2400
  );
  assert(
    (
      await fixture.query('SELECT completed_at FROM visits WHERE tenant_id=$1 AND id=$2', [
        tenant,
        visit.id,
      ])
    ).rows[0].completed_at
  );
  assert.equal(
    (
      await fixture.query('SELECT count(*)::int n FROM field_sync_receipts WHERE tenant_id=$1', [
        tenant,
      ])
    ).rows[0].n,
    7
  );
  const merchant = {
    id: randomUUID(),
    tenantId: tenant,
    provider: 'stripe_connect',
    merchantRef: 'acct_field_e2e06',
    credentialRef: 'simulator:field',
    country: 'US',
  };
  const { locationRef } = simulatorTerminalReferences(merchant);
  await fixture.query(
    'INSERT INTO payment_gateways(id,tenant_id,provider,country,credential_ref,merchant_ref,enabled) VALUES($1,$2,$3,$4,$5,$6,true)',
    [
      merchant.id,
      tenant,
      merchant.provider,
      merchant.country,
      merchant.credentialRef,
      merchant.merchantRef,
    ]
  );
  await fixture.query(
    "INSERT INTO field_terminal_devices(tenant_id,device_id,gateway_id,location_ref,mode,model,os_version,nfc,approved) VALUES($1,$2,$3,$4,'tap','iPhone 15','18.0',true,true)",
    [tenant, snapshot.deviceId, merchant.id, locationRef]
  );
  await fixture.query(
    "INSERT INTO invoices(id,tenant_id,number,client_id,property_id,state,currency,issued_on,subtotal_minor) VALUES($1,$2,'FW-E2E06',$3,$4,'issued','USD',current_date,2500)",
    [invoice, tenant, f.client, f.property]
  );
  await fixture.query(
    "INSERT INTO invoice_sources(tenant_id,invoice_id,job_id,tax_fingerprint) VALUES($1,$2,$3,'local')",
    [tenant, invoice, f.job]
  );
  const list = await http<{ eligible: boolean; invoices: { id: string }[] }>(
    '/v1/field/visits/' + visit.id + '/collectible-invoices?deviceId=' + snapshot.deviceId
  );
  assert(list.eligible && list.invoices.some((i) => i.id === invoice));
  const paid = await onlineOnly(() => online, collect);
  assert.equal(paid.status, 'succeeded');
  assert.equal((await onlineOnly(() => online, collect)).id, paid.id);
  const applied = await fixture.query(
    'SELECT amount_minor::int FROM payment_allocations WHERE tenant_id=$1 AND invoice_id=$2',
    [tenant, invoice]
  );
  assert.deepEqual(applied.rows, [{ amount_minor: 2500 }]);
  assert.equal(
    (
      await fixture.query('SELECT state FROM invoices WHERE tenant_id=$1 AND id=$2', [
        tenant,
        invoice,
      ])
    ).rows[0].state,
    'paid'
  );
  assert.equal(
    (
      await fixture.query('SELECT count(*)::int n FROM terminal_sim_intents WHERE tenant_id=$1', [
        tenant,
      ])
    ).rows[0].n,
    1
  );
  await t.test(
    'an assigned pre-upgrade running visit clock can stop after completion and cannot start new work',
    async () => {
      const timerId = randomUUID(),
        initial = (await fresh()).visits.find((row) => row.id === f.changed.id)!;
      const startInstant = new Date(Date.now() - 1000).toISOString();
      await http<FieldAck>('/v1/field/sync', {
        operationId: randomUUID(),
        deviceId: snapshot.deviceId,
        visitId: initial.id,
        baseVersion: initial.version,
        body: { kind: 'timer_event', action: 'start', timerId, instant: startInstant },
      });
      await store.saveSnapshot(await fresh());
      const op = await store.enqueue(initial.id, {
        kind: 'timer_event',
        action: 'stop',
        timerId,
        instant: new Date().toISOString(),
      });
      // Restore a pre-upgrade inconsistency; the current completion command correctly refuses this state.
      await fixture.query(
        "UPDATE schedule_items SET state='completed',version=version+1 WHERE tenant_id=$1 AND id=$2",
        [tenant, f.changed.item]
      );
      await fixture.query(
        'UPDATE visits SET completed_at=now(),completed_by=$3 WHERE tenant_id=$1 AND id=$2',
        [tenant, initial.id, f.member]
      );
      await store.sync(remote, () => online, true);
      assert.equal((await store.queue()).find((x) => x.id === op)?.status, 'conflict');
      const updated = await fresh();
      const row = updated.visits.find((x) => x.id === initial.id)!;
      assert.equal(row.activeTimerId, timerId);
      assert.equal(row.allowTimer, true);
      assert.equal(row.allowComplete, false);
      const newWork = (action: 'start' | 'stop') =>
        http('/v1/field/sync', {
          deviceId: snapshot.deviceId,
          operationId: randomUUID(),
          visitId: row.id,
          baseVersion: row.version,
          body: {
            kind: 'timer_event',
            action,
            timerId: randomUUID(),
            instant: new Date().toISOString(),
          },
        });
      await assert.rejects(
        () => newWork('start'),
        (e) => e instanceof SyncIssue && e.code === 'CONFLICT'
      );
      await assert.rejects(
        () => newWork('stop'),
        (e) => e instanceof SyncIssue && ['CONFLICT', 'NOT_FOUND'].includes(e.code)
      );
      await store.saveSnapshot(updated);
      await store.rebase(op);
      await store.sync(remote, () => online, true);
      assert.equal((await store.queue()).at(-1)?.status, 'done');
      const ended = (await fresh()).visits.find((x) => x.id === initial.id)!;
      assert.equal(ended.activeTimerId, null);
      assert.equal(ended.allowTimer, false);
      assert.equal(ended.completed, true);
    }
  );
  await t.test(
    'real reassignment fences queued photo notes and completion while other visits replay',
    async () => {
      async function technician() {
        const member = randomUUID(),
          identityId = randomUUID(),
          email = member + '@example.test';
        await fixture.query(
          'INSERT INTO identities(id,email,password_hash) SELECT $1,$2,password_hash FROM identities WHERE id=$3',
          [identityId, email, identity],
        );
        await fixture.query(
          "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Crew','field_crew','active')",
          [tenant, member, identityId],
        );
        const sign = await http<{ accessToken: string }>('/v1/session/login', {
          tenantId: tenant,
          email,
          password,
        });
        return { member, token: sign.accessToken };
      }
      const first = await technician(),
        second = await technician(),
        route = await seedFieldDay(fixture, tenant);
      const assign = async (itemId: string, expectedVersion: number, memberId: string) => {
        const result = await http<{ data?: { assignWorkers: { version: number } }; errors?: unknown }>(
          '/api/graphql/2026-11-01',
          {
            query: 'mutation($i:DispatchAssignInput!){assignWorkers(input:$i){version}}',
            variables: { i: { commandId: randomUUID(), itemId, expectedVersion, memberIds: [memberId] } },
          },
        );
        assert.equal(result.errors, undefined, JSON.stringify(result));
        return result.data!.assignWorkers.version;
      };
      const revision = await assign(route.today.item, 1, first.member);
      await assign(route.changed.item, 1, first.member);
      sqlite.close();
      store = await openStore(join(dir, 'crew.sqlite'));
      const install = await store.installKey(),
        nextInstall = randomUUID();
      const load = (person: typeof first, key: string) =>
        http<FieldSnapshot>(
          '/v1/field/snapshot',
          { installKey: key, platform: 'android', locale: 'es' },
          person.token,
        );
      await fixture.query('UPDATE inventory_locations SET member_id=$3 WHERE tenant_id=$1 AND id=$2', [
        tenant, truck, first.member,
      ]);
      const initial = await load(first, install);
      assert.deepEqual(initial.truckStock?.map(level => level.locationId), [truck]);
      assert.deepEqual((await load(second, nextInstall)).truckStock, []);
      const a = initial.visits.find((v) => v.id === route.today.id)!,
        b = initial.visits.find((v) => v.id === route.changed.id)!;
      assert.ok(a.allowNotes && a.allowComplete && b.allowNotes);
      const alreadyUploaded = await fetch(
        origin + '/v1/field-records/visit/' + a.id + '/assets?purpose=note',
        {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + first.token,
            'content-type': 'application/octet-stream',
            'x-command-id': randomUUID(),
            'x-field-mime': picture.mimeType,
            'x-field-filename': picture.name,
          },
          body: bytes,
        },
      );
      assert.equal(alreadyUploaded.status, 201);
      const original = (await alreadyUploaded.json()).id;
      await http(
        '/v1/field/sync',
        {
          deviceId: initial.deviceId,
          operationId: randomUUID(),
          visitId: a.id,
          baseVersion: a.version,
          body: { kind: 'add_note', body: 'Existing authorized note', assetIds: [original] },
        },
        first.token,
      );
      const previewPath = '/v1/field-records/visit/' + a.id + '/assets/' + original + '/preview?size=offline';
      const preview = await http<{ uri: string }>(previewPath, undefined, first.token);
      await store.saveSnapshot(await load(first, install));
      assert.equal(await store.cachePreview(a.id, original, preview.uri), true);
      const rejected = await store.enqueue(
        a.id,
        { kind: 'add_note', body: 'Photo before transfer', assetIds: [] },
        [picture],
      );
      const closing = await store.enqueue(a.id, { kind: 'complete_visit', acceptWarnings: true });
      const unaffected = await store.enqueue(b.id, {
        kind: 'add_note',
        body: 'Second stop completed',
        assetIds: [],
      });
      const partUsed = await store.enqueue(b.id, {
        kind: 'deduct_stock', locationId: truck, catalogItemId: part, quantity: '1',
      });
      await assign(route.today.item, revision, second.member);
      const before = await load(first, install);
      await store.saveSnapshot(before);
      assert.deepEqual(
        before.visits.map((v) => v.id),
        [b.id],
      );
      assert.deepEqual(await store.previewUris(a.id), {});
      await assert.rejects(
        http(previewPath, undefined, first.token),
        (e: unknown) => e instanceof SyncIssue && e.code === 'FORBIDDEN',
      );
      const rpc: OfflineTransport = {
        upload: async (visit, purpose, asset, commandId) => {
          const res = await fetch(
            origin + '/v1/field-records/visit/' + visit + '/assets?purpose=' + purpose,
            {
              method: 'POST',
              headers: {
                authorization: 'Bearer ' + first.token,
                'content-type': 'application/octet-stream',
                'x-command-id': commandId,
                'x-field-mime': asset.mimeType,
                'x-field-filename': asset.name,
              },
              body: await readFile(join(dir, asset.hash)),
            },
          );
          const out = await res.json();
          if (!res.ok) throw new SyncIssue(out.error.code, out.error.message);
          return out.id;
        },
        send: (cmd) => http<FieldAck>('/v1/field/sync', cmd, first.token),
      };
      await store.sync(rpc, () => true, true);
      const state = async (id: string) => (await store.queue()).find((o) => o.id === id)!.status;
      assert.equal(await state(rejected), 'conflict');
      assert.equal(await state(closing), 'pending');
      assert.equal(await state(unaffected), 'done');
      assert.equal(await state(partUsed), 'done');
      assert.equal(Number((await load(first, install)).truckStock?.[0].quantityOnHand), 1);
      await assert.rejects(store.rebase(rejected), /no longer assigned/);
      assert.equal(await store.cacheUsage(), bytes.length);
      assert.equal(
        (
          await fixture.query(
            'SELECT count(*)::int n FROM field_asset_uploads WHERE tenant_id=$1 AND parent_id=$2 AND author_id=$3',
            [tenant, a.id, first.member],
          )
        ).rows[0].n,
        1,
        'Only the authorized attachment uploaded before reassignment exists',
      );
      await store.discardConflict(rejected);
      await store.sync(rpc, () => true, true);
      assert.equal(await state(closing), 'conflict');
      await assert.rejects(store.rebase(closing), /no longer assigned/);
      await store.discardConflict(closing);
      assert.equal(await store.cacheUsage(), 0);
      const nowBelongs = (await load(second, nextInstall)).visits.find((v) => v.id === a.id)!;
      assert.ok(nowBelongs && !nowBelongs.completed);
      assert.ok(!nowBelongs.notes?.some((n) => n.body === 'Photo before transfer'));
      assert.equal(
        (await load(first, install)).visits[0].notes?.filter((n) => n.body === 'Second stop completed')
          .length,
        1,
      );
    },
  );

});
