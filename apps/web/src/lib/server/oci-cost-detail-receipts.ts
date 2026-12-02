import type { CostRecord, ProviderObservation } from '../../../../../packages/plugin-sdk/src/index.ts';
import { ociCostAnalysisRef } from '../../../../../packages/providers/src/cost-mapping.ts';

const maxBytes = 512 * 1024;
const encoder = new TextEncoder();
type Job = {connectionId:string; generation:number; leaseToken:string; historyDate?:string};
type Snapshot = {ids:Set<string>; rows:string[]; bytes:number};
const receiptKey = (start:string,end:string,currency:string,time:string) => JSON.stringify([start,end,currency,time]);

export function ociCostDetailReceiptWrites(db: D1Database, job: Job, records: readonly CostRecord[],
  points: readonly ProviderObservation[]): D1PreparedStatement[] {
  const eligible = records.filter(record => record.connectionId === job.connectionId && record.metricId === 'oci.daily_cost'
    && record.resourceId === null && record.scope === 'account' && record.grain === 'daily' && record.mappingVersion === 'oci/1'
    && record.sourceType === 'provider_api' && record.sourceRef === ociCostAnalysisRef && record.billingAccountKey
    && record.completeness === 'complete' && record.reportedCost !== null && record.billedCost === null
    && record.chargePeriodStart && record.chargePeriodEnd);
  if (!eligible.length) return [];
  // Ledger writes keep the first copy of an identical source revision and receipt.
  const unique = new Map<string,CostRecord>();
  for (const record of eligible) {
    const version = JSON.stringify([record.sourceRecordKey,record.observedAt,record.sourceRevision]);
    if (!unique.has(version)) unique.set(version,record);
  }
  const accounts = [...unique.values()];
  const snapshots = new Map<string,Snapshot | null>();
  for (const record of accounts) {
    const key = receiptKey(record.chargePeriodStart!,record.chargePeriodEnd!,record.billingCurrency,record.observedAt);
    snapshots.set(key,{ids:new Set(),rows:[],bytes:2});
  }
  for (const point of points) {
    const kind = point.metricId === 'oci.daily_service_cost' ? 'service' : point.metricId === 'oci.daily_resource_cost' ? 'resource' : null;
    if (!kind || !point.periodStart || !point.periodEnd || !point.currency || point.source !== 'api' || point.quality !== 'actual'
      || point.coverage !== 'resource' || point.completeness !== 'complete' || point.kind !== 'cost' || point.unit !== 'money'
      || !point.resourceId.startsWith(kind + '/') || point.resourceId.length <= kind.length + 1) continue;
    const key = receiptKey(point.periodStart,point.periodEnd,point.currency,point.observedAt);
    const snapshot = snapshots.get(key);
    if (!snapshot) continue;
    if (snapshot.ids.has(point.resourceId) || point.resourceId.length > maxBytes
      || point.value.length > 512 || !/^-?\d+(?:\.\d+)?$/.test(point.value)) {
      snapshots.set(key,null);
      continue;
    }
    const row = JSON.stringify([kind,point.resourceId,point.value]);
    snapshot.bytes += encoder.encode(row).byteLength + (snapshot.rows.length ? 1 : 0);
    if (snapshot.bytes > maxBytes) {
      snapshots.set(key,null);
      continue;
    }
    snapshot.ids.add(point.resourceId);
    snapshot.rows.push(row);
  }

  const historyGuard = job.historyDate ? `AND EXISTS (SELECT 1 FROM connection_backfills h
    WHERE h.connection_id = c.id AND h.status = 'pending' AND h.next_date = ?)` : '';
  return accounts.map(record => {
    const snapshot = snapshots.get(receiptKey(record.chargePeriodStart!,record.chargePeriodEnd!,record.billingCurrency,record.observedAt));
    const details = snapshot ? '[' + snapshot.rows.join(',') + ']' : null;
    // Only anchor the receipt that survived the preceding ledger upsert in this batch.
    return db.prepare(`INSERT INTO oci_cost_detail_receipts (connection_id,source_record_key,observed_at,details)
      SELECT c.id,m.source_record_key,m.observed_at,? FROM connections c JOIN cost_records m ON m.connection_id = c.id
      WHERE c.id = ? AND c.provider_id = 'oci' AND c.generation = ? AND c.lease_token = ? AND c.status <> 'paused'
        AND m.source_record_key = ? AND m.observed_at = ? AND m.source_revision IS ?
        AND m.metric_id = 'oci.daily_cost' AND m.resource_id IS NULL AND m.scope = 'account' AND m.grain = 'daily'
        AND m.mapping_version = 'oci/1' AND m.source_type = 'provider_api' AND m.completeness = 'complete' AND m.billed_cost IS NULL
        AND m.billing_account_key = ? AND m.reported_cost = ? ${historyGuard}
      ON CONFLICT (connection_id,source_record_key) DO UPDATE SET observed_at = excluded.observed_at,details = excluded.details
      WHERE excluded.observed_at <> oci_cost_detail_receipts.observed_at`).bind(details,job.connectionId,job.generation,job.leaseToken,
        record.sourceRecordKey,record.observedAt,record.sourceRevision,record.billingAccountKey,record.reportedCost,
        ...(job.historyDate ? [job.historyDate] : []));
  });
}
