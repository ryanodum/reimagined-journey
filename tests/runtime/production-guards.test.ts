import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseEnv } from 'node:util';
import type { Pool } from 'pg';
import Fastify from '../../services/api/node_modules/fastify/fastify.js';
import { mediaEmbeddings, embeddingDimensions } from '../../packages/connectors/src/media-embeddings.ts';
import { requireProductionRuntime } from '../../packages/contracts/src/production-guards.ts';

const production = {
  NODE_ENV: 'production',
  FSM_STORAGE_MODE: 's3',
  FSM_STORAGE_ENDPOINT: 'https://s3.us-east-1.amazonaws.com',
  FSM_STORAGE_BUCKET: 'fieldwork',
  FSM_STORAGE_REGION: 'auto',
  FSM_STORAGE_ACCESS_KEY_ID: 'example-id',
  FSM_STORAGE_SECRET_ACCESS_KEY: 'test-value-only',
  FSM_SECURITY_KEY: randomBytes(32).toString('base64'),
  FSM_COMMS_VAULT_KEY: randomBytes(32).toString('base64'),
  FSM_EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  FSM_DEVELOPER_HOOK_KEY: randomBytes(32).toString('base64'),
  FSM_AI_HISTORY_KEY: randomBytes(32).toString('base64'),
  FSM_ACCOUNTING_VAULT_KEY: randomBytes(32).toString('base64'),
  FSM_HUB_MAIL_KEY: randomBytes(32).toString('hex'),
  FSM_STRIPE_SECRET_KEY: 'sk_test_fixture',
  FSM_ROUTES_MODE: 'google',
  FSM_VEHICLE_SMS_MODE: 'production',
  FSM_QUOTE_MESSAGES_MODE: 'production',
  FSM_TELEPHONY_MODE: 'production',
  FSM_WORKFORCE_MAIL_MODE: 'production',
  FSM_HUB_MAIL_MODE: 'production',
  FSM_MEDIA_EMBEDDINGS_MODE: 'production',
};

test('development, test and unspecified environments permit local rails', () => {
  for (const NODE_ENV of [undefined, 'development', 'test']) {
    requireProductionRuntime({ NODE_ENV, FSM_STORAGE_MODE: 'postgres', FSM_ROUTES_MODE: 'simulator' }, { role: 'worker' });
  }
});

test('production requires external object storage', () => {
  for (const mode of [undefined, 'postgres', 'simulator']) {
    assert.throws(() => requireProductionRuntime({ ...production, FSM_STORAGE_MODE: mode }), /FSM_STORAGE_MODE/);
  }
});

test('production requires a public and secret Turnstile key together', () => {
  for (const blank of [undefined, '', '  ']) {
    assert.throws(() => requireProductionRuntime({ ...production,
      FSM_TURNSTILE_SECRET_KEY: 'secret', NEXT_PUBLIC_FSM_TURNSTILE_SITE_KEY: blank }), /NEXT_PUBLIC_FSM_TURNSTILE_SITE_KEY is required/);
    assert.throws(() => requireProductionRuntime({ ...production,
      FSM_TURNSTILE_SECRET_KEY: blank, NEXT_PUBLIC_FSM_TURNSTILE_SITE_KEY: 'site' }), /FSM_TURNSTILE_SECRET_KEY is required/);
  }
  requireProductionRuntime({ ...production, FSM_TURNSTILE_SECRET_KEY: 'secret', NEXT_PUBLIC_FSM_TURNSTILE_SITE_KEY: 'site' });
  requireProductionRuntime({ ...production, FSM_TURNSTILE_SECRET_KEY: '', NEXT_PUBLIC_FSM_TURNSTILE_SITE_KEY: '' });
});

test('production validates an explicitly configured QuickBooks environment', () => {
  for (const value of [undefined, 'sandbox', 'production'])
    requireProductionRuntime({ ...production, FSM_QBO_ENVIRONMENT: value });
  for (const value of ['', '  ', 'sandbx', 'prod', 'Sandbox', ' true', 'sandbox '])
    assert.throws(() => requireProductionRuntime({ ...production, FSM_QBO_ENVIRONMENT: value }), /FSM_QBO_ENVIRONMENT/);
});

