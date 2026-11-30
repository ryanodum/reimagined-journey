import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request } from 'node:https';
import { routable } from './developer-events.ts';

const maxHtml = 750_000;
export function faqUrl(input: string) {
  const u = new URL(input);
  if (
    input.length > 2048 ||
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    u.hash ||
    u.port ||
    !u.hostname.includes('.') ||
    isIP(u.hostname)
  )
    throw new Error('Choose a public HTTPS website page.');
  return u;
}
function plain(s: string) {
  return s
    .replace(/<[^>]{0,1024}>/g, ' ')
    .replace(
      /&(amp|lt|gt|nbsp|quot|#39);/g,
      (_, key: string) => ({ amp: '&', lt: '<', gt: '>', nbsp: ' ', quot: '"', '#39': "'" })[key]!
    )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 2400);
}
export function readFaqHTML(html: string) {
  const items = new Set<string>();
  function add(question: unknown, answer: unknown) {
    if (items.size >= 40 || typeof question !== 'string' || typeof answer !== 'string') return;
    const q = plain(question),
      a = plain(answer);
    if (q && a) items.add(q + '\n' + a);
  }
  for (const hit of html.matchAll(
    /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi
  )) {
    try {
      const json = JSON.parse(hit[1]),
        graphs = Array.isArray(json)
          ? json
          : [json, ...(Array.isArray(json?.['@graph']) ? json['@graph'] : [])];
      for (const obj of graphs)
        if ([obj?.['@type']].flat().includes('FAQPage'))
          for (const q of Array.isArray(obj.mainEntity) ? obj.mainEntity : [obj.mainEntity])
            add(q?.name, q?.acceptedAnswer?.text);
    } catch {
      /* An unrelated invalid JSON-LD block can coexist with valid FAQ markup. */
    }
  }
  const content = html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  for (const hit of content.matchAll(
    /<details\b[^>]*>\s*<summary\b[^>]*>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/gi
  ))
    add(hit[1], hit[2]);
  for (const hit of content.matchAll(
    /<h[234]\b[^>]*>([^<>]{2,200}\?)<\/h[234]>\s*<p\b[^>]*>([\s\S]*?)<\/p>/gi
  ))
    add(hit[1], hit[2]);
  return [...items];
}
export interface FaqSource {
  read(url: URL): Promise<string[]>;
}
export const publicFaqSource: FaqSource = {
  async read(url) {
    const addresses = await lookup(url.hostname, { all: true });
    if (!addresses.length || addresses.some((x) => !routable(x.address)))
      throw new Error('Website address unavailable.');
    const first = addresses[0];
    const html = await new Promise<string>((resolve, reject) => {
      const req = request(
        url,
        {
          method: 'GET',
          headers: { accept: 'text/html', 'user-agent': 'Fieldwork FAQ import' },
          agent: false,
          signal: AbortSignal.timeout(5000),
          lookup(_h, o, cb) {
            if (o.all) cb(null, [first]);
            else cb(null, first.address, first.family);
          }
        },
        (response) => {
          if (
            response.statusCode !== 200 ||
            !/^text\/html\b/i.test(response.headers['content-type'] ?? '')
          ) {
            response.destroy();
            reject(new Error('The URL must directly serve an HTML page.'));
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', (b: Buffer) => {
            size += b.length;
            if (size > maxHtml) {
              response.destroy(new Error('Page exceeds import limit.'));
              return;
            }
            chunks.push(b);
          });
          response.on('error', reject);
          response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        }
      );
      req.on('error', reject);
      req.end();
    });
    return readFaqHTML(html);
  }
};
