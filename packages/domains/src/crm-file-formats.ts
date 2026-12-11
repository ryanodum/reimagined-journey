import { clientImportMaxBytes, clientAliases, decodeCsv, detectSource, mapHeaders, type SourceFormat } from '../../contracts/src/competitor-csv.ts';
export * from '../../contracts/src/competitor-csv.ts';
import { CrmError } from './crm.ts';

export type Format = 'csv' | 'tsv' | 'psv' | 'vcard';
export interface ColumnMap {
  header: string;
  field: string;
}
export type Row = Record<string, string>;
export const fields = [
  'clientId',
  'groupKey',
  'displayName',
  'kind',
  'lifecycle',
  'archived',
  'email',
  'phone',
  'addressLine',
  'city',
  'region',
  'postalCode',
  'countryCode',
  'tags',
  'openingBalanceMinor',
  'contacts',
  'properties',
  'customFields',
  'encoding'
] as const;
const names = new Set<string>(fields);
const spreadsheetTrigger = /^(?:\s*[=+@-]|['\t\r\n])/;
export function invalid(message: string): never {
  throw new CrmError('INVALID_INPUT', message);
}
export class ClientFileTooLarge extends CrmError {
  constructor() { super('INVALID_INPUT', 'Upload exceeds the maximum allowed file size.'); }
}
// Assisted migration files have their own database byte-length constraint.
export function decodeSource(encoded: string, maxBytes = 2_499_999): Buffer {
  if (typeof encoded !== 'string' || !encoded.length) invalid('Upload a nonempty file.');
  if (encoded.length > 4 * Math.ceil(maxBytes / 3)) throw new ClientFileTooLarge();
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > maxBytes) throw new ClientFileTooLarge();
  if (bytes.toString('base64') !== encoded) invalid('Expected canonical base64.');
  return bytes;
}
export function utf8(bytes: Buffer): string {
  return decodeCsv(bytes);
}
export function delimiter(format: Format) {
  return format === 'csv' ? ',' : format === 'tsv' ? '\t' : '|';
}

export function parseTable(s: string, sep: string, limit = 5000): string[][] {
  const records: string[][] = [];
  let row: string[] = [],
    cell = '',
    quoted = false,
    afterQuote = false;
  function add() {
    row.push(cell);
    cell = '';
    afterQuote = false;
  }
  function newline() {
    add();
    if (row.length !== 1 || row[0] !== '') records.push(row);
    row = [];
    if (records.length > limit + 1) invalid('Import supports at most ' + limit.toLocaleString('en-US') + ' data rows.');
  }
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = false;
          afterQuote = true;
        }
      } else cell += c;
      continue;
    }
    if (c === sep) {
      add();
      continue;
    }
    if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      newline();
      continue;
    }
    if (afterQuote) invalid('Unexpected data after closing quotation mark.');
    if (c === '"') {
      if (cell) invalid('Quotes in an unquoted field are invalid.');
      quoted = true;
    } else cell += c;
  }
  if (quoted) invalid('Unterminated quoted field.');
  if (cell || afterQuote || row.length) newline();
  return records;
}

