import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assistantTextRail,
  type AssistantProvider,
  type CompletionInput,
} from '../../packages/connectors/src/assistant-llm.ts';
test('Assistant providers receive only the authorized evidence and return text without executable tools', async (t) => {
  const i: CompletionInput = {
    tenantId: 'tenant',
    requestId: 'request',
    purpose: 'support',
    instructions: 'Use provided public help.',
    prompt: 'Where is the calendar?',
    evidence: [{ label: 'Schedule help', value: 'Open Schedule.' }],
    history: [{ role: 'user', text: 'Hello' }],
  };
  const local = await assistantTextRail('simulator').complete(i);
  assert.equal(local.text, 'Schedule help — Open Schedule.');
  const config = [
    [
      'openai',
      'FSM_OPENAI_API_KEY',
      'api.openai.com',
      { choices: [{ message: { content: 'Open Schedule.' } }] },
    ],
    [
      'anthropic',
      'FSM_ANTHROPIC_API_KEY',
      'api.anthropic.com',
      { content: [{ type: 'text', text: 'Open Schedule.' }] },
    ],
    [
      'gemini',
      'FSM_GEMINI_API_KEY',
      'generativelanguage.googleapis.com',
      { candidates: [{ content: { parts: [{ text: 'Open Schedule.' }] } }] },
    ],
  ] as const;
  for (const [provider, key, host, response] of config) {
    const original = process.env[key];
    process.env[key] = 'test-completions';
    try {
      const transport = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
        assert.equal(new URL(url).hostname, host);
        const raw = String(init.body);
        assert.match(raw, /Schedule help/);
        const wire = JSON.parse(raw);
        assert.equal(wire.tools, undefined);
        assert.equal(wire.functions, undefined);
        assert.equal(raw.includes('test-completions'), false);
        return Response.json(response);
      });
      assert.equal(
        (await assistantTextRail(provider as AssistantProvider).complete(i)).text,
        'Open Schedule.',
      );
      assert.equal(transport.mock.callCount(), 1);
      transport.mock.restore();
    } finally {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    }
  }
});
