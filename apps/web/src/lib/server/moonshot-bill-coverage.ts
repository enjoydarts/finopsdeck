import { moonshotDailyCharge } from '../../../../../packages/providers/src/cost-mapping.ts';

export const moonshotEmptyDailyBillVersion = 'moonshot/empty_daily_bill';
const billVersions = `'moonshot/1','${moonshotEmptyDailyBillVersion}'`;

/** A contrary receipt for the same account and day supersedes an older or simultaneous copy. */
export function uncontradictedMoonshotBill(bill:'m'|'bill',through?:string) {
  return `NOT EXISTS (SELECT 1 FROM cost_records peer
    WHERE peer.metric_id='${moonshotDailyCharge}' AND peer.mapping_version IN (${billVersions})
      AND peer.source_type='provider_api' AND peer.scope='account' AND peer.grain='daily' AND peer.resource_id IS NULL
      AND peer.source_record_key=${bill}.source_record_key AND peer.billing_account_key=${bill}.billing_account_key
      AND peer.billing_currency=${bill}.billing_currency AND peer.reported_date=${bill}.reported_date
      AND peer.source_ref=${bill}.source_ref AND peer.charge_period_start=${bill}.charge_period_start
      AND peer.charge_period_end=${bill}.charge_period_end AND peer.observed_at>=${bill}.observed_at
      ${through ? `AND peer.observed_at<=${through}` : ''}
      AND (peer.mapping_version='moonshot/1' AND peer.completeness='complete' AND peer.reported_cost IS NOT NULL
        OR peer.mapping_version='${moonshotEmptyDailyBillVersion}' AND peer.completeness='unknown' AND peer.reported_cost IS NULL)
      AND peer.reported_cost IS NOT ${bill}.reported_cost)`;
}

/** Preserve raw unscoped observations until a verified bill establishes contrary evidence. */
export function activeMoonshotBillObservation(observation:'m'|'other' = 'm') {
  return `(${observation}.metric_id<>'${moonshotDailyCharge}' OR NOT EXISTS (
    SELECT 1 FROM cost_records bill WHERE bill.connection_id=${observation}.connection_id
      AND bill.metric_id='${moonshotDailyCharge}' AND bill.mapping_version IN (${billVersions})
      AND bill.source_type='provider_api' AND bill.scope='account' AND bill.grain='daily' AND bill.resource_id IS NULL
      AND bill.billing_account_key IS NOT NULL AND bill.reported_date=${observation}.reported_date
      AND bill.billing_currency=${observation}.currency AND bill.charge_period_start=${observation}.period_start
      AND bill.charge_period_end=${observation}.period_end AND bill.observed_at>=${observation}.observed_at
      AND (bill.reported_cost IS NOT ${observation}.value OR NOT ${uncontradictedMoonshotBill('bill')})
  ))`;
}
