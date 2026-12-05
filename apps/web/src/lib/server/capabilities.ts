import { capabilityKeys, type CapabilityReport, type CollectionSource } from '../../../../../packages/plugin-sdk/src/index.ts';
import { verifiedCloudflareWorkersPaidQuotaWindow } from './cloudflare-allowance-evidence.ts';

export type ConnectionCapabilityReport = CapabilityReport;
const incompletePartitionError: NonNullable<CollectionSource['error']> = 'upstream_error';

export async function loadConnectionCapabilities(db: D1Database, connectionId: string): Promise<ConnectionCapabilityReport | null> {
  const row = await db.prepare(`SELECT p.report, CASE
    WHEN c.provider_id = 'cloudflare' AND json_extract(p.report,'$.quotas') = 'supported' THEN EXISTS (
      SELECT 1 FROM quota_windows q WHERE q.connection_id = c.id AND ${verifiedCloudflareWorkersPaidQuotaWindow('q')}
        AND q.observed_at <= ?2 AND ?2 < q.window_end
    ) ELSE 1 END AS verifiedQuotas
    FROM connection_capabilities p JOIN connections c ON c.id = p.connection_id WHERE p.connection_id = ?1`)
    .bind(connectionId,new Date().toISOString()).first<{report:string;verifiedQuotas:number}>();
  if (!row) return null;
  const stored = JSON.parse(row.report) as Partial<CapabilityReport>;
  return Object.fromEntries(capabilityKeys.map(key => [key,
    key === 'quotas' && !row.verifiedQuotas ? 'unknown' : stored[key] ?? 'unknown'])) as ConnectionCapabilityReport;
}

export function capabilityWrite(db: D1Database, job: {connectionId:string;generation:number;leaseToken:string;observedAt:string;historyDate?:string}, report: CapabilityReport) {
  // Unknown means that this source was not tested. Retain earlier evidence until a scoped check changes it.
  const evidence = Object.fromEntries(capabilityKeys.flatMap(key => report[key] === 'unknown' ? [] : [[key,report[key]]]));
  const historyGuard = job.historyDate ? `AND EXISTS (SELECT 1 FROM connection_backfills h
    WHERE h.connection_id = c.id AND h.status = 'pending' AND h.next_date = ?)` : '';
  return db.prepare(`INSERT INTO connection_capabilities (connection_id,checked_at,report)
    SELECT c.id, ?, ? FROM connections c WHERE c.id = ? AND c.generation = ? AND c.lease_token = ? AND c.status <> 'paused' ${historyGuard}
    ON CONFLICT (connection_id) DO UPDATE SET checked_at = excluded.checked_at,
      report = json_patch(connection_capabilities.report,excluded.report)
    WHERE excluded.checked_at >= connection_capabilities.checked_at
  `).bind(job.observedAt,JSON.stringify(evidence),job.connectionId,job.generation,job.leaseToken,
    ...(job.historyDate ? [job.historyDate] : []));
}

export function mergeCollectionSources(previous: string | null, current?: readonly CollectionSource[], completeSourceId?: string) {
  if (!current) return null;
  const collected = previous ? JSON.parse(previous) as CollectionSource[] : [];
  const byId = new Map(collected.map(source => [source.id, source]));
  for (const source of current) {
    const prior = source.id === completeSourceId ? byId.get(source.id) : undefined;
    if (!source.error && prior?.error) continue;
    // A source requiring complete coverage cannot combine an empty partition with a covered one.
    if (!source.error && prior && source.status !== prior.status) {
      byId.set(source.id,{id:source.id,status:'unavailable',error:incompletePartitionError});
    } else byId.set(source.id,source);
  }
  return JSON.stringify([...byId.values()]);
}
