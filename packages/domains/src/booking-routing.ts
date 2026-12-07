export interface BookingPoint {
  latitude: number;
  longitude: number;
}
export interface BookingRoutes {
  // Only pure, always-available estimates may skip later dates in a search batch.
  readonly infallibleCoordinateEstimate?: true;
  // null means the provider found no driveable path. Errors mean its estimate is unavailable.
  seconds(from: BookingPoint, to: BookingPoint): Promise<number | null>;
}

export class LocalBookingRoutes implements BookingRoutes {
  readonly infallibleCoordinateEstimate = true;

  async path(from: BookingPoint, to: BookingPoint): Promise<BookingPoint[]> {
    return [from, { latitude: to.latitude, longitude: from.longitude }, to];
  }

  async seconds(from: BookingPoint, to: BookingPoint): Promise<number> {
    // A deterministic street grid with east/west and north/south corridors. Use
    // the shortest angular distance at the date line and latitude-adjusted lengths.
    const northKm = Math.abs(from.latitude - to.latitude) * 111.195;
    const lonGap = Math.abs(from.longitude - to.longitude);
    const eastKm =
      Math.min(lonGap, 360 - lonGap) * 111.195 * Math.cos(((from.latitude + to.latitude) * Math.PI) / 360);
    return Math.ceil((northKm / 37 + eastKm / 31) * 3600);
  }
}

export class GoogleBookingRoutes implements BookingRoutes {
  private apiKey: string;
  constructor(apiKey: string) {
    if (!apiKey) throw new Error('GOOGLE_ROUTES_API_KEY is required for Google driving estimates');
    this.apiKey = apiKey;
  }
  private async route(from: BookingPoint, to: BookingPoint, geometry = false) {
    const waypoint = ({ latitude, longitude }: BookingPoint) => ({ location: { latLng: { latitude, longitude } } });
    const result = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': this.apiKey,
        'X-Goog-FieldMask': geometry ? 'routes.polyline.geoJsonLinestring' : 'routes.duration'
      },
      body: JSON.stringify({
        ...(geometry ? { polylineEncoding: 'GEO_JSON_LINESTRING' } : {}),
        origin: waypoint(from),
        destination: waypoint(to),
        travelMode: 'DRIVE',
        routingPreference: 'TRAFFIC_UNAWARE'
      }),
      signal: AbortSignal.timeout(4500)
    });
    if (!result.ok) throw new Error('Driving estimate provider unavailable');
    const data = (await result.json()) as {
      routes?: { duration?: string; polyline?: { geoJsonLinestring?: { coordinates?: number[][] } } }[];
    };
    return data.routes?.[0];
  }
  async path(from: BookingPoint, to: BookingPoint): Promise<BookingPoint[]> {
    const route = await this.route(from, to, true);
    return (route?.polyline?.geoJsonLinestring?.coordinates ?? []).map(([longitude, latitude]) => ({ latitude, longitude }));
  }
  async seconds(from: BookingPoint, to: BookingPoint): Promise<number | null> {
    const route = await this.route(from, to);
    if (!route) return null;
    const match = /^(\d+(?:\.\d+)?)s$/.exec(route.duration ?? '');
    if (!match) throw new Error('Invalid provider driving duration');
    return Math.ceil(Number(match[1]));
  }
}
export function configuredBookingRoutes() {
  const mode = process.env.FSM_ROUTES_MODE ?? 'simulator';
  if (mode === 'simulator') return new LocalBookingRoutes();
  if (mode === 'google') return new GoogleBookingRoutes(process.env.GOOGLE_ROUTES_API_KEY ?? '');
  throw new Error('FSM_ROUTES_MODE must be simulator or google');
}