test('production accepts the default Stripe mode and rejects unsupported billing overrides', () => {
  for (const mode of [undefined, '', 'stripe', 'production'])
    requireProductionRuntime({ ...production, FSM_SAAS_BILLING_MODE: mode });
  for (const mode of ['sandbox', 'simulator', 'simulated', '  ', 'misspelled'])
    assert.throws(() => requireProductionRuntime({ ...production, FSM_SAAS_BILLING_MODE: mode }), /FSM_SAAS_BILLING_MODE/);
});

for (const name of [
  'FSM_STORAGE_ENDPOINT', 'FSM_STORAGE_BUCKET', 'FSM_STORAGE_REGION',
  'FSM_STORAGE_ACCESS_KEY_ID', 'FSM_STORAGE_SECRET_ACCESS_KEY',
  'FSM_SECURITY_KEY', 'FSM_COMMS_VAULT_KEY', 'FSM_EXPORT_ENCRYPTION_KEY',
  'FSM_DEVELOPER_HOOK_KEY', 'FSM_AI_HISTORY_KEY', 'FSM_ACCOUNTING_VAULT_KEY',
  'FSM_HUB_MAIL_KEY', 'FSM_STRIPE_SECRET_KEY',
]) {
  test(`production requires a nonblank, non-placeholder ${name}`, () => {
    for (const value of [undefined, '', '  ', 'RePlAcE-With-a-key', 'CHANGEME', 'ChangeMe123!', 'fixture_PLACEHOLDER',
      'Your-bucket', 'storage.EXAMPLE.com', 'example.TEST']) {
      assert.throws(() => requireProductionRuntime({ ...production, [name]: value }), (error: Error) => {
        assert.match(error.message, new RegExp(name));
        if (value?.trim()) assert.ok(!error.message.includes(value));
        return true;
      });
    }
  });
}

test('storage guards distinguish example domains and template words from real names', () => {
  for (const endpoint of ['https://storage.Example.COM:9443', 'https://EXAMPLE.test./bucket',
    'https://s3.company.net/replace-with-account']) {
    assert.throws(() => requireProductionRuntime({ ...production, FSM_STORAGE_ENDPOINT: endpoint }), /FSM_STORAGE_ENDPOINT/);
  }
  assert.throws(() => requireProductionRuntime({ ...production, FSM_STORAGE_BUCKET: 'fieldwork-example' }), /FSM_STORAGE_BUCKET/);
  for (const endpoint of ['https://storage.myexample.com', 'https://example.com.au', 'https://s3.company.net/import/example.test']) {
    requireProductionRuntime({ ...production, FSM_STORAGE_ENDPOINT: endpoint, FSM_SECURITY_KEY: 'xYour-n7tR5changemeZ' });
  }
});

for (const name of ['FSM_ROUTES_MODE', 'FSM_VEHICLE_SMS_MODE', 'FSM_QUOTE_MESSAGES_MODE', 'FSM_TELEPHONY_MODE',
  'FSM_HUB_MAIL_MODE', 'FSM_WORKFORCE_MAIL_MODE']) {
  test(`production requires an explicit live ${name}`, () => {
    for (const value of [undefined, '', 'simulator', 'misspelled']) {
      assert.throws(() => requireProductionRuntime({ ...production, [name]: value }), new RegExp(name));
    }
  });
}

for (const name of ['FSM_FIELD_PUSH_MODE', 'FSM_PLACES_MODE', 'FSM_PROPERTY_MODE', 'FSM_ASSISTANT_PROVIDER', 'FSM_REQUEST_AI_PROVIDER']) {
  test(`production rejects explicit ${name} simulator overrides`, () => {
    assert.throws(() => requireProductionRuntime({ ...production, [name]: 'simulator' }), new RegExp(name));
  });
}

test('production requires an explicit supported embeddings mode', () => {
  for (const mode of [undefined, '', 'simulator', 'openai', 'misspelled']) {
    assert.throws(() => requireProductionRuntime({ ...production, FSM_MEDIA_EMBEDDINGS_MODE: mode }), /FSM_MEDIA_EMBEDDINGS_MODE/);
  }
  for (const mode of ['disabled', 'production']) {
    requireProductionRuntime({ ...production, FSM_MEDIA_EMBEDDINGS_MODE: mode });
  }
});

