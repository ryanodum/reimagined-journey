import { createHash } from 'node:crypto';

import type {
  ParcelAddress,
  ParcelFacts,
  PropertyDataPort,
  PropertyResearchPort,
} from '../../contracts/src/provider-ports.d.ts';
export type {
  ParcelAddress,
  ParcelFacts,
  PropertyDataPort,
  PropertyResearchPort,
} from '../../contracts/src/provider-ports.d.ts';
export class ProviderIssue extends Error {}
type Transport = typeof fetch;
type ObjectValue = Record<string, unknown>;
const plain = (v: unknown): ObjectValue =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as ObjectValue) : {};
function number(value: unknown, max: number): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max ? value : null;
}
function squareMetres(squareFeet: number | null) {
  return squareFeet === null ? null : Math.round(squareFeet * 0.09290304 * 100) / 100;
}
function us(address: ParcelAddress) {
  if (address.countryCode !== 'US')
    throw new ProviderIssue('Property data is available for US properties only.');
}
function key(text: string) {
  return createHash('sha256').update(text).digest('hex');
}
function addressString(a: ParcelAddress) {
  return [a.addressLine, a.city, [a.region, a.postalCode].filter(Boolean).join(' ')]
    .filter(Boolean)
    .join(', ');
}
export function simulatedPropertyData(): PropertyDataPort {
  return {
    provider: 'RentCast simulator',
    async lookup(address, now) {
      us(address);
      const fingerprint = key(addressString(address).trim().toLowerCase());
      const index = parseInt(fingerprint.slice(0, 8), 16);
      return {
        provider: this.provider,
        reference: 'fixture-' + fingerprint.slice(0, 20),
        homeValueMinor: String((180000 + (index % 780000)) * 100),
        livingAreaSqm: squareMetres(600 + (index % 4000)),
        builtYear: 1940 + (index % 75),
        lotAreaSqm: Math.round((300 + (index % 5000)) * 100) / 100,
        observedAt: now.toISOString(),
      };
    },
  };
}
export function rentCastPropertyData(apiKey: string, send: Transport = fetch): PropertyDataPort {
  if (!apiKey) throw new ProviderIssue('RentCast credentials are missing.');
  async function read(path: string, address: string) {
    const url = new URL('https://api.rentcast.io/v1/' + path);
    url.searchParams.set('address', address);
    let r: Response;
    try {
      r = await send(url, {
        headers: { 'X-Api-Key': apiKey, accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      throw new ProviderIssue('Property data could not be retrieved.');
    }
    if (r.status === 404) return null;
    if (!r.ok) throw new ProviderIssue('Property data is temporarily unavailable.');
    try {
      return (await r.json()) as unknown;
    } catch {
      throw new ProviderIssue('The property provider returned an unreadable result.');
    }
  }
  return {
    provider: 'RentCast',
    async lookup(address, now) {
      us(address);
      const location = addressString(address);
      const [records, avm] = await Promise.all([read('properties', location), read('avm/value', location)]);
      const record = plain(Array.isArray(records) && records.length === 1 ? records[0] : null);
      const report = plain(avm),
        subject = plain(report.subjectProperty);
      const reference =
        typeof record.id === 'string' ? record.id : typeof subject.id === 'string' ? subject.id : null;
      if (!reference) return null;
      const canUseEstimate = !record.id || record.id === subject.id;
      const price = canUseEstimate ? number(report.price, Number.MAX_SAFE_INTEGER / 100) : null;
      const year = number(
        record.yearBuilt ?? (canUseEstimate ? subject.yearBuilt : null),
        now.getUTCFullYear() + 1
      );
      const sqft = number(record.lotSize ?? (canUseEstimate ? subject.lotSize : null), 1e12);
      const living = number(record.squareFootage ?? (canUseEstimate ? subject.squareFootage : null), 1e12);
      if (price === null && year === null && sqft === null && living === null) return null;
      return {
        provider: this.provider,
        reference,
        homeValueMinor: price === null ? null : String(Math.round(price * 100)),
        builtYear: year && year >= 1400 && Number.isInteger(year) ? year : null,
        lotAreaSqm: squareMetres(sqft),
        livingAreaSqm: squareMetres(living),
        observedAt: now.toISOString(),
      };
    },
  };
}
export function simulatedPropertyResearch(): PropertyResearchPort {
  return {
    provider: 'Local property research',
    async answer(question, facts) {
      const terms = question.toLowerCase();
      const values: string[] = [];
      if (/value|worth|price|estimat/.test(terms) && facts.homeValueMinor !== null)
        values.push(
          'Estimated home value is ' +
            new Intl.NumberFormat('en-US', {
              style: 'currency',
              currency: 'USD',
              maximumFractionDigits: 0,
            }).format(Number(facts.homeValueMinor) / 100) +
            '.'
        );
      if (/year|built|age|old/.test(terms) && facts.builtYear !== null)
        values.push('The reported construction year is ' + facts.builtYear + '.');
      if (/area|lot|land|size|yard/.test(terms) && facts.lotAreaSqm !== null)
        values.push('The recorded lot area is ' + facts.lotAreaSqm.toLocaleString('en-US') + ' m².');
      if (/square feet|square foot|sq\.?\s*ft|living area|floor area/i.test(terms) && facts.livingAreaSqm != null)
        values.push('The recorded living area is ' + Math.round(facts.livingAreaSqm / 0.09290304).toLocaleString('en-US') + ' sq ft.');
      if (!values.length)
        values.push(
          'The available record covers construction year, estimated value, living area and lot area. It does not establish the requested detail.'
        );
      return {
        text: values.join(' '),
        model: 'local-property-v1',
        reference: 'answer-' + key(question + JSON.stringify(facts)).slice(0, 20),
      };
    },
  };
}
export function openAiPropertyResearch(
  apiKey: string,
  model: string,
  send: Transport = fetch
): PropertyResearchPort {
  if (!apiKey || !model) throw new ProviderIssue('Property research credentials or model are missing.');
  return {
    provider: 'OpenAI',
    async answer(question, facts) {
      const input = {
        question,
        source: {
          provider: facts.provider,
          estimatedValueMinorUSD: facts.homeValueMinor,
          builtYear: facts.builtYear,
          lotAreaSqm: facts.lotAreaSqm,
          livingAreaSqm: facts.livingAreaSqm,
          observedAt: facts.observedAt,
        },
      };
      let response: Response;
      try {
        response = await send('https://api.openai.com/v1/responses', {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(15000),
          headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json' },
          body: JSON.stringify({
            model,
            store: false,
            max_output_tokens: 500,
            instructions:
              'Answer the property question using only the supplied source fields. Explain unknowns. Do not infer occupants or unseen attributes. State estimates as estimates.',
            input: JSON.stringify(input),
          }),
        });
      } catch {
        throw new ProviderIssue('The research provider did not respond.');
      }
      if (!response.ok) throw new ProviderIssue('The research provider could not complete this request.');
      const result = plain(await response.json());
      const output = Array.isArray(result.output) ? result.output : [];
      const pieces: string[] = [];
      for (const item of output) {
        const msg = plain(item);
        if (msg.type !== 'message' || !Array.isArray(msg.content)) continue;
        for (const part of msg.content) {
          const content = plain(part);
          if (content.type === 'output_text' && typeof content.text === 'string') pieces.push(content.text);
        }
      }
      if (!pieces.length || typeof result.id !== 'string' || result.status !== 'completed')
        throw new ProviderIssue('The research provider did not return a complete answer.');
      return {
        text: pieces.join('\n').slice(0, 12000),
        model: typeof result.model === 'string' ? result.model : model,
        reference: result.id,
      };
    },
  };
}
export function propertyAdapters(environment: NodeJS.ProcessEnv = process.env) {
  const mode =
    environment.FSM_PROPERTY_MODE ?? (environment.NODE_ENV === 'production' ? 'production' : 'simulator');
  if (mode === 'simulator') return { data: simulatedPropertyData(), research: simulatedPropertyResearch() };
  if (mode !== 'production') throw new ProviderIssue('Unknown property integration mode.');
  return {
    get data() {
      return rentCastPropertyData(environment.RENTCAST_API_KEY ?? '');
    },
    get research() {
      return openAiPropertyResearch(
        environment.OPENAI_API_KEY ?? '',
        environment.FSM_PROPERTY_RESEARCH_MODEL ?? 'gpt-4.1-mini'
      );
    },
  };
}
