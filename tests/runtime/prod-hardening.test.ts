import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID as id } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test, type TestContext } from 'node:test';
import { Pool } from 'pg';
import { objectStorage } from '../../packages/connectors/src/object-storage.ts';
import { phoneOrigin, providerPath, signPhone } from '../../packages/connectors/src/telephony.ts';
import { FieldDayStore } from '../../packages/domains/src/field-sync-store.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { offloadMedia } from '../../packages/domains/src/media-storage.ts';
import { exchangeHubLink, requestHubLogin } from '../../packages/domains/src/client-hub.ts';
import { drainSimulatedSettlement } from '../../packages/domains/src/processor-settlement.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';
import { activeWorkerTenants } from '../../services/worker/src/delivery.ts';
import { seedFieldDay } from '../../apps/mobile/tests/seed-field-day.ts';

const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const bytes = Buffer.from('field photo');
const upload = () => ({
  bytes: (async function* () {
    yield bytes;
  })(),
  size: bytes.length,
  sha256: digest(bytes)
});

test('S3 signs PUT, GET and DELETE against fixed SigV4 vectors', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-06T12:00:00Z') });
  const store = objectStorage('s3', {
    FSM_STORAGE_ENDPOINT: 'https://storage.example.test',
    FSM_STORAGE_BUCKET: 'bucket',
    FSM_STORAGE_REGION: 'auto',
    FSM_STORAGE_ACCESS_KEY_ID: 'example-id',
    FSM_STORAGE_SECRET_ACCESS_KEY: 'example-secret'
  });
  const signatures: Record<string, string> = {
    PUT: '566275c5ef34dec024cfcf676f64c147cb02061fcb28bf8ecbd11ddd4a35d8a1',
    GET: '5834927cfe6703f9d1710d7fcc13756b1791dbb18bcc83d992a0a5b7fa88b656',
    DELETE: 'bc582caca2560e2264d03c451bea7054a326caf38a39ed65022150c4d0f840fd'
  };
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    const method = options.method!,
      headers = new Headers(options.headers);
    assert.equal(url.href, 'https://storage.example.test/bucket/folder/note%20%21.txt');
    assert.equal(
      headers.get('authorization'),
      'AWS4-HMAC-SHA256 Credential=example-id/20261206/auto/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=' +
        signatures[method]
    );
    if (method === 'PUT')
      assert.deepEqual(Buffer.from(await new Response(options.body).arrayBuffer()), bytes);
    delete signatures[method];
    return new Response(method === 'GET' ? bytes : null);
  });
  await store.put('folder/note !.txt', upload());
  assert.deepEqual(await store.get('folder/note !.txt'), bytes);
  await store.delete('folder/note !.txt');
  assert.deepEqual(signatures, {});
});

test('simulator verifies uploads, reads ranges across instances, and deletes idempotently', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fsm-store-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = () => objectStorage('simulator', { FSM_STORAGE_DIRECTORY: dir });
  await store().put('photo', upload());
  await assert.rejects(store().put('photo', { ...upload(), sha256: '0'.repeat(64) }), /digest/);
  assert.deepEqual(await store().get('photo'), bytes);
  assert.deepEqual(await store().get('photo', { start: 1, end: 4 }), bytes.subarray(1, 5));
  await store().delete('photo');
  await store().delete('photo');
  await assert.rejects(store().get('photo'), { code: 'ENOENT' });
});

