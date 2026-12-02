import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { GeminiMediaEmbeddings, embeddingDimensions } from '../../packages/connectors/src/media-embeddings.ts';

test('semantic query vectors share successful in-flight requests within one credential and expire independently of result permissions', async t => {
  const previous = process.env.FSM_MEDIA_EMBEDDING_KEYS;
  t.after(() => {
    if (previous === undefined) delete process.env.FSM_MEDIA_EMBEDDING_KEYS;
    else process.env.FSM_MEDIA_EMBEDDING_KEYS = previous;
  });
  const a = randomUUID(), b = randomUUID();
  process.env.FSM_MEDIA_EMBEDDING_KEYS = JSON.stringify({ [a]: 'first', [b]: 'first' });
  const adapter = new GeminiMediaEmbeddings();
  const values = Array<number>(embeddingDimensions).fill(0);
  values[0] = 1;
  let calls = 0, now = Date.now(), fail = false;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return fail ? new Response(null, {status:503}) : Response.json({embedding:{values}});
  });

  const [first, second] = await Promise.all([adapter.embedQuery(a,'blue'), new GeminiMediaEmbeddings().embedQuery(a,'blue')]);
  assert.deepEqual(first, second);
  first[0] = 0;
  assert.equal((await adapter.embedQuery(a,'blue'))[0], 1);
  assert.equal(calls, 1);
  await adapter.embedQuery(b, 'blue');
  await adapter.embedQuery(a, 'Blue');
  assert.equal(calls, 3);
  process.env.FSM_MEDIA_EMBEDDING_KEYS = JSON.stringify({ [a]: 'replacement' });
  await assert.rejects(adapter.embedQuery(b, 'blue'), /not configured/);
  await adapter.embedQuery(a, 'blue');
  assert.equal(calls, 4);
  now += 5 * 60_000;
  fail = true;
  await assert.rejects(adapter.embedQuery(a, 'blue'), /503/);
  fail = false;
  await adapter.embedQuery(a, 'blue');
  assert.equal(calls, 6);
});
