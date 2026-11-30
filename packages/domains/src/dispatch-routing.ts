import type { BookingPoint } from './booking-routing.ts';
import { DispatchError } from './dispatch-read.ts';

export interface DispatchRoutingPort {
  distances(points: BookingPoint[]): Promise<(number | null)[][]>;
}
export class LocalDispatchRouting implements DispatchRoutingPort {
  async distances(points: BookingPoint[]) {
    return points.map((a) =>
      points.map((b) => {
        const lon = Math.abs(a.longitude - b.longitude),
          lat = Math.abs(a.latitude - b.latitude);
        return Math.round(
          111195 * (lat + Math.min(lon, 360 - lon) * Math.cos(((a.latitude + b.latitude) * Math.PI) / 360))
        );
      })
    );
  }
}
export class GoogleDispatchRouting implements DispatchRoutingPort {
  private readonly key: string;
  constructor(key: string) {
    this.key = key;
  }
  async distances(points: BookingPoint[]) {
    if (!this.key) throw new DispatchError('UNAVAILABLE', 'Google Routes credentials are unavailable.');
    const result: (number | null)[][] = points.map(() => points.map(() => null));
    for (let a = 0; a < points.length; a += 25)
      for (let b = 0; b < points.length; b += 25) {
        const waypoint = (p: BookingPoint) => ({ waypoint: { location: { latLng: p } } });
        const origins = points.slice(a, a + 25).map(waypoint),
          destinations = points.slice(b, b + 25).map(waypoint);
        let response: Response;
        try {
          response = await fetch('https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Goog-Api-Key': this.key,
              'X-Goog-FieldMask': 'originIndex,destinationIndex,status,condition,distanceMeters'
            },
            body: JSON.stringify({
              origins,
              destinations,
              travelMode: 'DRIVE',
              routingPreference: 'TRAFFIC_UNAWARE'
            }),
            signal: AbortSignal.timeout(6000)
          });
        } catch {
          throw new DispatchError('UNAVAILABLE', 'Road distance estimates are unavailable.');
        }
        if (!response.ok) throw new DispatchError('UNAVAILABLE', 'Road distance estimates are unavailable.');
        let rows: {
          originIndex?: number;
          destinationIndex?: number;
          condition?: string;
          distanceMeters?: number;
          status?: { code?: number };
        }[];
        try {
          rows = (await response.json()) as typeof rows;
        } catch {
          throw new DispatchError('UNAVAILABLE', 'The provider returned an unreadable route matrix.');
        }
        if (!Array.isArray(rows) || rows.length !== origins.length * destinations.length)
          throw new DispatchError('UNAVAILABLE', 'The provider returned an incomplete route matrix.');
        const seen = new Set<string>();
        for (const row of rows) {
          const i = row.originIndex ?? 0,
            j = row.destinationIndex ?? 0,
            k = i + '/' + j;
          if (
            !Number.isInteger(i) ||
            i < 0 ||
            i >= origins.length ||
            !Number.isInteger(j) ||
            j < 0 ||
            j >= destinations.length ||
            seen.has(k)
          )
            throw new DispatchError('UNAVAILABLE', 'The provider returned an invalid route matrix.');
          seen.add(k);
          const meters = row.distanceMeters ?? 0;
          if (
            row.condition === 'ROUTE_EXISTS' &&
            !row.status?.code &&
            Number.isSafeInteger(meters) &&
            meters >= 0
          )
            result[a + i][b + j] = meters;
          else if (row.condition !== 'ROUTE_NOT_FOUND')
            throw new DispatchError('UNAVAILABLE', 'A road distance could not be verified.');
        }
      }
    return result;
  }
}
export function dispatchRouter(): DispatchRoutingPort {
  if ((process.env.FSM_ROUTES_MODE ?? 'simulator') === 'simulator') return new LocalDispatchRouting();
  if (process.env.FSM_ROUTES_MODE === 'google')
    return new GoogleDispatchRouting(process.env.GOOGLE_ROUTES_API_KEY ?? '');
  throw new DispatchError('UNAVAILABLE', 'The route provider is unavailable.');
}

