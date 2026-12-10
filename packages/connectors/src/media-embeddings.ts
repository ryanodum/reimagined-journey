import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ort from 'onnxruntime-web';

export interface EmbeddingImage {
  jpeg: Buffer;
  rgb227: Uint8Array;
}
export interface MediaEmbeddings {
  readonly revision: string;
  embedPhoto(tenantId: string, image: EmbeddingImage): Promise<number[]>;
  embedQuery(tenantId: string, query: string): Promise<number[]>;
}
export const embeddingDimensions = 768;
export const localMediaRevision = 'squeezenet-1.1:30aa084e:wordnet-3.0:colors-v1';
function normalize(values: number[]) {
  if (values.length !== embeddingDimensions || !values.every(Number.isFinite))
    throw new Error('Invalid embedding');
  const length = Math.sqrt(values.reduce((total, n) => total + n * n, 0));
  if (!length) throw new Error('Empty embedding');
  return values.map((n) => n / length);
}
const ignored = new Set(
  'a an the of for is in on by image images photo photos picture with and to or find show me depicts object entity physical organism artifact instrumentality whole living thing unit abstraction'.split(
    ' '
  )
);
function tokens(text: string) {
  const words =
    text
      .toLowerCase()
      .normalize('NFKC')
      .match(/[\p{L}\p{N}]+/gu) ?? [];
  return words
    .filter((w) => !ignored.has(w))
    .map((w) =>
      w.endsWith('ies') && w.length > 4
        ? w.slice(0, -3) + 'y'
        : w.endsWith('s') && w.length > 3 && !w.endsWith('ss')
          ? w.slice(0, -1)
          : w
    );
}
function add(vector: number[], word: string, weight: number) {
  const hash = createHash('sha256').update(word).digest(),
    index = hash.readUInt16BE(0) % embeddingDimensions;
  vector[index] += (hash[2] & 1 ? 1 : -1) * weight;
}
function shade(r: number, g: number, b: number) {
  const high = Math.max(r, g, b),
    low = Math.min(r, g, b),
    range = high - low;
  if (high < 45) return 'black';
  if (range < 20) return high > 212 ? 'white' : 'gray';
  const hue =
    ((high === r ? (g - b) / range : high === g ? 2 + (b - r) / range : 4 + (r - g) / range) * 60 + 360) %
    360;
  if (high > 164 && r > g && b > g && range < 100) return 'pink';
  if (hue < 20 || hue >= 342) return 'red';
  if (hue < 48) return high < 147 ? 'brown' : 'orange';
  if (hue < 68) return 'yellow';
  if (hue < 160) return 'green';
  if (hue < 195) return 'cyan';
  if (hue < 257) return 'blue';
  if (hue < 310) return 'purple';
  return 'pink';
}
const base = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../models/squeezenet');
type Classifier = { session: ort.InferenceSession; concepts: string[][][] };
let loaded: Promise<Classifier> | undefined;
async function classifier(): Promise<Classifier> {
  if (!loaded)
    loaded = (async () => {
      const [model, taxonomy] = await Promise.all([
        readFile(path.join(base, 'squeezenet-1.1.onnx')),
        readFile(path.join(base, 'concepts.json'), 'utf8')
      ]);
      if (
        createHash('sha256').update(model).digest('hex') !==
        '30aa084e6a007d570165b77a59e334c7feba516f2ec3af348fe9e340177fdb3a'
      )
        throw new Error('Local classifier checksum mismatch');
      ort.env.wasm.numThreads = 1;
      const session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'] });
      const concepts = JSON.parse(taxonomy) as string[][][];
      if (concepts.length !== 1000) throw new Error('Invalid class dictionary');
      return { session, concepts };
    })().catch((error) => {
      loaded = undefined;
      throw error;
    });
  return loaded;
}
export class LocalMediaEmbeddings implements MediaEmbeddings {
  readonly revision = localMediaRevision;
  async embedQuery(_tenantId: string, query: string) {
    const terms = tokens(query),
      vector = Array<number>(embeddingDimensions).fill(0);
    for (const word of new Set(terms.length ? terms : [query.trim().toLowerCase()])) add(vector, word, 1);
    return normalize(vector);
  }
  async embedPhoto(_tenantId: string, image: EmbeddingImage) {
    const pixels = 227 * 227;
    if (image.rgb227.length !== pixels * 3) throw new Error('Expected a normalized 227 pixel RGB frame.');
    const channels = new Float32Array(pixels * 3),
      counts = new Map<string, number>();
    for (let i = 0; i < pixels; i++) {
      const r = image.rgb227[3 * i],
        g = image.rgb227[3 * i + 1],
        b = image.rgb227[3 * i + 2];
      channels[i] = b - 104;
      channels[pixels + i] = g - 117;
      channels[2 * pixels + i] = r - 123;
      const color = shade(r, g, b);
      counts.set(color, (counts.get(color) ?? 0) + 1);
    }
    const { session, concepts } = await classifier(),
      result = await session.run({ image: new ort.Tensor('float32', channels, [1, 3, 227, 227]) });
    const scores = Array.from(result.probabilities.data as Float32Array, (score, index) => ({ score, index }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 32);
    const vector = Array<number>(embeddingDimensions).fill(0);
    for (const { score, index } of scores) {
      for (const [depth, names] of concepts[index].entries()) {
        const words = new Set(names.flatMap(tokens));
        for (const word of words)
          add(vector, word, (Math.sqrt(score) * Math.pow(0.67, depth)) / Math.sqrt(Math.max(1, words.size)));
      }
    }
    for (const [color, count] of counts) {
      const proportion = count / pixels;
      if (proportion > 0.045) add(vector, color, 1.8 * Math.sqrt(proportion));
    }
    return normalize(vector);
  }
}
// Only text vectors are reusable. Tenant authorization, media ranking and visibility
// are always evaluated by the caller for the current request.
const queryVectors = new Map<string, { expiresAt: number; vector: Promise<number[]> }>();
const queryTtlMs = 5 * 60_000;
const maxQueryVectors = 256;

export class GeminiMediaEmbeddings implements MediaEmbeddings {
  readonly revision = 'gemini-embedding-2:768:v1';
  private token(tenant: string) {
    let keys: Record<string, string>;
    try {
      keys = JSON.parse(process.env.FSM_MEDIA_EMBEDDING_KEYS ?? '{}');
    } catch {
      throw new Error('Invalid media embedding account configuration.');
    }
    const key = keys[tenant];
    if (typeof key !== 'string' || !key) throw new Error('Gemini is not configured for this account.');
    return key;
  }
  private async call(
    apiKey: string,
    parts: ({ text: string } | { inlineData: { mimeType: string; data: string } })[]
  ) {
    const result = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:embedContent',
      {
        method: 'POST',
        headers: { 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
        redirect: 'error',
        body: JSON.stringify({
          model: 'models/gemini-embedding-2',
          content: { parts },
          outputDimensionality: embeddingDimensions
        }),
        signal: AbortSignal.timeout(18000)
      }
    );
    if (!result.ok) throw new Error('Embedding provider returned HTTP ' + result.status);
    const body = (await result.json()) as { embedding?: { values?: number[] } };
    return normalize(body.embedding?.values ?? []);
  }
  async embedPhoto(t: string, image: EmbeddingImage) {
    return this.call(this.token(t), [{ inlineData: { mimeType: 'image/jpeg', data: image.jpeg.toString('base64') } }]);
  }
  async embedQuery(t: string, query: string) {
    const apiKey = this.token(t);
    const text = 'task: search result | query: ' + query;
    const key = createHash('sha256').update(JSON.stringify([t, apiKey, this.revision, text])).digest('hex');
    const now = Date.now();
    let entry = queryVectors.get(key);
    if (!entry || entry.expiresAt <= now) {
      const vector = this.call(apiKey, [{ text }]);
      entry = { expiresAt: now + queryTtlMs, vector };
      if (!queryVectors.has(key) && queryVectors.size >= maxQueryVectors) {
        const oldest = queryVectors.keys().next().value;
        if (oldest !== undefined) queryVectors.delete(oldest);
      }
    }
    queryVectors.delete(key);
    queryVectors.set(key, entry);
    try {
      return [...await entry.vector];
    } catch (error) {
      if (queryVectors.get(key) === entry) queryVectors.delete(key);
      throw error;
    }
  }
}
export function mediaEmbeddings(): MediaEmbeddings {
  const mode = process.env.FSM_MEDIA_EMBEDDINGS_MODE ?? 'simulator';
  if (mode === 'disabled') {
    const zeroVector = async () => Array<number>(embeddingDimensions).fill(0);
    return { revision: 'disabled', embedPhoto: zeroVector, embedQuery: zeroVector };
  }
  if (mode === 'production') return new GeminiMediaEmbeddings();
  if (mode === 'simulator' && process.env.NODE_ENV !== 'production') return new LocalMediaEmbeddings();
  throw new Error('Select a configured media embeddings mode.');
}