const escapeCard = (s: string) =>
  s
    .replaceAll('\\', '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replaceAll(';', '\\;')
    .replaceAll(',', '\\,');
function splitEscaped(v: string, sep: string): string[] {
  const out: string[] = [];
  let part = '';
  for (let i = 0; i < v.length; i++) {
    const c = v[i];
    if (c === '\\' && i + 1 < v.length) {
      part += c + v[++i];
      continue;
    }
    if (c === sep) {
      out.push(part);
      part = '';
    } else part += c;
  }
  out.push(part);
  return out;
}
const unescapeCard = (v: string) =>
  v.replace(/\\([nN,;\\])/g, (_, c: string) => (c.toLowerCase() === 'n' ? '\n' : c));
function parseCards(text: string): Row[] {
  const unfolded = text.replace(/\r\n[ \t]|\n[ \t]/g, '').split(/\r\n|\n|\r/);
  const rows: Row[] = [];
  let card: Row | undefined,
    extended: Row | undefined,
    methods: { kind: string; value: string }[] = [],
    props: Record<string, unknown>[] = [],
    version = '';
  for (const line of unfolded) {
    if (!line) continue;
    if (line.toUpperCase() === 'BEGIN:VCARD') {
      if (card) invalid('Nested vCard.');
      card = {};
      extended = undefined;
      methods = [];
      props = [];
      version = '';
      continue;
    }
    if (!card) invalid('Expected BEGIN:VCARD.');
    if (line.toUpperCase() === 'END:VCARD') {
      if (version !== '3.0' && version !== '4.0') invalid('Supported vCard versions are 3.0 and 4.0.');
      if (!extended) {
        if (!card.displayName) invalid('vCard requires a formatted name.');
        card.contacts = JSON.stringify([{ displayName: card.displayName, methods }]);
        card.properties = JSON.stringify(props);
      }
      if (extended) {
        // Standard fields carry user edits. Keep FSM-only contact and property attributes.
        const contacts: {displayName:string;methods:{kind:string;value:string}[]}[] = JSON.parse(extended.contacts || '[]');
        const byKind = new Map(['email','phone'].map(kind=>[kind,methods.filter(m=>m.kind===kind)]));
        for (const contact of contacts) {
          contact.methods = contact.methods.flatMap(m=>{
            const edited=byKind.get(m.kind)?.shift();
            return edited ? [{...m,value:edited.value}] : [];
          });
        }
        for (const extra of byKind.values()) {
          if (!extra.length) continue;
          if (!contacts.length) contacts.push({displayName:card.displayName,methods:[]});
          contacts[0].methods.push(...extra);
        }
        const originals:Record<string,unknown>[]=JSON.parse(extended.properties || '[]');
        card.contacts=JSON.stringify(contacts);
        const addressKey = (p: Record<string, unknown>) => JSON.stringify(
          ['addressLine', 'city', 'region', 'postalCode', 'countryCode'].map(
            key => String(p[key] ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
          )
        );
        const byAddress = new Map<string, Record<string, unknown> | null>();
        for (const original of originals) {
          const key = addressKey(original);
          byAddress.set(key, byAddress.has(key) ? null : original);
        }
        card.properties = JSON.stringify(props.map(property => {
          const key = addressKey(property);
          const original = byAddress.get(key);
          byAddress.delete(key);
          return { ...original, ...property };
        }));
      }
      rows.push({ ...extended, ...card });
      if (rows.length > 5000) invalid('Import supports at most 5,000 cards.');
      card = undefined;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon < 1) invalid('Invalid vCard attribute.');
    const raw = line.slice(colon + 1),
      attr = line.slice(0, colon).split(';')[0].split('.').at(-1)?.toUpperCase();
    if (attr === 'VERSION') version = raw;
    if (attr === 'KIND' && raw.toLowerCase() === 'org') card.kind = 'company';
    if (attr === 'UID' && /^urn:uuid:[a-f0-9-]{36}$/i.test(raw)) card.clientId = raw.slice(9).toLowerCase();
    if (attr === 'FN') card.displayName = unescapeCard(raw);
    if (attr === 'ORG' && !card.displayName) {
      card.kind = 'company';
      card.displayName = unescapeCard(splitEscaped(raw, ';')[0]);
    }
    if (attr === 'EMAIL' || attr === 'TEL')
      methods.push({
        kind: attr === 'EMAIL' ? 'email' : 'phone',
        value: unescapeCard(raw).replace(/^(?:tel:|mailto:)/i, '')
      });
    if (attr === 'CATEGORIES') card.tags = JSON.stringify(splitEscaped(raw, ',').map(unescapeCard));
    if (attr === 'ADR') {
      const parts = splitEscaped(raw, ';').map(unescapeCard);
      if (parts.length !== 7) invalid('Invalid vCard address.');
      props.push({
        addressLine: [parts[0], parts[1], parts[2]].filter(Boolean).join(', '),
        city: parts[3],
        region: parts[4],
        postalCode: parts[5],
        countryCode: parts[6]
      });
    }
    if (attr === 'X-FSM-CLIENT') {
      if (extended) invalid('Duplicate structured vCard data.');
      let value: unknown;
      try {
        value = JSON.parse(utf8(decodeSource(raw, clientImportMaxBytes)));
      } catch {
        invalid('Invalid structured vCard data.');
      }
      if (
        !value ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        Object.entries(value).some(([k, v]) => !names.has(k) || typeof v !== 'string')
      )
        invalid('Invalid vCard client fields.');
      extended = value as Row;
    }
  }
  if (card) invalid('Unterminated vCard.');
  return rows;
}
export function parseImport(
  source: Buffer,
  format: Format,
  mapping: readonly ColumnMap[] = [],
  limit = 5000,
  sourceFormat: SourceFormat = 'auto',
  rawRows?: string[][]
): Row[] {
  const s = utf8(source);
  if (s.includes('\0')) invalid('Unexpected NUL in text file.');
  if (!['csv', 'tsv', 'psv', 'vcard'].includes(format)) invalid('Unsupported file format.');
  if (format === 'vcard') {
    if (mapping.length) invalid('Header mapping is only valid for delimited files.');
    return parseCards(s);
  }
  const [head, ...data] = parseTable(s, delimiter(format), limit);
  if (!head || !data.length) invalid('Supply a header and at least one data row.');
  const detected = detectSource(head, fields, sourceFormat);
  const mapped = mapHeaders(head, fields, clientAliases);
  if (rawRows) rawRows.push(...data);
  const targets = new Set<string>([...fields, ...Object.keys(clientAliases)]);
  const alias = new Map<string, string>();
  for (const m of mapping) {
    if (!m || !head.includes(m.header) || (m.field !== '' && !targets.has(m.field)) || alias.has(m.header))
      invalid('Invalid or duplicate column mapping.');
    alias.set(m.header, m.field);
  }
  const replaced = head.map((k, i) => alias.get(k) ?? (detected === 'fieldwork' ? k.trim() : mapped[i]));
  const selected = replaced.filter(Boolean);
  if (
    !selected.length ||
    selected.some((k) => !targets.has(k)) ||
    head.some((k) => /^lead[ _-]?source$/i.test(k) && !alias.has(k)) ||
    new Set(selected).size !== selected.length
  )
    invalid('Map every source column to one supported field. Custom lead sources cannot be imported.');
  return data.map((r, i) => {
    if (r.length !== replaced.length && rawRows) return { __invalid: 'Wrong number of columns.' } as Row;
    if (r.length !== replaced.length) invalid('Wrong column count on data row ' + (i + 1) + '.');
    const row = Object.fromEntries(
      replaced.map((k, j) => [k, detected === 'fieldwork' ? r[j] : r[j].trim()]).filter(([k]) => !!k)
    );
    if (row.encoding === 'spreadsheet-safe-v1')
      for (const k of selected)
        if (row[k].startsWith("'") && spreadsheetTrigger.test(row[k].slice(1))) row[k] = row[k].slice(1);
    if (row.status) {
      row.lifecycle ||= row.status.trim().toLowerCase() === 'lead' ? 'lead' : 'client';
      if (row.status.trim().toLowerCase() === 'archived') row.archived ||= 'true';
    }
    for (const [first,second] of [['addressLine','addressLine2'],['billingStreet','billingStreet2']])
      if (row[second]) row[first] = [row[first],row[second]].filter(Boolean).join(', ');
    return row;
  });
}

export function safeCsv(s: string): string {
  const safe = spreadsheetTrigger.test(s) ? "'" + s : s;
  return '"' + safe.replaceAll('"', '""') + '"';
}
export function csvFile(rows: readonly Row[]): Buffer {
  return Buffer.from(
    [
      fields.join(','),
      ...rows.map((row) =>
        fields.map((f) => safeCsv(f === 'encoding' ? 'spreadsheet-safe-v1' : (row[f] ?? ''))).join(',')
      )
    ].join('\r\n') + '\r\n'
  );
}
function fold(line: string): string {
  const parts: string[] = [];
  let current = '',
    length = 0;
  for (const c of line) {
    const n = Buffer.byteLength(c);
    if (length + n > 75) {
      parts.push(current);
      current = ' ';
      length = 1;
    }
    current += c;
    length += n;
  }
  parts.push(current);
  return parts.join('\r\n');
}
export function vcardFile(rows: readonly Row[]): Buffer {
  const lines: string[] = [];
  for (const row of rows) {
    lines.push('BEGIN:VCARD', 'VERSION:4.0', 'UID:urn:uuid:' + row.clientId, 'FN:' + escapeCard(row.displayName));
    if (row.kind === 'company') lines.push('KIND:org', 'ORG:' + escapeCard(row.displayName));
    const contacts = JSON.parse(row.contacts) as { methods: { kind: string; value: string }[] }[];
    for (const c of contacts)
      for (const m of c.methods)
        lines.push((m.kind === 'email' ? 'EMAIL:' : 'TEL;VALUE=text:') + escapeCard(m.value));
    for (const p of JSON.parse(row.properties) as Record<string, string>[])
      lines.push(
        'ADR:;;' +
          ['addressLine', 'city', 'region', 'postalCode', 'countryCode']
            .map((k) => escapeCard(p[k] ?? ''))
            .join(';')
      );
    lines.push(
      'CATEGORIES:' + (JSON.parse(row.tags) as string[]).map(escapeCard).join(','),
      'X-FSM-CLIENT:' + Buffer.from(JSON.stringify(row)).toString('base64'),
      'END:VCARD'
    );
  }
  return Buffer.from(lines.map(fold).join('\r\n') + (lines.length ? '\r\n' : ''));
}
