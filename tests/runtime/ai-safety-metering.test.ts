import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { drainRequestAi } from '../../services/worker/src/request-ai.ts';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import type { Pool, PoolClient } from 'pg';
import {
  assistantTextRail, AssistantProviderError, MAX_ASSISTANT_INPUT_CHARS, type CompletionInput
} from '../../packages/connectors/src/assistant-llm.ts';
import { assertAiCreditAvailable, monthlyAiCreditAllowance, recordAiUsageLog } from '../../packages/domains/src/ai-metering.ts';
import { aiResolvers } from '../../services/api/src/ai.ts';
import { customReportResolvers, registerCustomReports } from '../../services/api/src/custom-reports.ts';
import Fastify from '../../services/api/node_modules/fastify/fastify.js';
import type { ApiContext } from '../../services/api/src/staff-context.ts';
import { MAX_VOICE_SESSION_MS, VOICE_INACTIVITY_TIMEOUT_MS, hasVoiceActivity } from '../../services/api/src/receptionist-webhooks.ts';
import { receptionistAllowance } from '../../packages/domains/src/receptionist-core.ts';

function env(t: TestContext, key: string, value: string) {
  const previous = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}
const input: CompletionInput = {
  tenantId: 'tenant', requestId: 'request', purpose: 'support', instructions: 'Help', prompt: '?', evidence: []
};
const zero = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

test('the aggregate cap includes instructions, prompt, evidence labels and values, and history', async t => {
  env(t, 'NODE_ENV', 'test');
  assert.equal(MAX_ASSISTANT_INPUT_CHARS, 16000);
  const boundary: CompletionInput = { ...input, instructions: 'i'.repeat(7000), prompt: 'p'.repeat(7000),
    evidence: [{ label: 'l'.repeat(100), value: 'v'.repeat(1500) }], history: [{ role: 'user', text: 'h'.repeat(400) }] };
  assert.deepEqual((await assistantTextRail('simulator').complete(boundary)).usage, zero);
  const transport = t.mock.method(globalThis, 'fetch', () => assert.fail('oversized input reached the network'));
  await assert.rejects(assistantTextRail('openai').complete({ ...boundary, prompt: boundary.prompt + 'x' }),
    error => error instanceof AssistantProviderError && error.message === 'The assistant input exceeds its allowed context.');
  assert.equal(transport.mock.callCount(), 0);
});

const providers = [
  { name: 'openai', key: 'FSM_OPENAI_API_KEY', reply: { choices: [{ message: { content: 'answer' } }] },
    usage: { usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 30 } }, total: 30 },
  { name: 'anthropic', key: 'FSM_ANTHROPIC_API_KEY', reply: { content: [{ type: 'text', text: 'answer' }] },
    usage: { usage: { input_tokens: 20, output_tokens: 8 } }, total: 28 },
  { name: 'gemini', key: 'FSM_GEMINI_API_KEY', reply: { candidates: [{ content: { parts: [{ text: 'answer' }] } }] },
    usage: { usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 8, totalTokenCount: 32 } }, total: 32 }
] as const;
for (const provider of providers) test(provider.name + ' reads reported usage and keeps the output cap', async t => {
  env(t, provider.key, 'test');
  let payload: object = { ...provider.reply, ...provider.usage };
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    assert.equal(body.max_completion_tokens ?? body.max_tokens ?? body.generationConfig?.maxOutputTokens, 900);
    return Response.json(payload);
  });
  const rail = assistantTextRail(provider.name);
  assert.deepEqual((await rail.complete(input)).usage, { inputTokens: 20, outputTokens: 8, totalTokens: provider.total });
  for (const total of [undefined, 0, -1]) {
    payload = { ...provider.reply,
      usage: { prompt_tokens: 30, completion_tokens: 6, input_tokens: 30, output_tokens: 6, total_tokens: total },
      usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 6, totalTokenCount: total } };
    assert.deepEqual((await rail.complete(input)).usage, { inputTokens: 30, outputTokens: 6, totalTokens: 36 });
  }
  payload = { ...provider.reply, usage: { prompt_tokens: '42', input_tokens: '42', output_tokens: -1 },
    usageMetadata: { totalTokenCount: '42' } };
  assert.deepEqual((await rail.complete(input)).usage, zero);
});

