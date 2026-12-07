export function formatMinor(value: string, currency: string) {
  if (!/^[+-]?\d+$/.test(value)) return '—';
  const format = new Intl.NumberFormat(undefined, { style: 'currency', currency });
  const places = format.resolvedOptions().maximumFractionDigits ?? 0;
  const digits = BigInt(value).toString();
  const amount = digits.replace('-', '').padStart(places + 1, '0');
  const decimal =
    (digits.startsWith('-') ? '-' : '') +
    (places ? amount.slice(0, -places) + '.' + amount.slice(-places) : amount);
  // Intl accepts exact decimal strings, including values beyond Number.MAX_SAFE_INTEGER.
  return (format.format as (value: string | number | bigint) => string)(decimal);
}
