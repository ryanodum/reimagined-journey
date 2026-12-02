/** Keep the integral and fractional parts exact even for large posted balances. */
export function formatMinor(value: string | bigint, currency: string, locale: string, currencyDisplay: 'symbol' | 'code' = 'symbol') {
  const formatter = new Intl.NumberFormat(locale, { style: 'currency', currency, currencyDisplay });
  const digits = formatter.resolvedOptions().maximumFractionDigits ?? 2;
  const divisor = 10n ** BigInt(digits);
  const minor = BigInt(value);
  const whole = minor / divisor;
  const fraction = (minor < 0n ? -minor : minor) % divisor;
  return formatter.formatToParts(minor < 0n && whole === 0n ? -0 : whole)
    .map(part => part.type === 'fraction' ? fraction.toString().padStart(digits, '0') : part.value)
    .join('');
}