test('monthly allowances and override stay finite and positive', () => {
  for (const tier of ['Solo', 'Core', 'custom', 'unknown', '']) assert.equal(monthlyAiCreditAllowance(tier, {}), 50);
  for (const tier of ['Crew', 'Connect', 'Grow', 'Plus']) assert.equal(monthlyAiCreditAllowance(tier, {}), 200);
  assert.equal(monthlyAiCreditAllowance('Plus', { FSM_AI_MONTHLY_CREDITS: '7' }), 7);
  for (const bad of ['0', '-1', '4.5', 'Infinity', 'NaN', '1e20', '12345678901234567890'])
    assert.equal(monthlyAiCreditAllowance('Solo', { FSM_AI_MONTHLY_CREDITS: bad }), 50);
});

test('quota checks are tenant scoped and reject at and above the allowance', async () => {
  let count = 49;
  const db = { async query(sql: string, values: string[]) {
    assert.deepEqual(values, ['tenant']);
    for (const table of ['ai_exchanges', 'request_ai_queue', 'report_revisions']) assert.ok(sql.includes(table));
    return { rows: [{ used: String(count) }] };
  } } as unknown as PoolClient;
  assert.deepEqual(await assertAiCreditAvailable(db, 'tenant', 'Solo', {}), { used: 49, limit: 50 });
  for (count of [50, 51]) await assert.rejects(assertAiCreditAvailable(db, 'tenant', 'Solo', {}), { code: 'QUOTA_EXCEEDED' });
});

test('usage telemetry emits one JSON line only when enabled', t => {
  env(t, 'NODE_ENV', 'test');
  env(t, 'FSM_LOG_AI_USAGE', 'false');
  const logger = t.mock.method(console, 'info', () => {});
  const entry = { tenantId: 'tenant', purpose: 'support', model: 'model', ...zero };
  recordAiUsageLog(entry);
  assert.equal(logger.mock.callCount(), 0);
  process.env.FSM_LOG_AI_USAGE = 'true';
  recordAiUsageLog(entry);
  assert.deepEqual(logger.mock.calls[0].arguments, [JSON.stringify({ event: 'ai.usage', ...entry })]);
});

test('staff resolver commits and releases before fetch, then commits the encrypted exchange on a new client', async t => {
  env(t, 'FSM_ASSISTANT_PROVIDER', 'openai');
  env(t, 'FSM_OPENAI_API_KEY', 'test');
  env(t, 'FSM_AI_HISTORY_KEY', Buffer.alloc(32).toString('base64'));
  const events: string[] = [];
  let checkedOut = 0;
  const appPool = { async connect() {
    checkedOut++;
    return {
      async query(sql: string, params?: unknown[]) {
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') events.push(sql);
        if (sql.includes('sess.expires_at <='))
          return { rowCount: 1, rows: [{ role: 'owner', access: 'open', channel: 'direct', country: 'US',
            asOf: new Date(), expiresAt: new Date(Date.now()+3600000), epoch: '1', addons: [],
            subscription: { plan: 'Plus', startsAt: '2020-01-01', endsAt: null, status: 'paid' },
            grants: [{ resource: 'support', action: 'use', scope: 'own', effect: 'allow' }] }] };
        if (sql === 'SELECT fsm.lock_ai_business($1)') {
          assert.deepEqual(params, ['tenant']);
          events.push('tenant lock');
        }
        if (sql.includes('AS used')) {
          events.push('check quota');
          return { rows: [{ used: 0 }] };
        }
        if (sql.includes('RETURNING happened_at')) {
          events.push('reserve credit');
          return { rows: [{ happened_at: new Date() }] };
        }
        if (sql.includes('INSERT INTO ai_exchanges')) {
          assert.ok(Buffer.isBuffer(params?.[2]) && Buffer.isBuffer(params?.[3]));
          events.push('exchange');
        }
        return { rowCount: 1, rows: [] };
      },
      release() { checkedOut--; events.push('release'); }
    };
  } } as unknown as Pool;
  t.mock.method(globalThis, 'fetch', async () => {
    assert.equal(checkedOut, 0);
    events.push('fetch');
    return Response.json({ choices: [{ message: { content: 'Open Schedule.' } }] });
  });
  const result = await aiResolvers.Mutation.askProductSupport({}, { input: { prompt: 'Where is the calendar?' } }, {
    transport: 'tls', appPool, actor: { memberId: 'member', tenantId: 'tenant', sessionId: 'session', identityId: 'identity', roleKey: 'owner' }
  });
  assert.equal(result.text, 'Open Schedule.');
  assert.deepEqual(events, ['BEGIN', 'tenant lock', 'check quota', 'reserve credit', 'COMMIT', 'release',
    'fetch', 'BEGIN', 'exchange', 'COMMIT', 'release']);
});

