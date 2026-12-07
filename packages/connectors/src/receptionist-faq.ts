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
function plain(text: string) {
  return text
    .replace(/<[^<>]*>/g, ' ')
    .replace(
      /&(amp|lt|gt|nbsp|quot|#39);/g,
      (_, key: string) => ({ amp: '&', lt: '<', gt: '>', nbsp: ' ', quot: '"', '#39': "'" })[key]!
    )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 2400);
}
export function readFaqHTML(html: string) {
  if (html.length > maxHtml) throw new Error('Page exceeds import limit.');
  const items = new Set<string>();
  function add(q: unknown, a: unknown) {
    if (items.size === 40 || typeof q !== 'string' || typeof a !== 'string') return;
    const question = plain(q),
      answer = plain(a);
    if (question && answer) items.add(question + '\n' + answer);
  }
  const tag = /^\/?[a-z][a-z0-9-]*/i;
  let cursor = 0,
    question = '',
    answer = '';
  let field: 'summary' | 'details' | 'heading' | 'paragraph' | null = null;
  let inDetails = false;
  while (cursor < html.length && items.size < 40) {
    const start = html.indexOf('<', cursor);
    if (start < 0) break;
    const part = html.slice(cursor, Math.min(start, cursor + 4800));
    if (field === 'summary' || field === 'heading') question += part.slice(0, 4800 - question.length);
    if (field === 'details' || field === 'paragraph') answer += part.slice(0, 4800 - answer.length);
    const end = html.indexOf('>', start + 1);
    if (end < 0) break;
    cursor = end + 1;
    const markup = html.slice(start + 1, end);
    const name = tag.exec(markup)?.[0].toLowerCase();
    if (name === 'script' || name === 'style') {
      const close = name === 'script' ? /<\/script\s*>/gi : /<\/style\s*>/gi;
      close.lastIndex = cursor;
      const match = close.exec(html);
      if (!match) break;
      if (name === 'script' && /\btype\s*=\s*["']application\/ld\+json["']/i.test(markup)) {
        try {
          const json = JSON.parse(html.slice(cursor, match.index));
          const graph = Array.isArray(json)
            ? json
            : [json, ...(Array.isArray(json?.['@graph']) ? json['@graph'] : [])];
          for (const obj of graph)
            if ([obj?.['@type']].flat().includes('FAQPage'))
              for (const q of Array.isArray(obj.mainEntity) ? obj.mainEntity : [obj.mainEntity])
                add(q?.name, q?.acceptedAnswer?.text);
        } catch {
          /* Skip unrelated or malformed JSON-LD. */
        }
      }
      cursor = close.lastIndex;
    } else if (name === 'details') {
      inDetails = true;
      field = null;
      question = '';
      answer = '';
    } else if (inDetails && name === 'summary') field = 'summary';
    else if (inDetails && name === '/summary') field = 'details';
    else if (name === '/details') {
      if (inDetails) add(question, answer);
      inDetails = false;
      field = null;
      question = '';
    } else if (!inDetails && name && /^h[234]$/.test(name)) {
      field = 'heading';
      question = '';
      answer = '';
    } else if (field === 'heading' && name?.startsWith('/h')) {
      field = null;
      if (!question.trim().endsWith('?')) question = '';
    } else if (!inDetails && name === 'p' && question) field = 'paragraph';
    else if (field === 'paragraph' && name === '/p') {
      add(question, answer);
      field = null;
      question = '';
    } else if (field === 'details' || field === 'paragraph') answer = (answer + ' ').slice(0, 4800);
  }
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
          },
        },
        (response) => {
          if (response.statusCode !== 200 || !/^text\/html\b/i.test(response.headers['content-type'] ?? '')) {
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
  },
};
