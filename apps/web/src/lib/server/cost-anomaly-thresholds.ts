import type { DailyCostAnomalyThresholds } from '../../../../../packages/pricing/src/anomalies.ts';
import { addDecimal } from '../../../../../packages/pricing/src/decimal.ts';

export const defaultCostAnomalyThresholds: Readonly<DailyCostAnomalyThresholds> = Object.freeze({
  minimumAbsoluteIncrease: '1', minimumRelativeIncreaseBps: 5000
});

export const anomalyThresholdCurrencies = Intl.supportedValuesOf('currency');

interface CostAnomalyThresholdRule extends DailyCostAnomalyThresholds {
  currency: string;
  revision: string;
}

export async function loadCostAnomalyThresholds(db: D1Database, currencies: readonly string[] | null = null) {
  const { results } = await db.prepare(`
    SELECT currency,revision,minimum_absolute_increase AS minimumAbsoluteIncrease,
      minimum_relative_increase_bps AS minimumRelativeIncreaseBps
    FROM cost_anomaly_thresholds
    ${currencies === null ? '' : 'WHERE currency IN (SELECT value FROM json_each(?))'}
    ORDER BY currency
  `).bind(...(currencies === null ? [] : [JSON.stringify(currencies)])).all<CostAnomalyThresholdRule>();
  return results;
}

export async function saveCostAnomalyThreshold(
  db: D1Database, currency: string, revision: string, absolute: string, relative: string
): Promise<'saved' | 'invalid' | 'changed'> {
  if (!anomalyThresholdCurrencies.includes(currency) || !/^\d{1,9}(?:\.\d{1,6})?$/.test(absolute)
    || !/^\d{1,4}(?:\.\d{1,2})?$/.test(relative)) return 'invalid';
  const [whole, fraction = ''] = relative.split('.');
  const bps = Number(whole) * 100 + Number(fraction.padEnd(2,'0'));
  if (bps > 100000) return 'invalid';

  const amount = addDecimal(absolute,'0');
  const nextRevision = crypto.randomUUID();
  if (!revision) {
    const { meta } = await db.prepare(`
      INSERT INTO cost_anomaly_thresholds(currency,minimum_absolute_increase,minimum_relative_increase_bps,revision)
      VALUES (?,?,?,?) ON CONFLICT(currency) DO NOTHING
    `).bind(currency,amount,bps,nextRevision).run();
    return meta.changes ? 'saved' : 'changed';
  }
  const { meta } = await db.prepare(`
    UPDATE cost_anomaly_thresholds SET minimum_absolute_increase=?2,minimum_relative_increase_bps=?3,
      revision=CASE WHEN minimum_absolute_increase<>?2 OR minimum_relative_increase_bps<>?3 THEN ?4 ELSE revision END
    WHERE currency=?1 AND revision=?5
  `).bind(currency,amount,bps,nextRevision,revision).run();
  return meta.changes ? 'saved' : 'changed';
}

export async function removeCostAnomalyThreshold(db: D1Database, currency: string, revision: string) {
  const { meta } = await db.prepare('DELETE FROM cost_anomaly_thresholds WHERE currency=? AND revision=?')
    .bind(currency,revision).run();
  return Boolean(meta.changes);
}
