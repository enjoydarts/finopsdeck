import type { Locale } from './locale.ts';

type DecimalValue = number | bigint | string;

export function formatDateTime(locale: Locale, timeZone: string, value: Date | number | string): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(
    typeof value === 'string' ? new Date(value) : value,
  );
}

export function formatNumber(locale: Locale, value: DecimalValue, options?: Intl.NumberFormatOptions): string {
  // Storage exposes decimal strings. Pass them through to Intl without converting to a double.
  return new Intl.NumberFormat(locale, options).format(value as number | bigint | `${number}`);
}

export function formatMoney(locale: Locale, currency: string, value: DecimalValue): string {
  return formatNumber(locale, value, { style: 'currency', currency });
}
