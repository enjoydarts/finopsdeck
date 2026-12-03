import { addDecimal, convertMoney, type Conversion, type FxRate } from '../../../../../packages/pricing/src/index.ts';
import { divideDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { refreshEcbRates, type FxRefreshOptions } from './ecb-rates.ts';

const currencies = new Set(Intl.supportedValuesOf('currency'));
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const ratePattern = /^\d{1,12}(?:\.\d{1,18})?$/;
const ecbSource = 'European Central Bank (ECB)';

export type DisplayConversion = Conversion & { target: string; asOfDate: string };

interface DatedMoneyPoint {
  currency: string | null;
  value: string;
  observedAt: string;
  periodEnd: string | null;
}

export function isDisplayCurrency(value: string): boolean {
  return currencies.has(value);
}

export function parseFxRate(input: Record<keyof FxRate, unknown>): FxRate | null {
  const { base, quote, date, rate, source } = input;
  if (typeof base !== 'string' || typeof quote !== 'string' || base === quote ||
    !currencies.has(base) || !currencies.has(quote) || typeof date !== 'string' ||
    !datePattern.test(date) || typeof rate !== 'string' || !ratePattern.test(rate) ||
    typeof source !== 'string' || !source.trim() || source.trim().length > 120) return null;

  const instant = Date.parse(date);
  if (!Number.isFinite(instant) || new Date(instant).toISOString().slice(0, 10) !== date) return null;
  const normalized = addDecimal(rate, '0');
  if (normalized === '0') return null;
  return { base, quote, date, rate: normalized, source: source.trim() };
}

export function rateDateFor(point: Pick<DatedMoneyPoint, 'observedAt' | 'periodEnd'>): string | null {
  const observed = Date.parse(point.observedAt);
  const end = point.periodEnd ? Date.parse(point.periodEnd) : Infinity;
  return Number.isFinite(observed)
    ? new Date(Math.min(observed, Number.isFinite(end) ? end - 1 : Infinity)).toISOString().slice(0, 10)
    : null;
}

export async function addDisplayConversions<T extends DatedMoneyPoint>(
  db: D1Database, points: T[], target: string, options?: FxRefreshOptions & { maximumRateAgeDays?: number; refreshRates?: boolean }
): Promise<Array<T & { displayConversion?: DisplayConversion }>> {
  const targets = new Map<string, { base: string; date: string }>();
  for (const point of points) {
    if (!point.currency || point.currency === target) continue;
    const date = rateDateFor(point);
    if (date) targets.set(point.currency + ':' + date, { base: point.currency, date });
  }
  if (!targets.size) return points;

  if (options?.refreshRates !== false) await refreshEcbRates(db, options);
  const ageOffset = options?.maximumRateAgeDays === undefined ? null : '-' + options.maximumRateAgeDays + ' days';
  const rates = await db.prepare(`
    WITH targets AS (
      SELECT json_extract(value, '$.base') AS base, json_extract(value, '$.date') AS date,
        COALESCE(date(json_extract(value, '$.date'), ?3), '') AS minDate FROM json_each(?1)
    ), dated AS (
      SELECT targets.*, (
        SELECT rate_date FROM fx_rates
        WHERE base_currency = targets.base AND quote_currency = ?2 AND rate_date BETWEEN targets.minDate AND targets.date
        ORDER BY rate_date DESC LIMIT 1
      ) AS manualDate, (
        SELECT rate_date FROM fx_ecb_days
        WHERE rate_date BETWEEN targets.minDate AND targets.date AND json_extract(rates, '$.' || targets.base) IS NOT NULL
          AND json_extract(rates, '$.' || ?2) IS NOT NULL
        ORDER BY rate_date DESC LIMIT 1
      ) AS ecbDate
      FROM targets
    )
    SELECT d.base, d.date AS observationDate, d.manualDate, d.ecbDate, q.rate AS manualRate, q.source AS manualSource,
      json_extract(e.rates, '$.' || d.base) AS ecbBase, json_extract(e.rates, '$.' || ?2) AS ecbQuote
    FROM dated d
    LEFT JOIN fx_rates q ON q.base_currency = d.base AND q.quote_currency = ?2 AND q.rate_date = d.manualDate
    LEFT JOIN fx_ecb_days e ON e.rate_date = d.ecbDate
  `).bind(JSON.stringify([...targets.values()]), target, ageOffset).all<{
    base: string;
    observationDate: string;
    manualDate: string | null;
    manualRate: string | null;
    manualSource: string | null;
    ecbDate: string | null;
    ecbBase: string | null;
    ecbQuote: string | null;
  }>();
  const lookup = new Map<string, FxRate>();
  for (const row of rates.results) {
    const key = row.base + ':' + row.observationDate;
    if (row.manualDate && row.manualRate && row.manualSource && (!row.ecbDate || row.manualDate >= row.ecbDate)) {
      lookup.set(key, { base: row.base, quote: target, date: row.manualDate, source: row.manualSource, rate: row.manualRate });
    } else if (row.ecbDate && row.ecbQuote && row.ecbBase) {
      const rate = divideDecimal(row.ecbQuote, row.ecbBase);
      if (rate !== '0') lookup.set(key, { base: row.base, quote: target, date: row.ecbDate, source: ecbSource, rate });
    }
  }
  return points.map((point) => {
    if (!point.currency || point.currency === target) return point;
    const date = rateDateFor(point);
    if (!date) return point;
    return {
      ...point,
      displayConversion: {
        ...convertMoney({ amount: point.value, currency: point.currency }, target, date,
          lookup.get(point.currency + ':' + date)),
        target, asOfDate:date
      }
    };
  });
}
