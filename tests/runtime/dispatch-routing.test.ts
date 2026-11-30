import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GoogleDispatchRouting,
  LocalDispatchRouting,
  routeOrder
} from '../../packages/domains/src/dispatch-routing.ts';

test('Google route matrix batches geographic waypoints, preserves directed road distances and rejects incomplete responses', async (t) => {
  const points = Array.from({ length: 26 }, (_, i) => ({ latitude: 41 + i / 100, longitude: -71 }));
  let calls = 0,
    partial = false;
  t.mock.method(globalThis, 'fetch', async (url: string, request: RequestInit) => {
    assert.equal(url, 'https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix');
    assert.equal(request.method, 'POST');
    const h = new Headers(request.headers);
    assert.equal(h.get('X-Goog-Api-Key'), 'fixture');
    assert.match(h.get('X-Goog-FieldMask') ?? '', /condition,distanceMeters/);
    const b = JSON.parse(String(request.body)) as {
      origins: { waypoint: { location: { latLng: (typeof points)[0] } } }[];
      destinations: { waypoint: { location: { latLng: (typeof points)[0] } } }[];
      travelMode: string;
    };
    assert.equal(b.travelMode, 'DRIVE');
    assert(b.origins.length * b.destinations.length <= 625);
    calls++;
    const rows = b.origins.flatMap((a, i) =>
      b.destinations.map((d, j) => {
        const from = Math.round((a.waypoint.location.latLng.latitude - 41) * 100),
          to = Math.round((d.waypoint.location.latLng.latitude - 41) * 100);
        return {
          originIndex: i,
          destinationIndex: j,
          condition: from === 0 && to === 1 ? 'ROUTE_NOT_FOUND' : 'ROUTE_EXISTS',
          status: {},
          distanceMeters: from === to ? 0 : from * 32 + to
        };
      })
    );
    return Response.json(partial ? rows.slice(1) : rows.reverse());
  });
  const adapter = new GoogleDispatchRouting('fixture'),
    matrix = await adapter.distances(points);
  assert.equal(calls, 4);
  assert.equal(matrix[0][1], null);
  assert.equal(matrix[1][0], 32);
  assert.equal(matrix[25][7], 807);
  partial = true;
  await assert.rejects(adapter.distances(points.slice(0, 2)), /incomplete route matrix/);
  const local = await new LocalDispatchRouting().distances([
    { latitude: 0, longitude: 179.99 },
    { latitude: 0, longitude: -179.99 }
  ]);
  assert(local[0][1] < 2500);
  assert.deepEqual(
    routeOrder(
      [
        [0, 2, 4, 9],
        [2, 0, 3, 5],
        [4, 3, 0, 1],
        [9, 5, 1, 0]
      ],
      1,
      0
    ),
    [1, 3, 2, 0]
  );
  assert.throws(
    () =>
      routeOrder(
        [
          [0, null],
          [null, 0]
        ],
        0,
        1
      ),
    /No driving route/
  );
});
