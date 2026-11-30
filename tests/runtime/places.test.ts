import assert from 'node:assert/strict';
import test from 'node:test';
import { googlePlaces, localPlaces } from '../../packages/connectors/src/places.ts';
const context = () => ({
  tenantId: 'tenant',
  actorGrantId: 'form',
  connectionId: 'maps',
  correlationId: 'trace',
  idempotencyKey: 'one',
  deadline: new Date(Date.now() + 30000).toISOString()
});
const search = { input: '1 Main', countries: ['US'], session: 'demo-session' };

test('local address search and resolution include sites on both sides of the seeded service area', async () => {
  const addresses = localPlaces();
  for (const [input, city] of [
    ['1 Main', 'Burlington'],
    ['115 State', 'Montpelier']
  ]) {
    const hits = await addresses.autocomplete(context(), { ...search, input });
    assert.ok(hits.ok);
    assert.equal(hits.value.suggestions.length, 1);
    const place = await addresses.place(context(), { ...search, placeId: hits.value.suggestions[0].placeId });
    assert.ok(place.ok);
    assert.equal(place.value.city, city);
    assert.equal(place.value.country, 'US');
  }
  assert.deepEqual(await addresses.autocomplete(context(), { ...search, countries: ['CA'] }), {
    ok: true,
    value: { suggestions: [] },
    externalRequestId: 'trace'
  });
  assert.deepEqual(await addresses.place(context(), { ...search, placeId: 'toString' }), {
    ok: false,
    code: 'invalid_input'
  });
});

test('Google Places uses a single session for search and resolution, enforces deadlines and normalizes provider errors', async () => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const responses = [
    Response.json({
      suggestions: [
        { placePrediction: { placeId: 'example', text: { text: '1 Main Street' } } },
        { queryPrediction: {} }
      ]
    }),
    Response.json({
      formattedAddress: '1 Main Street, Burlington',
      location: { latitude: 44.47, longitude: -73.21 },
      addressComponents: [
        { types: ['locality'], longText: 'Burlington', shortText: 'Burlington' },
        { types: ['country'], longText: 'United States', shortText: 'US' }
      ]
    }),
    new Response(null, { status: 429 }),
    new Response(null, { status: 404 }),
    new Response(null, { status: 503 })
  ];
  const places = googlePlaces('test-credential', async (url, init) => {
    calls.push({ url: String(url), init });
    return responses.shift()!;
  });
  const result = await places.autocomplete(context(), search);
  assert.ok(result.ok);
  assert.deepEqual(result.value.suggestions, [{ placeId: 'example', label: '1 Main Street' }]);
  const details = await places.place(context(), { placeId: 'example', session: search.session });
  assert.ok(details.ok);
  assert.equal(details.value.line, '1 Main Street');
  assert.equal(details.value.country, 'US');
  assert.equal(calls[0].url, 'https://places.googleapis.com/v1/places:autocomplete');
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {
    input: '1 Main',
    sessionToken: 'demo-session',
    includedRegionCodes: ['us']
  });
  assert.equal(new Headers(calls[0].init?.headers).get('x-goog-api-key'), 'test-credential');
  assert.equal(calls[1].url, 'https://places.googleapis.com/v1/places/example?sessionToken=demo-session');
  assert.equal(calls[1].init?.method, 'GET');
  for (const code of ['throttled', 'invalid_input', 'unavailable']) {
    assert.deepEqual(await places.autocomplete(context(), search), { ok: false, code });
  }
  assert.deepEqual(await places.autocomplete({ ...context(), deadline: new Date(0).toISOString() }, search), {
    ok: false,
    code: 'unavailable'
  });
  assert.equal(calls.length, 5);
});
