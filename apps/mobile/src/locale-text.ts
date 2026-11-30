export type Language = 'en' | 'es';

export function applicationText(
  source: string,
  language: Language,
  spanish: Readonly<Record<string, string>>
) {
  if (language === 'en') return source;
  const key = source.trim();
  return Object.hasOwn(spanish, key) ? source.replace(key, () => spanish[key]) : source;
}

/** Use strings and BigInt throughout so a line price can exceed Number.MAX_SAFE_INTEGER. */
export function formatMinorMoney(minor: string, currency: string, language: Language) {
  const format = new Intl.NumberFormat(language === 'en' ? 'en-US' : 'es', {
    style: 'currency',
    currency
  });
  const digits = format.resolvedOptions().maximumFractionDigits ?? 2,
    negative = minor.startsWith('-');
  const number = BigInt(minor),
    absolute = (number < 0n ? -number : number).toString().padStart(digits + 1, '0');
  const whole = BigInt(digits ? absolute.slice(0, -digits) : absolute);
  const input = negative ? (whole === 0n ? -0 : -whole) : whole;
  return format
    .formatToParts(input)
    .map((part) => (part.type === 'fraction' ? absolute.slice(-digits) : part.value))
    .join('');
}

const errorLabels: Readonly<Record<string, string>> = {
  FORBIDDEN: 'You do not have permission to do this.',
  UNAUTHORIZED: 'Your session has expired. Sign in again.',
  UNAUTHENTICATED: 'Your session has expired. Sign in again.',
  CONFLICT: 'The record changed. Refresh and try again.',
  INVALID_INPUT: 'Check the entered information and try again.',
  BAD_USER_INPUT: 'Check the entered information and try again.',
  NOT_FOUND: 'This record is no longer available.',
  NOT_AVAILABLE: 'This action is currently unavailable.',
  TOO_MANY_REQUESTS: 'Wait a moment before trying again.',
  RATE_LIMITED: 'Wait a moment before trying again.',
  INTERNAL_SERVER_ERROR: 'The server could not complete this request.',
  OFFLINE: 'This action requires an internet connection.',
  '401': 'Your session has expired. Sign in again.',
  '403': 'You do not have permission to do this.',
  '404': 'This record is no longer available.',
  '409': 'The record changed. Refresh and try again.',
  '422': 'Check the entered information and try again.',
  '429': 'Wait a moment before trying again.'
};
export function systemError(
  source: string,
  code: string | undefined,
  language: Language,
  spanish: Readonly<Record<string, string>>
) {
  if (language === 'en' || Object.hasOwn(spanish, source.trim()))
    return applicationText(source, language, spanish);
  return applicationText(
    errorLabels[code ?? ''] ?? 'The server could not complete this request.',
    language,
    spanish
  );
}