test('disabled production embeddings return zero vectors without calling the provider', async (t) => {
  for (const [name, value] of Object.entries({ NODE_ENV: 'production', FSM_MEDIA_EMBEDDINGS_MODE: 'disabled' })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected provider call'); });
  const adapter = mediaEmbeddings();
  assert.equal(adapter.revision, 'disabled');
  const expected = Array<number>(embeddingDimensions).fill(0);
  assert.deepEqual(await adapter.embedQuery('tenant', 'roof'), expected);
  assert.deepEqual(await adapter.embedPhoto('tenant', { jpeg: Buffer.alloc(0), rgb227: new Uint8Array() }), expected);
  assert.equal(fetch.mock.callCount(), 0);
});

test('the command timeout hook supports injected Fastify requests', async (t) => {
  const { extendCommandTimeout } = await import('../../services/api/src/server.ts');
  const app = Fastify();
  t.after(() => app.close());
  app.get('/', async (request) => {
    extendCommandTimeout(request);
    return 'ok';
  });
  assert.equal((await app.inject('/')).statusCode, 200);
});

test('both boot guards reject the unconfigured example and accept it after provisioning', () => {
  const env = parseEnv(readFileSync(new URL('../../.env.example', import.meta.url), 'utf8'));
  assert.equal(env.NODE_ENV, 'production');
  for (const role of ['api', 'worker'] as const) {
    assert.throws(() => requireProductionRuntime(env, { role }), (error: Error) => {
      for (const name of ['FSM_STORAGE_ENDPOINT', 'FSM_STORAGE_BUCKET', 'FSM_STORAGE_ACCESS_KEY_ID',
        'FSM_STORAGE_SECRET_ACCESS_KEY', 'FSM_SECURITY_KEY', 'FSM_COMMS_VAULT_KEY', 'FSM_EXPORT_ENCRYPTION_KEY',
        'FSM_DEVELOPER_HOOK_KEY', 'FSM_AI_HISTORY_KEY', 'FSM_ACCOUNTING_VAULT_KEY', 'FSM_HUB_MAIL_KEY', 'FSM_STRIPE_SECRET_KEY']) {
        assert.ok(error.message.includes(name), name);
      }
      return true;
    });
    requireProductionRuntime({ ...env, ...production }, { role });
  }
});

test('reports independent violations together without disclosing credential values', () => {
  assert.throws(
    () => requireProductionRuntime({ NODE_ENV: 'production', FSM_STORAGE_ACCESS_KEY_ID: 'sensitive-example' }, { role: 'worker' }),
    (error: Error) => {
      for (const name of Object.keys(production).filter(name => !['NODE_ENV', 'FSM_STORAGE_ACCESS_KEY_ID'].includes(name))) {
        assert.ok(error.message.includes(name), name);
      }
      assert.match(error.message, /FSM_REDIS_URL/);
      assert.doesNotMatch(error.message, /sensitive-example/);
      return true;
    },
  );
});

test('Redis is required by workers and API Redis readiness probes', () => {
  requireProductionRuntime(production, { role: 'api' });
  assert.throws(() => requireProductionRuntime(production, { role: 'worker' }), /FSM_REDIS_URL/);
  assert.throws(() => requireProductionRuntime({ ...production, FSM_READY_CHECK_REDIS: '1' }, { role: 'api' }), /FSM_REDIS_URL/);
  const env = { ...production, FSM_FIELD_PUSH_MODE: 'expo', FSM_PLACES_MODE: 'production',
    FSM_ASSISTANT_PROVIDER: 'openai', FSM_READY_CHECK_REDIS: '1', FSM_REDIS_URL: 'rediss://redis.example.com' };
  for (const role of ['api', 'worker'] as const) requireProductionRuntime(env, { role });
});

test('request AI and enabled media indexing use the tenant subsystem retry loop', () => {
  const source = readFileSync(new URL('../../services/worker/src/main.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /await\s+(drainRequestAi|drainMediaIndex)\s*\(/);
  const retryLoop = source.slice(source.indexOf('for (const [name, processTenant]'));
  assert.match(retryLoop, /\['Request quote drafting and cleanup',\s*drainRequestAi\]/);
  assert.match(retryLoop, /\['Media index update',\s*drainMediaIndex\]/);
  assert.match(retryLoop, /processTenant === drainMediaIndex\)\s*\{\s*if \(process.env.FSM_MEDIA_EMBEDDINGS_MODE === 'disabled'\) continue/);
  assert.match(retryLoop, /subsystemRetries\.get\(key\)[\s\S]+await processTenant\(pool, tenantId\)[\s\S]+subsystemRetries\.set\(key,/);
});

test('worker Redis listeners report both connections as JSON and suppress transport secrets', () => {
  const child = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
    import { openQueueConnections } from './services/worker/src/queue.ts';
    import { log } from './services/worker/src/logger.ts';
    const connections = openQueueConnections('redis://:private-sentinel@127.0.0.1:1');
    for (const client of [connections.relay, connections.consumer]) {
      client.emit('error', new Error('Redis authentication failed: private-sentinel'));
    }
    connections.close();
    log.info({ fields: { access_token: 'private-sentinel' } }, 'redaction check');
  `], { cwd: new URL('../../', import.meta.url), encoding: 'utf8',
    env: { ...process.env, FSM_LOG_LEVEL: 'info' }, timeout: 10000 });
  assert.equal(child.status, 0, child.stderr);
  assert.doesNotMatch(child.stderr + child.stdout, /Unhandled error event|private-sentinel/);
  const lines = child.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.deepEqual(lines.filter(entry => entry.level === 50).map(entry => entry.connection), ['relay', 'consumer']);
  assert.equal(lines.find(entry => entry.msg === 'redaction check').fields.access_token, '[Redacted]');
});

test('API request logs omit raw URLs and redact credentials with an explicit logger', async () => {
  const { buildServer } = await import('../../services/api/src/server.ts');
  const pool = {
    options: {},
    query: async (sql: string) => ({ rows: sql.includes('pg_has_role') ? [{ valid: true }] : [] }),
  } as unknown as Pool;
  let output = '';
  const server = await buildServer({ appPool: pool, identityPool: pool,
    logger: { level: 'info', stream: { write: (line: string) => { output += line; } } },
  });
  try {
    const redacted = '[Redacted]';
    const privateValue = 'sensitive-example';
    const fields = { password: privateValue, apiKey: privateValue, authorization: privateValue };
    const cycle: { self?: unknown; token: string } = { token: privateValue };
    cycle.self = cycle;
    server.log.child({ binding: { passcode: privateValue } }).info({
      ...fields, token: privateValue, secret: privateValue, fields,
      a: { b: { c: { password: privateValue, secret: privateValue } } },
      items: [{ access_token: privateValue, refreshToken: privateValue, API_KEY: privateValue,
        Cookie: privateValue, 'set-cookie': privateValue, 'x-fsm-source-proof': privateValue }],
      cycle, visible: 'public',
    });
    const entry = JSON.parse(output.trim());
    for (const key of ['password', 'token', 'secret', 'apiKey', 'authorization']) assert.equal(entry[key], redacted, key);
    assert.deepEqual(entry.fields, { password: redacted, apiKey: redacted, authorization: redacted });
    assert.deepEqual(entry.a.b.c, { password: redacted, secret: redacted });
    assert.deepEqual(entry.items, [{ access_token: redacted, refreshToken: redacted, API_KEY: redacted,
      Cookie: redacted, 'set-cookie': redacted, 'x-fsm-source-proof': redacted }]);
    assert.equal(entry.binding.passcode, redacted);
    assert.equal(entry.cycle.token, redacted);
    assert.equal(entry.visible, 'public');
    assert.equal(fields.password, privateValue);
    await server.inject({ url: '/health?token=sensitive-example',
      headers: { authorization: 'sensitive-example', cookie: 'sensitive-example', 'x-fsm-source-proof': 'sensitive-example' } });
    await server.inject('/missing/sensitive-example');
    assert.match(output, /\[Redacted\]/);
    assert.match(output, /"route":"\/health"/);
    assert.doesNotMatch(output, /sensitive-example/);
  } finally {
    await server.close();
  }
});
