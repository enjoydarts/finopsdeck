import { moonshotDailyCharge } from '../../../../../packages/providers/src/cost-mapping.ts';

export const moonshotEmptyDailyBillVersion = 'moonshot/empty_daily_bill';
const billVersions = `'moonshot/1','${moonshotEmptyDailyBillVersion}'`;
type Bill = 'm'|'bill'|'peer';

// Round-trip canonical decimal text through the provider's nonnegative int64
// milli-cent/milli-fen amount. SQLite integer division and modulo stay exact,
// including at INT64_MAX. Overflow and noncanonical inputs fail the round trip.
function nativeBillAmount(bill:Bill) {
  const value = bill+'.reported_cost';
  const point = `instr(${value}||'.','.')`;
  return `CASE WHEN typeof(${value})='text' AND length(CAST(${value} AS BLOB)) BETWEEN 1 AND 20 THEN (
    SELECT minor>=0 AND ${value}=CAST(minor/100000 AS TEXT)||rtrim(rtrim(printf('.%05d',minor%100000),'0'),'.')
    FROM (SELECT CAST(substr(${value},1,${point}-1)||substr(substr(${value},${point}+1)||'00000',1,5) AS INTEGER) AS minor)
  ) END`;
}

/** The dated organization bill and a verified empty response share the same native identity. */
export function verifiedMoonshotBill(bill:Bill) {
  // D1 caps expression depth, including this predicate when nested in a peer check.
  return `(${bill}.metric_id='${moonshotDailyCharge}' AND ${bill}.mapping_version IN (${billVersions})
    AND ${bill}.source_type='provider_api' AND ${bill}.scope='account' AND ${bill}.grain='daily'
    AND ${bill}.resource_id IS NULL AND ${bill}.service_name IS NULL)
    AND (${bill}.source_revision IS NULL AND ${bill}.focus_input_version IS NULL
      AND ${bill}.billing_period_start IS NULL AND ${bill}.billing_period_end IS NULL)
    AND (${bill}.billed_cost IS NULL AND ${bill}.effective_cost IS NULL AND ${bill}.contracted_cost IS NULL
      AND ${bill}.list_cost IS NULL AND ${bill}.estimated_cost IS NULL AND ${bill}.manual_cost IS NULL)
    AND (typeof(${bill}.billing_account_key)='text' AND length(${bill}.billing_account_key)=64
      AND length(CAST(${bill}.billing_account_key AS BLOB))=64 AND ${bill}.billing_account_key NOT GLOB '*[^0-9a-f]*'
      AND ${bill}.source_record_key=json_array(${bill}.metric_id,CAST(${bill}.billing_account_key AS TEXT),CAST(${bill}.reported_date AS TEXT)))
    AND ${bill}.source_ref=CASE ${bill}.billing_currency
      WHEN 'USD' THEN 'https://platform.kimi.ai/docs/admin-api/billing-daily-bills'
      WHEN 'CNY' THEN 'https://platform.kimi.com/docs/admin-api/billing-daily-bills' END
    AND (${bill}.reported_date=date(${bill}.reported_date,'+0 days')
      AND ${bill}.charge_period_start=strftime('%Y-%m-%dT%H:%M:%fZ',${bill}.reported_date,'-8 hours')
      AND ${bill}.charge_period_end=strftime('%Y-%m-%dT%H:%M:%fZ',${bill}.reported_date,'+16 hours')
      AND ${bill}.observed_at=strftime('%Y-%m-%dT%H:%M:%fZ',${bill}.observed_at,'+0 days')
      AND ${bill}.observed_at>=strftime('%Y-%m-%dT%H:%M:%fZ',${bill}.reported_date,'+23 hours'))
    AND ((${bill}.mapping_version='moonshot/1' AND ${bill}.completeness='complete' AND ${nativeBillAmount(bill)})
      OR (${bill}.mapping_version='${moonshotEmptyDailyBillVersion}' AND ${bill}.completeness='unknown' AND ${bill}.reported_cost IS NULL))`;
}

/** A contrary receipt for the same account and day supersedes an older or simultaneous copy. */
export function uncontradictedMoonshotBill(bill:'m'|'bill',through?:string,verifyPeer=false) {
  const proof = verifyPeer ? verifiedMoonshotBill('peer') : `(
    peer.mapping_version='moonshot/1' AND peer.completeness='complete' AND peer.reported_cost IS NOT NULL
    OR peer.mapping_version='${moonshotEmptyDailyBillVersion}' AND peer.completeness='unknown' AND peer.reported_cost IS NULL)`;
  return `NOT EXISTS (SELECT 1 FROM cost_records peer
    ${verifyPeer ? "JOIN connections owner ON owner.id=peer.connection_id AND owner.provider_id='moonshot'" : ''}
    WHERE peer.metric_id='${moonshotDailyCharge}' AND peer.mapping_version IN (${billVersions})
      AND peer.source_type='provider_api' AND peer.scope='account' AND peer.grain='daily' AND peer.resource_id IS NULL
      AND peer.source_record_key=${bill}.source_record_key AND peer.billing_account_key=${bill}.billing_account_key
      AND peer.billing_currency=${bill}.billing_currency AND peer.reported_date=${bill}.reported_date
      AND peer.source_ref=${bill}.source_ref AND peer.charge_period_start=${bill}.charge_period_start
      AND peer.charge_period_end=${bill}.charge_period_end AND peer.observed_at>=${bill}.observed_at
      ${through ? `AND peer.observed_at<=${through}` : ''}
      AND peer.reported_cost IS NOT ${bill}.reported_cost AND (${proof}))`;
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
