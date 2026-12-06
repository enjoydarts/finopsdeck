import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { ociCostAnalysisRef } from '../../../../../packages/providers/src/cost-mapping.ts';
import { utcDailyReportedCostSources } from '../../../../../packages/providers/src/forecast-sources.ts';
import type { DailyCostReading } from './daily-cost-evidence.ts';

type Peer = {
  overflow: number;
  connectionId: string|null;
  chargeStart: string;
  observedAt: string;
  currency: string;
  amount: string|null;
};
type PeerDay = {
  observedAt: string;
  amounts: Map<string,string>;
};

/** A peer can invalidate a selected receipt. It can never contribute amounts. */
export async function filterOciComparisonPeers(db:D1Database,connectionId:string,payer:string,asOf:string,
  selected:DailyCostReading[],limit:number):Promise<DailyCostReading[]|null> {
  const days=[...new Map(selected.map(({chargeStart,chargeEnd})=>[chargeStart,[chargeStart,chargeEnd]])).values()];
  const {maturityDays}=utcDailyReportedCostSources.oci;
  const {results}=await db.prepare(`
    WITH days(start,end) AS (SELECT value->>'$[0]',value->>'$[1]' FROM json_each(?1)),
    peer_inputs AS MATERIALIZED (
      SELECT m.rowid AS receipt
      FROM days d CROSS JOIN cost_records m INDEXED BY oci_comparison_peer_by_payer_day
      JOIN connections c ON c.id=m.connection_id AND c.provider_id='oci'
      WHERE m.billing_account_key=?2 AND m.charge_period_start=d.start AND m.connection_id<>?3
        AND m.metric_id='oci.daily_cost' AND m.resource_id IS NULL AND m.source_type='provider_api'
        AND m.scope='account' AND m.grain='daily'
        AND m.observed_at BETWEEN strftime('%Y-%m-%dT%H:%M:%fZ',d.end,'+${maturityDays} days') AND ?4
      LIMIT ${limit+1}
    ), inventory AS (SELECT count(*) AS total FROM peer_inputs)
    SELECT inventory.total>${limit} AS overflow,p.connection_id AS connectionId,p.charge_period_start AS chargeStart,
      p.observed_at AS observedAt,p.billing_currency AS currency,
      CASE WHEN p.completeness='complete'
        AND p.billed_cost IS NULL AND p.source_revision IS NULL AND p.billing_currency GLOB '[A-Z][A-Z][A-Z]'
        AND p.charge_period_end=strftime('%Y-%m-%dT%H:%M:%fZ',p.charge_period_start,'+1 day')
        AND p.observed_at=strftime('%Y-%m-%dT%H:%M:%fZ',p.observed_at,'+0 days')
        AND p.source_record_key=json_array(p.metric_id,'account',p.billing_currency,p.charge_period_start,p.charge_period_end)
        AND typeof(p.reported_cost)='text' AND length(CAST(p.reported_cost AS BLOB))<=228
        AND NOT EXISTS (
          SELECT 1 FROM cost_records contrary INDEXED BY oci_cost_anomaly_scope_by_day
          WHERE contrary.connection_id=p.connection_id AND contrary.charge_period_start=p.charge_period_start
            AND contrary.observed_at=p.observed_at AND contrary.metric_id='oci.daily_cost' AND contrary.resource_id IS NULL
            AND contrary.source_type='provider_api' AND contrary.scope='account' AND contrary.grain='daily'
            AND contrary.mapping_version='oci/1' AND contrary.source_ref=?5 AND contrary.charge_period_end=p.charge_period_end
            AND contrary.billing_account_key IS NOT p.billing_account_key
        ) THEN p.reported_cost END AS amount
    FROM inventory LEFT JOIN peer_inputs i ON inventory.total<=${limit}
    LEFT JOIN cost_records p ON p.rowid=i.receipt AND p.mapping_version='oci/1' AND p.source_ref=?5
    ORDER BY p.charge_period_start,p.connection_id,p.observed_at DESC
  `).bind(JSON.stringify(days),payer,connectionId,asOf,ociCostAnalysisRef).all<Peer>();
  if (results[0]?.overflow) return null;

  // Empty peer receipts carry no payer identity. Only a proven amount-bearing
  // partition can veto another connection. The selected ledger handles its own withdrawals.
  const byDay=new Map<string,PeerDay[]>();
  const candidates=results.filter(row=>row.connectionId!==null);
  for (const receipts of Map.groupBy(candidates,row=>JSON.stringify([row.connectionId,row.chargeStart])).values()) {
    // Reject incomplete timestamps as a whole. A failed read cannot clear a
    // previously proven competing receipt, and currencies cannot mix across reads.
    const winning=[...Map.groupBy(receipts,row=>row.observedAt).values()]
      .find(partition=>partition.every(row=>row.amount!==null && /^-?\d+(?:\.\d+)?$/.test(row.amount)));
    if (!winning) continue;
    const {chargeStart,observedAt}=winning[0]!;
    const matches=byDay.get(chargeStart) ?? [];
    matches.push({observedAt,amounts:new Map(winning.map(row=>[row.currency,row.amount!]))});
    byDay.set(chargeStart,matches);
  }
  return [...Map.groupBy(selected,row=>row.chargeStart)].flatMap(([day,rows])=>{
    // The selected ledger has already ranked across currencies for the day.
    const peers=(byDay.get(day) ?? []).filter(peer=>peer.observedAt>=rows[0]!.observedAt);
    if (peers.some(peer=>peer.amounts.size!==rows.length || rows.some(row=>!peer.amounts.has(row.currency)))) return [];
    return rows.filter(row=>!peers.some(peer=>subtractDecimal(peer.amounts.get(row.currency)!,row.amount)!=='0'));
  });
}
