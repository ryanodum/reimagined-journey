import type { Context, MapsPort, Result } from '@fsm/contracts/provider-ports';

// Bump an entry to the end on access; never extend its original expiry.
export class MapsCache<T> {
  private entries = new Map<string,{value:T;expires:number}>();
  get(key:string):T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    if (entry.expires <= Date.now()) return;
    this.entries.set(key,entry);
    return entry.value;
  }
  set(key:string,value:T) {
    this.entries.delete(key);
    if (this.entries.size >= 5000) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key,{value,expires:Date.now()+86400000});
  }
}
export interface Place {
  point: { latitude: number; longitude: number };
  address: string;
  line: string;
  city: string;
  region: string;
  country: string;
  postalCode: string;
}
export interface AddressPort extends Pick<MapsPort, 'autocomplete'> {
  place(ctx: Context, args: { placeId: string; session: string }): Promise<Result<Place>>;
}

export function configuredPlaces(): AddressPort {
  const mode =
    process.env.FSM_PLACES_MODE ?? (process.env.NODE_ENV === 'production' ? 'production' : 'simulator');
  if (mode === 'simulator') return localPlaces();
  if (mode === 'production') return googlePlaces(process.env.GOOGLE_PLACES_API_KEY ?? '');
  throw new Error('Invalid FSM_PLACES_MODE');
}