test('a refresh preserves private note and camera drafts and offline sign-out wipes queued customer data', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const files = new Set<string>();
  const store = new FieldDayStore(
    {
      async exec(s) {
        db.exec(s);
      },
      async run(s, ...args) {
        db.prepare(s).run(...args);
      },
      async all<T>(s: string, ...args: (string | number | null)[]) {
        return db.prepare(s).all(...args) as T[];
      }
    },
    {
      async keys() {
        return [...files];
      },
      async remove(hash) {
        files.delete(hash);
      },
      async store(p) {
        files.add(p.hash);
      }
    },
    id,
    () => new Date('2026-12-06T12:00:00Z')
  );
  await store.open();
  const visit = {
    id: id(),
    jobId: id(),
    title: 'Call',
    clientName: 'Private client',
    address: 'Private address',
    instructions: '',
    version: 1,
    startsAt: null,
    endsAt: null,
    localDay: '2026-12-06',
    timezone: 'UTC',
    routePosition: null,
    completed: false,
    allowNotes: true,
    allowTimer: false,
    activeTimerId: null,
    allowComplete: true,
    checklists: []
  };
  const snap = {
    tenantId: id(),
    memberId: id(),
    deviceId: id(),
    localDay: visit.localDay,
    timezone: 'UTC',
    asOf: '2026-12-06T12:00:00Z',
    visits: [visit]
  };
  await store.saveSnapshot(snap);
  await store.enqueue(visit.id, { kind: 'add_note', body: 'Queued note', assetIds: [] });
  const photo = { hash: 'c'.repeat(64), size: 12, name: 'private.jpg', mimeType: 'image/jpeg' };
  await store.saveDraft(visit.id, 'Private draft', photo);
  await store.saveSnapshot({ ...snap, visits: [] });
  assert.deepEqual(await store.draft(visit.id), { body: 'Private draft', files: [photo] });
  await store.signOut();
  assert.deepEqual(await store.queue(), []);
  assert.equal(await store.snapshot(), null);
  assert.equal(files.size, 0);
  assert.deepEqual(await store.draft(visit.id), { body: '', files: [] });
  await assert.rejects(store.saveSnapshot(snap), { code: 'UNAUTHENTICATED' });
});

