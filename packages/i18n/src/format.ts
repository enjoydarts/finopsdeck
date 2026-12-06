import { t } from './catalog.ts';
import type { Locale } from './locale.ts';

type DecimalValue = number | bigint | string;

type DateValue = Date | number | string | null | undefined;

function validDate(value: DateValue): Date | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    date.toISOString().slice(0, 10) !== value) return null;
  return date;
}

export function formatCalendarDate(locale: Locale, value: DateValue): string {
  const date = validDate(value);
  return date ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(date)
    : t(locale, 'common.unknown');
}

export function formatDateTime(locale: Locale, timeZone: string, value: DateValue): string {
  const date = validDate(value);
  return date ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(date)
    : t(locale, 'common.unknown');
}

/** Storage uses IEC multiples of 1024; durations switch to seconds at 1000 ms. */
export function formatQuantity(locale: Locale, value: DecimalValue, unit: 'bytes' | 'ms'): string {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || (typeof value === 'string' && !value.trim())) return t(locale, 'common.unknown');
  if (unit === 'ms') {
    const seconds = Math.abs(numeric) >= 1000;
    return formatNumber(locale, seconds ? numeric / 1000 : value, {
      style: 'unit', unit: seconds ? 'second' : 'millisecond', maximumFractionDigits: 3,
    });
  }
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB', 'ZiB', 'YiB'];
  let magnitude = 0;
  let scaled = numeric;
  while (Math.abs(scaled) >= 1024 && magnitude < units.length - 1) {
    scaled /= 1024;
    magnitude++;
  }
  return formatNumber(locale, magnitude ? scaled : value, { maximumFractionDigits: 2 }) + ' ' + units[magnitude];
}

export function formatNumber(locale: Locale, value: DecimalValue, options?: Intl.NumberFormatOptions): string {
  // Storage exposes decimal strings. Pass them through to Intl without converting to a double.
  return new Intl.NumberFormat(locale, options).format(value as number | bigint | `${number}`);
}

/** Create a formatter for normalized metered decimals that preserves their precision. */
export function exactNumberFormatter(locale: Locale, currency?: string,
  signDisplay: Intl.NumberFormatOptions['signDisplay'] = 'auto'
): (value: string) => string {
  const currencyOptions = currency ? { style: 'currency', currency, currencyDisplay: 'code' } as const : {};
  const maximumFractionDigits = 100;
  const formatter = new Intl.NumberFormat(locale, { ...currencyOptions, maximumFractionDigits, signDisplay });
  const digits = new Intl.NumberFormat(locale, { useGrouping: false });
  return value => {
    const [whole, fraction = ''] = value.split('.');
    if (fraction.length <= maximumFractionDigits) return formatter.format(value as `${number}`);

    // Intl limits fractional precision to 100 digits. Keep its grouping and currency
    // placement, and substitute the full fraction using the locale's own digits.
    const exactFraction = fraction.replace(/\d/g, digit => digits.format(Number(digit)));
    return formatter.formatToParts(`${whole}.1` as `${number}`)
      .map(part => part.type === 'fraction' ? exactFraction : part.value).join('');
  };
}

export function formatMoney(locale: Locale, currency: string, value: DecimalValue): string {
  const options = { style: 'currency', currency } as const;
  const formatter = new Intl.NumberFormat(locale, options);
  const magnitude = Math.abs(Number(value));
  const minorUnit = 10 ** -(formatter.resolvedOptions().maximumFractionDigits ?? 0);
  // Metered usage and unit prices can be smaller than one minor currency unit.
  if (magnitude > 0 && magnitude < minorUnit) {
    return formatNumber(locale,value,{...options,maximumFractionDigits:100});
  }
  return formatter.format(value as number | bigint | `${number}`);
}
