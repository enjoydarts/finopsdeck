const dayMilliseconds = 86_400_000;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;

interface Bounds {
  from?: string;
  to?: string;
}

function checkedDate(value: string): number | null {
  if (!datePattern.test(value)) return null;
  const point = Date.parse(value);
  if (!Number.isFinite(point) || new Date(point).toISOString().slice(0, 10) !== value) return null;
  return value.startsWith('0000-') || value.startsWith('9999-') ? null : point;
}

function dateBoundary(formatter: Intl.DateTimeFormat, utcDate: number): string {
  const date = new Date(utcDate).toISOString().slice(0, 10);
  function localDate(time: number) {
    const parts = formatter.formatToParts(time);
    const year = parts.find(({ type }) => type === 'year')?.value.padStart(4, '0');
    const month = parts.find(({ type }) => type === 'month')?.value;
    const day = parts.find(({ type }) => type === 'day')?.value;
    return [year, month, day].join('-');
  }

  // This also handles midnight gaps and entirely skipped dates.
  let low = utcDate - 2 * dayMilliseconds;
  let high = utcDate + 2 * dayMilliseconds;
  while (low < high) {
    const midpoint = Math.floor((low + high) / 2);
    if (localDate(midpoint) < date) low = midpoint + 1;
    else high = midpoint;
  }
  return new Date(low).toISOString();
}

export function measurementWindow(from: string | null, to: string | null, timeZone: string): Bounds | null {
  const start = from ? checkedDate(from) : null;
  const end = to ? checkedDate(to) : null;
  if ((from && start === null) || (to && end === null) || (start !== null && end !== null && start > end)) return null;
  if (start === null && end === null) return {};
  const calendar = new Intl.DateTimeFormat('en', {
    calendar: 'iso8601', numberingSystem: 'latn', timeZone, year: 'numeric', month: '2-digit', day: '2-digit'
  });
  return {
    ...(start !== null ? { from: dateBoundary(calendar, start) } : {}),
    ...(end !== null ? { to: dateBoundary(calendar, end + dayMilliseconds) } : {})
  };
}
