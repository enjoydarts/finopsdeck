import { formatNumber, t, type Locale } from '../../../../packages/i18n/src/index.ts';

const quotaUnits = {
  emails: 'metric.emails',
  characters: 'metric.characters',
  requests: 'metric.requests'
} as const;

export function formatAlertValue(locale: Locale, value: string, currency: string | null, unit: string): string {
  const unitLabel = Object.hasOwn(quotaUnits, unit) ? t(locale, quotaUnits[unit as keyof typeof quotaUnits]) : unit;
  const fractionDigits = value.split('.')[1]?.length ?? 0;
  const maximumFractionDigits = Math.max(3, fractionDigits);
  if (maximumFractionDigits > 100) return value + ' ' + (currency ?? unitLabel);
  if (currency) return formatNumber(locale, value, { style: 'currency', currency, currencyDisplay: 'code', maximumFractionDigits });
  return formatNumber(locale, value, { maximumFractionDigits }) + ' ' + unitLabel;
}

export function formatQuotaThreshold(locale: Locale, threshold: string): string {
  return formatNumber(locale, Number(threshold) / 100, { style: 'percent' });
}

export function formatAnomalyThresholds(locale: Locale, currency: string, absolute: string, relativeBps: number): string {
  return t(locale,'anomaly.appliedThresholds',{
    amount: formatAlertValue(locale,absolute,currency,'money'),
    percent: formatNumber(locale,relativeBps / 10000,{style:'percent',maximumFractionDigits:2})
  });
}
