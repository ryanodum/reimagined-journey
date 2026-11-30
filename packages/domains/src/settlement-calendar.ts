// Published weekday closures for the national settlement systems. Extend a year only
// after the authority publishes it. A missing calendar leaves the estimate unknown.
// US Federal Reserve Banks (open on Friday when a holiday falls on Saturday):
// https://www.frbservices.org/about/holiday-schedules/
// Canadian ACSS and Lynx (substitute weekdays as published):
// https://www.payments.ca/system-closure-schedule
const publishedClosures: Record<string, Record<number, string>> = {
  US: {
    2026: '01-01 01-19 02-16 05-25 06-19 09-07 10-12 11-11 11-26 12-25',
    2027: '01-01 01-18 02-15 05-31 07-05 09-06 10-11 11-11 11-25',
    2028: '01-17 02-21 05-29 06-19 07-04 09-04 10-09 11-23 12-25',
    2029: '01-01 01-15 02-19 05-28 06-19 07-04 09-03 10-08 11-12 11-22 12-25',
    2030: '01-01 01-21 02-18 05-27 06-19 07-04 09-02 10-14 11-11 11-28 12-25',
  },
  CA: {
    2026: '01-01 04-03 05-18 07-01 09-07 09-30 10-12 11-11 12-25 12-28',
    2027: '01-01 03-26 05-24 07-01 09-06 09-30 10-11 11-11 12-27 12-28',
  },
};

export function estimatedSettlementDate(
  country: string,
  receivedOn: string,
  days: 2 | 4 | 5 | null
): string | null {
  const dates = new Date(receivedOn + 'T00:00:00Z');
  if (!days || !Number.isFinite(dates.getTime()) || !Object.hasOwn(publishedClosures, country)) return null;
  const calendar = publishedClosures[country];
  for (let remaining: number = days; remaining > 0;) {
    dates.setUTCDate(dates.getUTCDate() + 1);
    const closures = calendar[dates.getUTCFullYear()];
    if (!closures) return null;
    const weekday = dates.getUTCDay();
    if (weekday !== 0 && weekday !== 6 && !closures.includes(dates.toISOString().slice(5, 10))) remaining--;
  }
  return dates.toISOString().slice(0, 10);
}
