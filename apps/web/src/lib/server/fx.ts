import { addDecimal, convertMoney, type Conversion, type FxRate } from '../../../../../packages/pricing/src/index.ts';

const currencies = new Set(Intl.supportedValuesOf('currency'));
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const ratePattern = /^\d{1,12}(?:\.\d{1,18})?$/;

export type DisplayConversion = Conversion & { target: string };

interface DatedMoneyPoint {
  currency: string | null;
  value: string;
  observedAt: string;
  periodEnd: string | null;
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

export function rateDateFor(point: Pick<DatedMoneyPoint, 'observedAt' | 'periodEnd'>): string {
  const observed = Date.parse(point.observedAt);
  const end = point.periodEnd ? Date.parse(point.periodEnd) : Infinity;
  return new Date(Math.min(observed, Number.isFinite(end) ? end - 1 : Infinity)).toISOString().slice(0, 10);
}

export async function addDisplayConversions<T extends DatedMoneyPoint>(
  db: D1Database, points: T[], target: string
): Promise<Array<T & { displayConversion?: DisplayConversion }>> {
  const targets = new Map<string, { base: string; date: string }>();
  for (const point of points) {
    if (!point.currency || point.currency === target) continue;
    const date = rateDateFor(point);
    targets.set(point.currency + ':' + date, { base: point.currency, date });
  }
  if (!targets.size) return points;

  const rates = await db.prepare(`
    WITH targets AS (
      SELECT json_extract(value, '$.base') AS base, json_extract(value, '$.date') AS date FROM json_each(?)
    )
    SELECT q.base_currency AS base, q.quote_currency AS quote, q.rate_date AS date, q.rate, q.source,
      targets.date AS observationDate
    FROM targets JOIN fx_rates q ON q.base_currency = targets.base AND q.quote_currency = ?
      AND q.rate_date = (
        SELECT MAX(rate_date) FROM fx_rates
        WHERE base_currency = targets.base AND quote_currency = ? AND rate_date <= targets.date
      )
  `).bind(JSON.stringify([...targets.values()]), target, target).all<FxRate & { observationDate: string }>();
  const lookup = new Map(rates.results.map((rate) => [rate.base + ':' + rate.observationDate, {
    base: rate.base, quote: rate.quote, date: rate.date, source: rate.source, rate: rate.rate
  }]));
  return points.map((point) => {
    if (!point.currency || point.currency === target) return point;
    const date = rateDateFor(point);
    return {
      ...point,
      displayConversion: {
        ...convertMoney({ amount: point.value, currency: point.currency }, target, date,
          lookup.get(point.currency + ':' + date)),
        target
      }
    };
  });
}