test('custom report generation reserves before fetch and rejects exhausted credits before another call', async t => {
  env(t, 'FSM_AI_MONTHLY_CREDITS', '1');
  env(t, 'FSM_CUSTOM_REPORT_MODEL', 'openai');
  env(t, 'FSM_OPENAI_API_KEY', 'test');
  env(t, 'FSM_LOG_AI_USAGE', 'true');
  const tenantId = randomUUID(), memberId = randomUUID();
  const grants = [['custom_reports','create'], ['reports','read'], ['clients','read'], ['jobs','read'], ['pricing','read']]
    .map(([resource, action]) => ({ resource, action, scope: 'all', effect: 'allow' }));
  let used = 0;
  const events: string[] = [];
  const appPool = { async connect() {
    return {
      async query(sql: string, params?: unknown[]) {
        if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) events.push(sql);
        if (sql.includes('sess.expires_at <=')) return { rowCount: 1, rows: [{
          role: 'owner', access: 'open', channel: 'direct', country: 'US', grants,
          asOf: new Date(), expiresAt: new Date(Date.now()+3600000), epoch: '1', addons: [],
          subscription: { plan: 'Plus', startsAt: '2020-01-01', endsAt: null, status: 'paid' },
        }] };
        if (sql === 'SELECT fsm.lock_ai_business($1)') {
          assert.deepEqual(params, [tenantId]);
          events.push('lock');
        }
        if (sql.includes('AS used')) { events.push('check'); return { rows: [{ used }] }; }
        if (sql.includes('RETURNING happened_at')) {
          assert.deepEqual(params?.slice(0, 4), [tenantId, memberId, 'member', 'ai.credit.report']);
          events.push('reserve');
          used++;
          return { rows: [{ happened_at: new Date() }] };
        }
        return { rows: [] };
      },
      release() { events.push('release'); }
    };
  } } as unknown as Pool;
  const logger = t.mock.method(console, 'info', () => {});
  const transport = t.mock.method(globalThis, 'fetch', async () => {
    events.push('fetch');
    return Response.json({ choices: [{ message: { content: 'invalid plan' } }],
      usage: { prompt_tokens: 30, completion_tokens: 6 } });
  });
  const context: ApiContext = { transport: 'tls', appPool,
    actor: { tenantId, memberId, identityId: randomUUID(), sessionId: randomUUID(), roleKey: 'owner' } };
  const newDraft = () => ({ commandId: randomUUID(), title: 'Work', prompt: 'List jobs.' });
  const generate = () => customReportResolvers.Mutation.generateCustomReport({}, { input: newDraft() }, context);
  await assert.rejects(generate(), { extensions: { code: 'INVALID_INPUT' } });
  assert.deepEqual(events, ['BEGIN', 'lock', 'check', 'reserve', 'COMMIT', 'release', 'fetch']);
  assert.deepEqual(JSON.parse(String(logger.mock.calls[0].arguments[0])), {
    event: 'ai.usage', tenantId, purpose: 'custom_report', model: process.env.FSM_OPENAI_TEXT_MODEL ?? 'gpt-4.1-mini',
    inputTokens: 30, outputTokens: 6, totalTokens: 36
  });
  events.length = 0;
  await assert.rejects(generate(), { extensions: { code: 'QUOTA_EXCEEDED' } });
  assert.deepEqual(events, ['BEGIN', 'lock', 'check', 'ROLLBACK', 'release']);
  const api = Fastify();
  t.after(() => api.close());
  registerCustomReports(api, async () => context);
  const blocked = await api.inject({ method: 'POST', url: '/v1/reports/custom/generate', payload: newDraft() });
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.json().error.code, 'QUOTA_EXCEEDED');
  assert.equal(transport.mock.callCount(), 1);
});