test('web and native sign-out erase the session before an unavailable revoke resolves', () => {
  // Load the real Expo transport with only OS-bound dependencies substituted.
  // A fresh process keeps storage and module hooks isolated from the HTTP suites.
  for (const platform of ['web', 'ios']) {
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import assert from 'node:assert/strict';
      import {registerHooks} from 'node:module';
      const values=new Map(), erased=[];
      const storage={getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k)};
      Object.assign(globalThis,{__DEV__:true, erased});
      for(const name of ['localStorage','sessionStorage','vault'])Object.defineProperty(globalThis,name,{value:storage,configurable:true});
      const modules={
        'react-native':'export const Platform={OS:'+JSON.stringify('${platform}')+'}',
        'expo-secure-store':'export const getItemAsync=vault.getItem,setItemAsync=vault.setItem,deleteItemAsync=vault.removeItem',
        './locale':'export const t=x=>x,translateError=x=>x',
        '../../../packages/domains/src/field-sync-store':'export class SyncIssue extends Error {}',
        './upload':'export const pickAndSend=()=>{}',
        './vehicle/driver':'export const clearVehicle=async()=>erased.push("vehicle")',
        './field/location-driver':'export const forgetLocation=async()=>erased.push("location")',
        './field/local':'export const fieldStorage=async()=>({store:{unsyncedCount:async()=>0}});export const eraseFieldStorage=async v=>erased.push("field:"+v.memberId)',
        './payment-intents':'export const pendingPaymentCount=async()=>0;export const erasePaymentIntents=async v=>erased.push("receipts:"+v.memberId)'
      };
      registerHooks({resolve(s,c,next){return Object.hasOwn(modules,s)?
        {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(modules[s])}:next(s,c);}});
      const transport=await import('./apps/mobile/src/transport.ts');
      let finishRevoke,headers;
      globalThis.fetch=async function(path, opts){
        if(path.endsWith('/logout')){headers=opts.headers;return new Promise(done=>finishRevoke=done);}
        if(path.endsWith('/login'))return Response.json({accessToken:'test-token',viewer:{memberId:'worker',tenantId:'firm'},expiresAt:'2099-01-01'});
        throw new TypeError('offline');
      };
      await transport.login('firm','staff@example.test','test');
      await transport.logout();
      assert.deepEqual(erased.sort(),['field:worker','location','receipts:worker','vehicle']);
      assert.equal(await transport.restore(),null);
      assert.ok(!values.has('com.fieldwork.fsm.access.viewer') && !values.has('com.fieldwork.fsm.access'));
      assert.equal(headers.authorization,'${platform}'==='ios'?'Bearer test-token':undefined);
      finishRevoke(new Response(null,{status:204}));
    `
      ],
      { encoding: 'utf8', timeout: 10000 }
    );
    assert.equal(result.status, 0, result.stderr || String(result.error));
  }
});

describe('production controls through the runtime roles and HTTP API', () => {
  const tenant = id(),
    owner = id(),
    gateway = id(),
    source = '192.0.2.77';
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  const app = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
  const identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const worker = new Pool({
    connectionString: process.env.FSM_TEST_DATABASE_URL,
    options: '-c role=fsm_worker_runtime'
  });
  let api: Awaited<ReturnType<typeof buildServer>>, origin: string, token: string, otherToken: string;
  let field: Awaited<ReturnType<typeof seedFieldDay>>;
  const post = (url: string, payload: Record<string, unknown>, bearer?: string, ip = source) =>
    api.inject({
      method: 'POST',
      url,
      payload,
      remoteAddress: ip,
      headers: bearer ? { authorization: 'Bearer ' + bearer } : {}
    });
  async function full(kind: string, subject: string, count: number) {
    await admin.query(
      `INSERT INTO fsm_api_guard.buckets(kind,key_digest,admitted,capacity)
      VALUES($1,$2,array_fill(clock_timestamp(),ARRAY[$3::int]),0)
      ON CONFLICT(kind,key_digest) DO UPDATE SET admitted=excluded.admitted,capacity=0,updated_at=clock_timestamp()`,
      [kind, digest(subject), count]
    );
  }
  before(async () => {
    await admin.query(
      "INSERT INTO tenants(id,display_name,currency,country) VALUES($1,'Production checks','USD','US')",
      [tenant]
    );
    await admin.query(
      `INSERT INTO subscriptions(tenant_id,plan,state,included_seats,commitment,valid_during,regular_monthly_equivalent)
      VALUES($1,'Plus','paid',15,'month_to_month',tstzrange(now()-interval '1 day',NULL),9900)`,
      [tenant]
    );
    api = await buildServer({ appPool: app, identityPool: identity });
    origin = await api.listen({ host: '127.0.0.1', port: 0 });
    for (const member of [owner, id()]) {
      const ident = id(),
        email = ident + '@example.test',
        password = id();
      await admin.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
        ident,
        email,
        await hashPassword(password)
      ]);
      await admin.query(
        "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Staff',$4,'active')",
        [tenant, member, ident, member === owner ? 'owner' : 'admin']
      );
      const login = await post('/v1/session/login', { tenantId: tenant, email, password });
      assert.equal(login.statusCode, 200, login.body);
      if (member === owner) token = login.json().accessToken;
      else otherToken = login.json().accessToken;
    }
    field = await seedFieldDay(admin, tenant);
    await admin.query(
      `INSERT INTO payment_gateways(tenant_id,id,provider,country,merchant_ref,credential_ref,enabled)
      VALUES($1,$2,'stripe_connect','US',$3,'simulator:wallet',true)`,
      [tenant, gateway, 'acct_' + id()]
    );
  });
  after(async () => {
    await api?.close();
    await Promise.all([admin.end(), app.end(), identity.end(), worker.end()]);
  });

  async function useStorage(t: TestContext) {
    const dir = await mkdtemp(join(tmpdir(), 'fsm-offload-'));
    const previous = {
      mode: process.env.FSM_STORAGE_MODE,
      dir: process.env.FSM_STORAGE_DIRECTORY,
      limit: process.env.FSM_MAX_TOTAL_STORAGE_BYTES
    };
    t.after(async () => {
      for (const [key, value] of [
        ['FSM_STORAGE_MODE', previous.mode],
        ['FSM_STORAGE_DIRECTORY', previous.dir],
        ['FSM_MAX_TOTAL_STORAGE_BYTES', previous.limit]
      ]) {
        if (value === undefined) delete process.env[key!];
        else process.env[key!] = value;
      }
      await rm(dir, { recursive: true, force: true });
    });
    process.env.FSM_STORAGE_MODE = 'simulator';
    process.env.FSM_STORAGE_DIRECTORY = dir;
  }

  test('field uploads reserve quota atomically and remain readable after the worker removes the staged bytes', async (t) => {
    await useStorage(t);
    const content = Buffer.concat([Buffer.alloc(1048576, 0x61), Buffer.from('end')]);
    t.after(() =>
      admin.query('UPDATE tenants SET storage_quota_bytes=5368709120 WHERE id=$1', [tenant]).then(() => {})
    );
    await admin.query(
      'UPDATE tenants SET storage_quota_bytes=coalesce((SELECT used_bytes FROM tenant_storage_usage WHERE tenant_id=$1),0)+$2 WHERE id=$1',
      [tenant, content.length]
    );
    const url = '/v1/field-records/visit/' + field.today.id + '/assets';
    const put = (target = url) =>
      api.inject({
        method: 'POST',
        url: target,
        headers: {
          authorization: 'Bearer ' + token,
          'content-type': 'application/octet-stream',
          'x-command-id': id(),
          'x-field-filename': 'field.txt',
          'x-field-mime': 'text/plain'
        },
        payload: content
      });
    const results = await Promise.all([put(), put()]);
    assert.deepEqual(
      results.map((r) => r.statusCode).sort(),
      [201, 413],
      results.map((r) => r.body).join(' ')
    );
    assert.equal(results.find((r) => r.statusCode === 413)!.json().error.code, 'STORAGE_QUOTA_EXCEEDED');
    const asset = results.find((r) => r.statusCode === 201)!.json().id;
    const read = async () => {
      const r = await api.inject({
        method: 'GET',
        url: url + '/' + asset,
        headers: { authorization: 'Bearer ' + token }
      });
      assert.equal(r.statusCode, 200, r.body);
      assert.deepEqual(r.rawPayload, content);
    };
    await read();
    assert.equal(await offloadMedia(worker, tenant), true);
    assert.equal(
      (
        await admin.query('SELECT FROM field_asset_chunks WHERE tenant_id=$1 AND asset_id=$2', [
          tenant,
          asset
        ])
      ).rowCount,
      0
    );
    await read();
    const library = await put('/v1/media-library/clients/' + field.client + '/assets');
    assert.equal(library.statusCode, 413, library.body);
    process.env.FSM_MAX_TOTAL_STORAGE_BYTES = '0';
    await admin.query('UPDATE tenants SET storage_quota_bytes=5368709120 WHERE id=$1', [tenant]);
    assert.equal((await put()).statusCode, 413);
  });

  test('the global ceiling counts storage from other tenants and rejects only the excess reservation', async () => {
    const db = await admin.connect();
    const other = id();
    try {
      await db.query('BEGIN');
      await db.query('SELECT singleton FROM fsm_api_guard.storage_gate FOR UPDATE');
      const { rows } = await db.query(
        'SELECT (coalesce(sum(used_bytes),0)+7)::text cap FROM tenant_storage_usage'
      );
      await db.query("SELECT set_config('fsm.max_total_storage_bytes',$1,true)", [rows[0].cap]);
      await db.query(
        "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Second office','US','USD')",
        [other]
      );
      await db.query('SET LOCAL ROLE fsm_app_runtime');
      const add = async (office: string, size: number) => {
        await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [office]);
        return db.query(
          `INSERT INTO media_assets(tenant_id,storage_key,byte_length,mime_type,display_name,sha256,scan_state)
          VALUES($1,$2,$3,'text/plain','proof',digest('proof','sha256'),'ready')`,
          [office, id(), size]
        );
      };
      await add(tenant, 5);
      await db.query('SAVEPOINT reservation');
      await assert.rejects(add(other, 3), { code: 'QU001' });
      await db.query('ROLLBACK TO reservation');
      await add(other, 2);
      assert.deepEqual((await db.query('SELECT used_bytes FROM tenant_storage_usage')).rows, [
        { used_bytes: '2' }
      ]);
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
  });

  test('discovery sees a newly opened tenant and removes it on closure; application logins cannot enumerate', async () => {
    const newcomer = id();
    assert.ok(!(await activeWorkerTenants(worker)).has(newcomer));
    await admin.query(
      "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'New office','US','USD')",
      [newcomer]
    );
    assert.ok((await activeWorkerTenants(worker)).has(newcomer));
    await admin.query("UPDATE tenants SET access_state='closed' WHERE id=$1", [newcomer]);
    assert.ok(!(await activeWorkerTenants(worker)).has(newcomer));
    await assert.rejects(activeWorkerTenants(app), { code: '42501' });
  });

  test('authenticated SMS webhook caps a sender before the tenant and still accepts opt-outs', async () => {
    const number = '+1' + String(parseInt(id().slice(0, 8), 16)).padStart(10, '2'),
      caller = '+12025550141';
    const line = id();
    await admin.query(
      `INSERT INTO phone_numbers(tenant_id,id,e164,provider,provider_number_id,country,registration_state,inbound_target,provisioned_for)
      VALUES($1,$2,$3,'simulated_twilio',$2::uuid::text,'US','verified','disabled','human')`,
      [tenant, line, number]
    );
    const secret = (
      await admin.query('INSERT INTO comms_simulator_keys(tenant_id) VALUES($1) RETURNING secret', [tenant])
    ).rows[0].secret;
    const path = providerPath(tenant, 'sms');
    const incoming = (from: string, body: string) => {
      const data = new URLSearchParams({
        To: number,
        From: from,
        Body: body,
        MessageSid: 'SM' + id().replaceAll('-', '')
      });
      return api.inject({
        method: 'POST',
        url: path,
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-fsm-telephony-signature': signPhone(secret, phoneOrigin() + path, data, 'simulator')
        },
        payload: data.toString()
      });
    };
    await full('sms_sender', tenant + '/' + caller, 24);
    assert.equal((await incoming(caller, 'Hello')).statusCode, 429);
    assert.equal((await incoming('+12025550142', 'Hello')).statusCode, 200);
    await full('sms_tenant', tenant, 240);
    assert.equal((await incoming('+12025550143', 'Hello')).statusCode, 429);
    assert.equal((await incoming(caller, 'STOP')).statusCode, 200);
  });

  test('booking caps protect new submissions; intake photos and committed receipts survive offload', async (t) => {
    await useStorage(t);
    const form = id(),
      question = id(),
      png =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNgYPgPAAEDAQBdlO9aAAAAAElFTkSuQmCC';
    await admin.query(
      "INSERT INTO booking_forms(tenant_id,id,name,slug,booking_type,status,timezone) VALUES($1,$2,'Request','request','request','published','UTC')",
      [tenant, form]
    );
    await admin.query(
      'INSERT INTO booking_form_versions(tenant_id,form_id,version,definition) VALUES($1,$2,1,$3)',
      [
        tenant,
        form,
        {
          bookingType: 'request',
          pages: [{ heading: 'Job', questions: [{ id: question, kind: 'images', label: 'Photo' }] }],
          services: []
        }
      ]
    );
    const link = (
      await admin.query('INSERT INTO intake_links(tenant_id,form_id) VALUES($1,$2) RETURNING public_token', [
        tenant,
        form
      ])
    ).rows[0].public_token;
    const url = '/public/forms/' + link + '/requests',
      body = {
        submissionKey: id(),
        version: 1,
        name: 'Test',
        email: 'test@example.test',
        photos: [{ questionId: question, name: 'site.png', mimeType: 'image/png', base64: png }],
        summary: 'Service request',
        address: { country: 'US', line: '1 Maple', city: 'Sample', latitude: 0, longitude: 0 },
        answers: {}
      };
    const accepted = await post(url, body);
    assert.equal(accepted.statusCode, 201, accepted.body);
    const request = accepted.json().requestId;
    const { asset_id: asset } = (
      await admin.query('SELECT asset_id FROM request_uploads WHERE tenant_id=$1 AND request_id=$2', [
        tenant,
        request
      ])
    ).rows[0];
    assert.equal(await offloadMedia(worker, tenant), true);
    assert.equal(
      (await admin.query('SELECT FROM intake_image_content WHERE tenant_id=$1 AND id=$2', [tenant, asset]))
        .rowCount,
      0
    );
    const image = await api.inject({
      method: 'GET',
      url: '/v1/requests/' + request + '/uploads/' + asset,
      headers: { authorization: 'Bearer ' + token }
    });
    assert.equal(image.statusCode, 200, image.body);
    assert.deepEqual(image.rawPayload, Buffer.from(png, 'base64'));
    await full('booking_source', source, 24);
    assert.equal((await post(url, { ...body, submissionKey: id() })).statusCode, 429);
    await full('booking_form', form, 80);
    assert.equal(
      (await post(url, { ...body, submissionKey: id() }, undefined, '192.0.2.78')).statusCode,
      429
    );
    assert.deepEqual((await post(url, body)).json(), accepted.json());
  });

  test('site visit and Client Hub mail budgets use the source and normalized recipient', async () => {
    await full('site_visit', source, 60);
    assert.equal((await post('/public/sites/example.test/visits', {})).statusCode, 429);
    const contact = id(),
      email = contact + '@example.test';
    await admin.query(
      "INSERT INTO contacts(tenant_id,id,client_id,display_name,hub_access) VALUES($1,$2,$3,'Recipient',true)",
      [tenant, contact, field.client]
    );
    await admin.query(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)",
      [tenant, contact, email]
    );
    const url = '/hub/access/request';
    assert.equal((await post(url, { tenantId: tenant, email })).statusCode, 202);
    await admin.query('UPDATE portal_grants SET revoked_at=now() WHERE tenant_id=$1 AND contact_id=$2', [
      tenant,
      contact
    ]);
    assert.equal(
      (await post(url, { tenantId: tenant, email: email.toUpperCase() }, undefined, '192.0.2.79')).statusCode,
      202
    );
    assert.equal(
      (
        await admin.query('SELECT FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2', [
          tenant,
          email
        ])
      ).rowCount,
      1
    );
    await full('hub_mail_source', source, 10);
    assert.equal((await post(url, { tenantId: tenant, email: id() + '@example.test' })).statusCode, 429);
  });

  test('two contacts of the same customer cannot list, choose or remove the other contact’s saved card', async () => {
    async function session() {
      const contact = id(),
        email = contact + '@example.test';
      await admin.query(
        "INSERT INTO contacts(tenant_id,id,client_id,display_name,hub_access) VALUES($1,$2,$3,'Contact',true)",
        [tenant, contact, field.client]
      );
      await admin.query(
        "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)",
        [tenant, contact, email]
      );
      await requestHubLogin(app, { tenantId: tenant, email });
      const row = (
        await admin.query(
          'SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2',
          [tenant, email]
        )
      ).rows[0];
      return (await exchangeHubLink(app, /#verify=([^\s]+)/.exec(row.body_text)![1])).sessionToken;
    }
    const a = await session(),
      b = await session(),
      url = '/hub/wallet';
    const setup = (await post(url + '/setup', { commandId: id(), consent: true }, a)).json().setupId;
    await post(url + '/simulate', { setupId: setup, outcome: 'visa' }, a);
    const saved = await post(url + '/complete', { setupId: setup }, a);
    assert.equal(saved.statusCode, 200, saved.body);
    const method = saved.json().methodId;
    const list = async (bearer: string) =>
      (await api.inject({ method: 'GET', url, headers: { authorization: 'Bearer ' + bearer } })).json()
        .methods;
    assert.deepEqual(await list(b), []);
    assert.equal(
      (await post(url + '/default', { methodId: method, sourceMethodId: method, commandId: id(), replaceAutopay: true }, b))
        .statusCode,
      404
    );
    assert.equal((await post(url + '/remove', { methodId: method, commandId: id() }, b)).statusCode, 404);
    assert.equal((await list(a))[0].id, method);
    await admin.query(
      `INSERT INTO payment_methods(tenant_id,client_id,gateway_id,type,provider_token,brand,consented_at)
      VALUES($1,$2,$3,'card',$4,'visa',now())`,
      [tenant, field.client, gateway, id()]
    );
    assert.equal((await list(b)).length, 1);
  });

  test('active and lost chargebacks reserve captured principal; a won dispute releases it', async () => {
    async function mutation(name: string, type: string, input: object) {
      return (
        await post(
          GRAPHQL_PATH,
          { query: 'mutation($i:' + type + '!){' + name + '(input:$i)}', variables: { i: input } },
          token
        )
      ).json();
    }
    const prepared = await mutation('prepareProcessorDeposit', 'ProcessorDepositInput', {
      commandId: id(),
      clientId: field.client,
      amountMinor: '1000',
      currency: 'USD'
    });
    assert.equal(prepared.errors, undefined, JSON.stringify(prepared));
    const order = prepared.data.prepareProcessorDeposit.orderId;
    const settlement = await mutation('simulateProcessorSettlement', 'SimSettlementInput', {
      commandId: id(),
      day: '2026-12-06',
      kind: 'deposit',
      orderId: order
    });
    assert.equal(settlement.errors, undefined, JSON.stringify(settlement));
    assert.equal(await drainSimulatedSettlement(worker, tenant, origin), true);
    const { payment_id: pay, credit_id: credit } = (
      await admin.query(
        'SELECT payment_id,credit_id FROM processor_deposit_orders WHERE tenant_id=$1 AND id=$2',
        [tenant, order]
      )
    ).rows[0];
    const dispute = id();
    await admin.query(
      `INSERT INTO payment_disputes(tenant_id,id,payment_id,provider_ref,state,amount_minor,fee_minor,evidence_due_at)
      VALUES($1,$2,$3,$2::uuid::text,'needs_response',700,0,now())`,
      [tenant, dispute, pay]
    );
    const refund = () =>
      mutation('requestRefund', 'RefundRequestInput', {
        commandId: id(),
        paymentId: pay,
        creditId: credit,
        principalMinor: '301',
        tipMinor: '0'
      });
    assert.ok((await refund()).errors);
    await admin.query("UPDATE payment_disputes SET state='lost' WHERE tenant_id=$1 AND id=$2", [
      tenant,
      dispute
    ]);
    assert.ok((await refund()).errors);
    assert.equal(
      (await admin.query('SELECT FROM refunds WHERE tenant_id=$1 AND payment_id=$2', [tenant, pay])).rowCount,
      0
    );
    await admin.query("UPDATE payment_disputes SET state='won' WHERE tenant_id=$1 AND id=$2", [
      tenant,
      dispute
    ]);
    const released = await refund();
    assert.equal(released.errors, undefined, JSON.stringify(released));
  });

  test('a depleted member budget leaves other staff and the shared tenant window available', async () => {
    await full('staff_member', tenant + '/' + owner, 1500);
    const query = { query: '{viewer{memberId}}' };
    assert.equal((await post(GRAPHQL_PATH, query, token)).statusCode, 429);
    const response = await post(GRAPHQL_PATH, query, otherToken);
    assert.equal(response.statusCode, 200, response.body);
    assert.ok(response.json().data.viewer.memberId);
  });
});
