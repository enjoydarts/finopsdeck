import { utcDailyReportedCostSources } from '../../../../../packages/providers/src/forecast-sources.ts';
import { dailyCostLedgerCtes, dailyCostReportLimit, type DailyCostReading } from './daily-cost-evidence.ts';

/** Recheck the receipts used for the exact-decimal forecast in the same transaction as its first write. */
export function reportedForecastCaptureGuard(provider:'openai'|'oci',periodStart:string,matureThrough:string,
  days:readonly DailyCostReading[]) {
  const {metricId,sourceRef,maturityDays}=utcDailyReportedCostSources[provider];
  const training=days.toSorted((a,b)=>a.date.localeCompare(b.date)).map(r=>[r.date,r.sourceRecordKey,r.observedAt,r.amount]);
  // superseding receipts and withdrawals can land between the training read and the insert.
  const ctes=`scope AS (SELECT 1 AS count,?1 AS id), ${dailyCostLedgerCtes(provider,{
    metric:"'"+metricId+"'",mapping:"'"+provider+"/1'",ref:"'"+sourceRef+"'",
    start:'?14',end:'?15',through:"'9999-12-31T23:59:59.999Z'",canonicalObservedAt:true,boundedForecast:true
  })}, winners AS MATERIALIZED (SELECT * FROM ranked WHERE revision=1),
    training AS (
      SELECT substr(charge_period_start,1,10) AS day,source_record_key,observed_at,amount
      FROM winners WHERE billing_currency=?5
      GROUP BY charge_period_start
      HAVING COUNT(*)=1 AND typeof(amount)='text' AND length(CAST(amount AS BLOB))<=228
        AND source_revision IS NULL AND source_record_key=json_array('${metricId}','account',?5,charge_period_start,charge_period_end)
        AND billing_account_key ${provider==='oci' ? 'IS ?7' : 'IS NULL'} AND observed_at<=?11
        AND observed_at>=strftime('%Y-%m-%dT%H:%M:%fZ',charge_period_end,'+${maturityDays} days')
    )`;
  const current=`(SELECT count(*) FROM inputs)<=${dailyCostReportLimit}
    AND ?14=strftime('%Y-%m-01T00:00:00.000Z',?4)
    AND ?15=strftime('%Y-%m-%dT00:00:00.000Z',?4,'-${maturityDays} days')
    ${provider==='oci' ? 'AND NOT EXISTS (SELECT 1 FROM winners WHERE billing_account_key IS NOT NULL AND billing_account_key<>?7)' : ''}
    AND (SELECT count(*) FROM training)=?8
    AND (SELECT json_group_array(json_array(day,source_record_key,observed_at,amount) ORDER BY day) FROM training)=?16`;
  return {ctes,current,args:[periodStart+'T00:00:00.000Z',matureThrough+'T00:00:00.000Z',JSON.stringify(training)]};
}