test('worker commits its last attempt before a failed HTTP call and opens a new transaction to mark it failed', async t => {
  env(t, 'FSM_REQUEST_AI_PROVIDER', 'openai');
  env(t, 'FSM_OPENAI_API_KEY', 'test');
  const tenant = randomUUID(), member = randomUUID(), request = randomUUID(), client = randomUUID(), queue = randomUUID();
  const grants = [['requests','read'], ['clients','read'], ['quotes','create'], ['pricing','read'], ['automations','configure']]
    .map(([resource, action]) => ({ resource, action, scope: 'all', effect: 'allow' }));
  let checkedOut = 0, attempts = 4, state = 'queued';
  const events: string[] = [];
  const pool = { async connect() {
    checkedOut++;
    let stagedAttempts = attempts;
    return {
      async query(sql: string, args: unknown[] = []) {
        let rows: unknown[] = [];
        if (sql === 'COMMIT') { events.push('commit'); attempts = stagedAttempts; }
        if (sql.includes('FROM ai_quote_settings')) rows = [{ auto_draft: true, approved_by: member, high_value_minor: null }];
        if (sql.includes('SELECT id,request_id,sponsor_id,attempts')) rows = [{ id: queue, request_id: request, sponsor_id: member, attempts }];
        if (sql.includes('SET attempts=attempts+1')) stagedAttempts++;
        if (sql.includes('SET state=$4')) { state = String(args[3]); events.push(String(args[4])); }
        if (sql.includes('AS "expiresAt"')) rows = [{ role: 'owner', access: 'open', channel: 'direct', country: 'US',
          asOf: new Date(), expiresAt: new Date(Date.now()+3600000), epoch: '1', addons: [], grants,
          subscription: { plan: 'Plus', startsAt: '2020-01-01', endsAt: null, status: 'paid' } }];
        if (sql.includes('FROM principal_capabilities')) rows = grants;
        if (sql.includes('WITH record AS')) rows = [{ client_id: client, owner_id: member, crews: [], assigned: [], own_crews: [] }];
        if (sql.includes('SELECT r.id,r.client_id,r.property_id,r.summary')) rows = [{ id: request, client_id: client,
          property_id: randomUUID(), status: 'new', currency: 'USD', summary: 'Inspect the fence' }];
        if (sql.includes('SELECT 1 FROM properties')) rows = [{}];
        if (sql.includes('AS used')) rows = [{ used: 3 }];
        if (sql.includes('RETURNING happened_at')) rows = [{ happened_at: new Date() }];
        return { rowCount: rows.length, rows };
      },
      release() { checkedOut--; events.push('release'); }
    };
  } } as unknown as Pool;
  t.mock.method(globalThis, 'fetch', async () => {
    assert.equal(checkedOut, 0);
    assert.equal(attempts, 5);
    events.push('provider');
    return new Response(null, { status: 503 });
  });
  assert.equal(await drainRequestAi(pool, tenant), true);
  assert.deepEqual(events, ['commit', 'release', 'provider', 'provider_unavailable', 'commit', 'release']);
  assert.equal(state, 'failed');
});

test('manual drafting calls the provider between preparation and receipt transactions', () => {
  const manual = readFileSync(new URL('../../services/api/src/request-ai.ts', import.meta.url), 'utf8');
  assert.match(manual, /await tx\(c, true, [^\n]*prepareOneOff[^\n]*\);\s*if[^\n]*\n\s*c\.extendCommandTimeout\?\.\(\);\s*const outcome = await selectDraft[^\n]*\n\s*return tx\(/);
});

test('voice limits bound active streams and silent mu-law frames do not renew the idle timer', () => {
  assert.equal(MAX_VOICE_SESSION_MS, 900000);
  assert.equal(VOICE_INACTIVITY_TIMEOUT_MS, 60000);
  assert.equal(hasVoiceActivity(Buffer.from([0xff, 0x7f, 0xfe, 0x7e])), false);
  assert.equal(hasVoiceActivity(Buffer.from([0xff, 0x10])), true);
  assert.equal(receptionistAllowance('Plus'), 300);
  assert.equal(receptionistAllowance('Core'), 100);
});
