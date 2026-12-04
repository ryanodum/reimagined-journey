import type { Context, MapsPort, Result } from '@fsm/contracts/provider-ports';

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