const cache = new MapsCache<Place['point']>();
export type GeocodeAddress = Pick<Place,'country'|'city'|'line'> & Partial<Pick<Place,'region'|'postalCode'>>;
export async function geocodeAddress(ctx:Context,address:GeocodeAddress,session:string) {
  const key = JSON.stringify([process.env.FSM_PLACES_MODE ?? process.env.NODE_ENV,
    ...[address.country,address.region,address.postalCode,address.city,address.line].map(s=>s?.trim().toLowerCase().replace(/\s+/g,' ') ?? '')]);
  const point = cache.get(key);
  if (point) return {point};
  const places = configuredPlaces();
  const {line,city,region,postalCode,country}=address;
  const normalized=(s:string)=>s.toLowerCase().trim().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
  const street=line.replace(/(?:,?\s+(?:apt\.?|apartment|suite|ste\.?|unit)\s*#?\s*[a-z0-9-]+|,?\s+#[a-z0-9-]+)$/i,'');
  const suffixes:Record<string,string>={st:'street',rd:'road',ave:'avenue',blvd:'boulevard',ln:'lane',dr:'drive',ct:'court'};
  const streetKey=(value:string)=>normalized(value).replace(/\b(st|rd|ave|blvd|ln|dr|ct)$/i,abbr=>suffixes[abbr]);
  const search=await places.autocomplete(ctx,{input:[street,city,region,postalCode].filter(Boolean).join(' '),countries:[country],session});
  if (!search.ok) return {mapCenter:null};
  for (const suggestion of search.value.suggestions.slice(0,3)) {
    const result=await places.place(ctx,{placeId:suggestion.placeId,session});
    if (!result.ok) return {mapCenter:null};
    if ( result.value.country===country && normalized(result.value.city)===normalized(city) &&
        streetKey(result.value.line)===streetKey(street) && (!postalCode || normalized(postalCode)===normalized(result.value.postalCode)))
    {
      cache.set(key,result.value.point);
      return {point:result.value.point};
    }
  }
  // A locality result only centers the map. The homeowner chooses the actual property pin.
  const locality=await places.autocomplete(ctx,{input:[city,region].filter(Boolean).join(' '),countries:[country],session});
  const suggestion=locality.ok && locality.value.suggestions[0];
  const center=suggestion && await places.place(ctx,{placeId:suggestion.placeId,session});
  return {mapCenter:center && center.ok ? center.value.point : null};
}

const burlington = { city: 'Burlington', region: 'VT', country: 'US', postalCode: '05401' };
const catalog: Record<string, Place> = Object.fromEntries(
  [
    ['burlington-main', '1 Main Street', 44.47553, -73.21963],
    ['burlington-pine', '20 Pine Street', 44.47914, -73.21731],
    ['burlington-college', '11 College Street', 44.47739, -73.22018],
    ['montpelier-state', '115 State Street', 44.26254, -72.58061]
  ].map(([id, line, latitude, longitude]) => {
    const location =
      id === 'montpelier-state' ? { ...burlington, city: 'Montpelier', postalCode: '05602' } : burlington;
    return [
      id,
      {
        ...location,
        line: String(line),
        address: `${line}, ${location.city}, VT ${location.postalCode}, USA`,
        point: { latitude: Number(latitude), longitude: Number(longitude) }
      }
    ];
  })
);

export function localPlaces(): AddressPort {
  return {
    async autocomplete(ctx, { input, countries }) {
      const words = input.toLowerCase().trim().split(/\s+/);
      const suggestions = Object.entries(catalog)
        .filter(
          ([, place]) =>
            (!countries.length || countries.includes(place.country)) &&
            words.every((word) => place.address.toLowerCase().includes(word))
        )
        .map(([placeId, place]) => ({ placeId, label: place.address }));
      return { ok: true, value: { suggestions }, externalRequestId: ctx.correlationId };
    },
    async place(ctx, { placeId }) {
      const value = Object.hasOwn(catalog, placeId) && catalog[placeId];
      return value
        ? { ok: true, value, externalRequestId: ctx.correlationId }
        : { ok: false, code: 'invalid_input' };
    }
  };
}

interface Prediction {
  placePrediction?: { placeId?: string; text?: { text?: string } };
}
interface Details {
  formattedAddress?: string;
  location?: { latitude: number; longitude: number };
  addressComponents?: { longText: string; shortText: string; types: string[] }[];
}
export function googlePlaces(apiKey: string, transport: typeof fetch = fetch): AddressPort {
  if (!apiKey) throw new Error('Google Places requires a server-side API key');
  async function call<T>(ctx: Context, path: string, fieldMask: string, body?: object): Promise<Result<T>> {
    const timeout = Math.min(8000, Date.parse(ctx.deadline) - Date.now());
    if (!Number.isFinite(timeout) || timeout <= 0) return { ok: false, code: 'unavailable' };
    try {
      const response = await transport('https://places.googleapis.com/v1/' + path, {
        method: body ? 'POST' : 'GET',
        headers: {
          'x-goog-api-key': apiKey,
          'x-goog-fieldmask': fieldMask,
          'content-type': 'application/json'
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeout),
        redirect: 'error'
      });
      if (!response.ok) {
        return {
          ok: false,
          code:
            response.status === 429
              ? 'throttled'
              : response.status === 400 || response.status === 404
                ? 'invalid_input'
                : 'unavailable'
        };
      }
      return {
        ok: true,
        value: (await response.json()) as T,
        externalRequestId: response.headers.get('x-request-id') ?? ctx.correlationId
      };
    } catch {
      return { ok: false, code: 'unavailable' };
    }
  }
  return {
    async autocomplete(ctx, { input, countries, session }) {
      const result = await call<{ suggestions?: Prediction[] }>(
        ctx,
        'places:autocomplete',
        'suggestions.placePrediction.placeId,suggestions.placePrediction.text.text',
        {
          input,
          sessionToken: session,
          ...(countries.length ? { includedRegionCodes: countries.map((c) => c.toLowerCase()) } : {})
        }
      );
      if (!result.ok) return result;
      const suggestions = (result.value.suggestions ?? []).flatMap(({ placePrediction: p }) =>
        p?.placeId && p.text?.text ? [{ placeId: p.placeId, label: p.text.text }] : []
      );
      return { ...result, value: { suggestions } };
    },
    async place(ctx, { placeId, session }) {
      const result = await call<Details>(
        ctx,
        `places/${encodeURIComponent(placeId)}?sessionToken=${encodeURIComponent(session)}`,
        'formattedAddress,location,addressComponents'
      );
      if (!result.ok) return result;
      const raw = result.value;
      const component = (key: string, short = false) => {
        const part = raw.addressComponents?.find((c) => c.types.includes(key));
        return (short ? part?.shortText : part?.longText) ?? '';
      };
      if (
        !raw.location ||
        !Number.isFinite(raw.location.latitude) ||
        !Number.isFinite(raw.location.longitude) ||
        !raw.formattedAddress
      ) {
        return { ok: false, code: 'invalid_input' };
      }
      return {
        ...result,
        value: {
          point: raw.location,
          address: raw.formattedAddress,
          line:
            [component('street_number'), component('route')].filter(Boolean).join(' ') ||
            raw.formattedAddress.split(',')[0],
          city: component('locality') || component('postal_town') || component('sublocality'),
          region: component('administrative_area_level_1', true),
          country: component('country', true),
          postalCode: component('postal_code')
        }
      };
    }
  };
}