/** Exact open path for ordinary routes; larger rounds use a nearest feasible start and bounded two-opt improvement. */
export function routeOrder(matrix: (number | null)[][], first: number | null, last: number | null): number[] {
  const n = matrix.length;
  if (n < 2) return n ? [0] : [];
  const d = (i: number, j: number) => matrix[i][j] ?? Infinity;
  const length = (path: number[]) => path.slice(1).reduce((sum, v, i) => sum + d(path[i], v), 0);
  const starts = first === null ? Array.from({ length: n }, (_, i) => i).filter((i) => i !== last) : [first];
  if (n <= 13) {
    const full = (1 << n) - 1,
      cost = new Float64Array((full + 1) * n).fill(Infinity),
      prev = new Int16Array(cost.length).fill(-1);
    for (const i of starts) cost[(1 << i) * n + i] = 0;
    for (let mask = 1; mask < full; mask++)
      for (let from = 0; from < n; from++) {
        const current = cost[mask * n + from];
        if (!Number.isFinite(current)) continue;
        for (let to = 0; to < n; to++) {
          const bit = 1 << to,
            combined = mask | bit;
          if (mask & bit || (to === last && combined !== full)) continue;
          const v = current + d(from, to),
            index = combined * n + to;
          if (v < cost[index]) {
            cost[index] = v;
            prev[index] = from;
          }
        }
      }
    let end = last ?? 0;
    if (last === null) for (let j = 1; j < n; j++) if (cost[full * n + j] < cost[full * n + end]) end = j;
    if (!Number.isFinite(cost[full * n + end]))
      throw new DispatchError('CONFLICT', 'No driving route connects the selected visits.');
    const path: number[] = [];
    let mask = full;
    while (end >= 0) {
      path.push(end);
      const next = prev[mask * n + end];
      mask ^= 1 << end;
      end = next;
    }
    return path.reverse();
  }
  function nearest(start: number) {
    const path = [start],
      remaining = new Set(Array.from({ length: n }, (_, i) => i).filter((i) => i !== start && i !== last));
    while (remaining.size) {
      const from = path.at(-1)!;
      let next = -1,
        distance = Infinity;
      for (const node of remaining) {
        const road = d(from, node);
        if (road < distance) {
          next = node;
          distance = road;
        }
      }
      if (next < 0) return [];
      remaining.delete(next);
      path.push(next);
    }
    if (last !== null) path.push(last);
    return Number.isFinite(length(path)) ? path : [];
  }
  let path: number[] = [];
  for (const seed of starts) {
    path = nearest(seed);
    if (path.length) break;
  }
  if (!path.length) throw new DispatchError('CONFLICT', 'No driving route connects the selected visits.');
  // Directed road lengths differ by direction. Prefix sums let each reversal be evaluated
  // in constant time while preserving the first/last pins and avoiding unreachable edges.
  for (let pass = 0; pass < 3; pass++) {
    const delta = [0],
      unreachable = [0];
    for (let k = 1; k < n; k++) {
      const reverse = d(path[k], path[k - 1]);
      delta[k] = delta[k - 1] + (Number.isFinite(reverse) ? reverse - d(path[k - 1], path[k]) : 0);
      unreachable[k] = unreachable[k - 1] + (Number.isFinite(reverse) ? 0 : 1);
    }
    let best = 0,
      begin = -1,
      end = -1;
    for (let i = first === null ? 0 : 1; i < n - 1; i++)
      for (let j = i + 1; j < n - (last === null ? 0 : 1); j++) {
        if (unreachable[j] !== unreachable[i]) continue;
        const incoming = i ? d(path[i - 1], path[j]) - d(path[i - 1], path[i]) : 0;
        const outgoing = j < n - 1 ? d(path[i], path[j + 1]) - d(path[j], path[j + 1]) : 0;
        const difference = incoming + outgoing + delta[j] - delta[i];
        if (difference < best) {
          best = difference;
          begin = i;
          end = j;
        }
      }
    if (begin < 0) break;
    for (let a = begin, b = end; a < b; a++, b--) [path[a], path[b]] = [path[b], path[a]];
  }
  return path;
}
