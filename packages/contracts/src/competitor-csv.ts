export const clientImportMaxBytes = 12_000_000;
export type SourceFormat = 'auto' | 'fieldwork' | 'jobber' | 'housecall_pro' | 'spreadsheet';
export type CsvIssue = { rowNumber: number; field: string; error: string; rawRow: string[] };
export type Aliases = Record<string, readonly string[]>;

export function decodeCsv(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // Some Node builds implement the latin1 alias literally.
    const c1 = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ';
    return new TextDecoder('windows-1252')
      .decode(bytes)
      .replace(/[\u0080-\u009f]/g, (c) => c1[c.charCodeAt(0) - 128]);
  }
}
export const headerKey = (value: string) =>
  value
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/#/g, 'number')
    .replace(/[^a-z0-9]/g, '');

export function detectSource(
  headers: string[],
  native: readonly string[],
  preset: SourceFormat = 'auto'
): SourceFormat {
  if (!['auto', 'fieldwork', 'jobber', 'housecall_pro', 'spreadsheet'].includes(preset))
    throw Error('Unknown CSV source format.');
  if (preset !== 'auto') return preset;
  if (headers.every((h) => native.includes(h.trim()))) return 'fieldwork';
  if (
    headers.some((h) =>
      /^(job_number|invoice_number|customer_name|mobile_number|work_status|item_name|first_name)$/i.test(
        h.trim()
      )
    )
  )
    return 'housecall_pro';
  if (
    headers.some((h) =>
      /^(job\s*#|invoice\s*#|quote\s*#|billing street|property street|main phone|client name|product \/ service)/i.test(
        h.trim()
      )
    )
  )
    return 'jobber';
  return 'spreadsheet';
}
export function mapHeaders(headers: string[], native: readonly string[], aliases: Aliases): string[] {
  const keys = new Map(native.map((f) => [headerKey(f), f]));
  for (const [field, names] of Object.entries(aliases)) {
    keys.set(headerKey(field), field);
    for (const name of names) keys.set(headerKey(name), field);
  }
  return headers.map((header) => keys.get(headerKey(header)) ?? '');
}
export const clientAliases: Aliases = {
  displayName: ['name', 'customer', 'customer name', 'client name', 'full name'],
  firstName: ['client first name'],
  lastName: ['client last name'],
  companyName: ['company', 'client company name'],
  email: ['main email', 'email address', 'client email', 'customer email', 'email 1'],
  phone: ['phone number', 'main phone', 'customer phone', 'phone 1'],
  mobilePhone: ['mobile', 'mobile number'],
  homePhone: ['home number'],
  workPhone: ['work number'],
  addressLine: [
    'street',
    'address',
    'address 1',
    'street address',
    'service address',
    'property street',
    'property street 1'
  ],
  addressLine2: ['street 2', 'address 2', 'property street 2'],
  billingStreet2: ['billing address 2'],
  city: ['property city', 'service city'],
  region: ['state', 'province', 'property province', 'property state', 'service state'],
  postalCode: ['zip', 'zip code', 'property zip', 'property zip code', 'property postal code', 'service zip'],
  countryCode: ['country', 'property country'],
  billingStreet: ['billing street 1', 'billing address', 'billing address 1'],
  billingCity: [],
  billingRegion: ['billing state', 'billing province'],
  billingZip: ['billing zip code', 'billing postal code'],
  billingCountry: [],
  status: ['customer status', 'client status'],
  notes: [],
  openingBalance: ['balance', 'balance owed', 'account balance']
};
export function currencyMinor(value: string, digits = 2): string {
  const text = value.trim(),
    wrapped = text.startsWith('(') && text.endsWith(')');
  const amount = wrapped ? text.slice(1, -1).trim() : text;
  const match = /^([+-]?)\s*[$£€¥]?\s*((?:\d{1,3}(?:,\d{3})+|\d+))(?:\.(\d+))?$/.exec(amount);
  if (!match || (wrapped && match[1]) || (match[3]?.length ?? 0) > digits)
    throw Error('Invalid currency amount: ' + value);
  const integer = BigInt(match[2].replaceAll(',', '') + (match[3] ?? '').padEnd(digits, '0'));
  return String(wrapped || match[1] === '-' ? -integer : integer);
}
export function csvDate(value: string): string {
  const text = value.trim(),
    iso =
      /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i.exec(
        text
      );
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  const parts = iso ? iso.slice(1, 4) : us ? [us[3], us[1], us[2]] : [];
  const day = parts.map((p) => p.padStart(2, '0')).join('-');
  if (
    !day ||
    (/T/i.test(text) && !Number.isFinite(Date.parse(text))) ||
    !Number.isFinite(Date.parse(day)) ||
    new Date(day).toISOString().slice(0, 10) !== day
  )
    throw Error('Invalid calendar date: ' + value);
  return day;
}
export function csvBoolean(value: string): boolean {
  if (/^(true|yes|1)$/i.test(value)) return true;
  if (/^(false|no|0)$/i.test(value)) return false;
  throw Error('Expected true, false, yes, no, 1 or 0.');
}
export function errorReportCsv(errors: CsvIssue[]): string {
  const cell = (s: string) =>
    '"' + (/^\s*[=+@-]|^['\t\r\n]/.test(s) ? "'" : '') + s.replaceAll('"', '""') + '"';
  return (
    [
      'rowNumber,field,error,rawRow',
      ...errors.map((e) =>
        [String(e.rowNumber), e.field, e.error, JSON.stringify(e.rawRow)].map(cell).join(',')
      )
    ].join('\r\n') + '\r\n'
  );
}
export function csvField<T>(field: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof Error) Object.assign(error, { csvField: field });
    throw error;
  }
}
export function csvIssue(rowNumber: number, rawRow: string[], reason: unknown, field = 'row'): CsvIssue {
  if (reason instanceof Error && 'csvField' in reason && typeof reason.csvField === 'string')
    field = reason.csvField;
  return { rowNumber, field, rawRow, error: reason instanceof Error ? reason.message : String(reason) };
}

export function countryCode(value: string): string {
  const countries: Record<string, string> = {
    UNITEDSTATES: 'US',
    UNITEDSTATESOFAMERICA: 'US',
    USA: 'US',
    CANADA: 'CA',
    UNITEDKINGDOM: 'GB',
    AUSTRALIA: 'AU'
  };
  return countries[headerKey(value).toUpperCase()] || value.trim().toUpperCase();
}
