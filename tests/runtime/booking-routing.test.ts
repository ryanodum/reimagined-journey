import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GoogleBookingRoutes, LocalBookingRoutes } from '../../packages/domains/src/booking-routing.ts';

test('Google routing sends coordinate-only requests, handles unreachable paths and propagates provider failures', async (t) => {
  const from = { latitude: 45, longitude: -72 },
    to = { latitude: 45.1, longitude: -73 };
  const responses = [
    new Response(JSON.stringify({ routes: [{ duration: '90.3s' }] })),
    new Response(JSON.stringify({ routes: [] })),
    new Response('', { status: 429 })
  ];
  const send = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://routes.googleapis.com/directions/v2:computeRoutes');
    assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(String(init.body)), {
      origin: { location: { latLng: from } },
      destination: { location: { latLng: to } },
      travelMode: 'DRIVE',
      routingPreference: 'TRAFFIC_UNAWARE'
    });
    assert.equal(new Headers(init.headers).get('X-Goog-Api-Key'), 'fixture-key');
    return responses.shift()!;
  });
  const routes = new GoogleBookingRoutes('fixture-key');
  assert.equal(await routes.seconds(from, to), 91);
  assert.equal(await routes.seconds(from, to), null);
  await assert.rejects(routes.seconds(from, to), /provider unavailable/);
  assert.equal(send.mock.callCount(), 3);
  assert.equal(await new LocalBookingRoutes().seconds(from, from), 0);
});

test('arrival maps use the Google driving polyline in longitude/latitude order', async (t) => {
  const origin = { latitude: 44, longitude: -73 }, destination = { latitude: 45, longitude: -74 };
  const coordinates = [[-73, 44], [-73.5, 44.25], [-74, 45]];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    assert.deepEqual(body.origin.location.latLng, origin);
    assert.deepEqual(body.destination.location.latLng, destination);
    assert.equal(body.polylineEncoding, 'GEO_JSON_LINESTRING');
    assert.equal(new Headers(init.headers).get('X-Goog-FieldMask'), 'routes.polyline.geoJsonLinestring');
    return Response.json({ routes: [{ polyline: { geoJsonLinestring: { type: 'LineString', coordinates } } }] });
  });
  const path = await new GoogleBookingRoutes('fixture-key').path(origin, destination);
  assert.deepEqual(path, [origin, { latitude: 44.25, longitude: -73.5 }, destination]);
});
