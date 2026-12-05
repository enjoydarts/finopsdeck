import type { VercelChargeKind } from '../../../../../packages/plugin-sdk/src/cost.ts';
import { pacificDay } from '../../../../../packages/plugin-sdk/src/time.ts';
import type { CostChangeWindows } from '../../../../../packages/pricing/src/cost-changes.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import { resolveVercelBillingScope } from '../../../../../packages/providers/vercel/billing.ts';
import { dailyCostReportLimit, type DailyCostEvidenceReport, type DailyCostReading } from './daily-cost-evidence.ts';
import { activeVercelTeamLedgerDay, vercelBilledMetric, vercelBillingDayMarker, vercelChargeDocs, vercelTeamScopeChangeVersion } from './vercel-billing-coverage.ts';

type VercelEvidence = DailyCostEvidenceReport & {chargeKinds?:Map<string,VercelChargeKind>};

interface Receipt {
  connections:number; connectionId:string|null; label:string|null; total:number;
  own:number; version:string; date:string|null; chargeStart:string; chargeEnd:string; observedAt:string;
  payer:string|null; sourceKey:string|null; resource:string|null; amount:string|null; active:number; chargeKind?:VercelChargeKind|null;
}

type EvidenceWindow = CostChangeWindows | CostChangeWindows['current'];

function chargeDays(windows:EvidenceWindow) {
  const days=[];
  for (const {start,end} of 'current' in windows ? [windows.previous,windows.current] : [windows]) {
    for (let time=Date.parse(start);time<Date.parse(end);time+=86_400_000) {
      days.push(pacificDay(new Date(time).toISOString().slice(0,10)));
    }
  }
  return days;
}

function scopeIdentity(row:Receipt):string|null {
  if (!row.sourceKey || !row.payer) return null;
  try {
    const money=row.version==='vercel/2';
    const resource:unknown=money ? JSON.parse(row.sourceKey)?.[1] : row.resource;
    if (typeof resource!=='string') return null;
    const scope=resolveVercelBillingScope(resource.startsWith('team/')
      ? {teamId:resource.slice(5)} : {organizationId:resource.slice('organization/'.length)});
    if (scope.resourceId!==resource) return null;
    const marker=[row.version,row.payer,row.chargeStart];
    const key=money ? [vercelBilledMetric,resource,'USD',row.chargeStart,row.chargeEnd] : [...marker,row.observedAt];
    const legacyParent=row.version===vercelTeamScopeChangeVersion && row.sourceKey===JSON.stringify(marker);
    if (row.sourceKey!==JSON.stringify(key) && !legacyParent) return null;
    return scope.kind==='team' ? resource : scope.id;
  } catch {
    return null;
  }
}

// A single payer can produce many immutable empty confirmations. The two indexed
// extremes identify any payer change without returning every confirmation.
// activeVercelTeamLedgerDay separately checks withdrawals at the amount's own revision.
function markerPayer(order:'ASC'|'DESC') {
  return `(SELECT absent.rowid FROM cost_records absent WHERE absent.connection_id=s.id
    AND absent.charge_period_start=d.start AND absent.charge_period_end=d.end
    AND absent.observed_at BETWEEN d.end AND ?3 AND ${vercelBillingDayMarker('absent')}
    ORDER BY absent.billing_account_key ${order},absent.observed_at ${order} LIMIT 1)`;
}

export async function loadVercelCostEvidence(db:D1Database,windows:EvidenceWindow,observedThrough:string,
  connectionId?:string, options:{includeChargeKind?:boolean}={}):Promise<VercelEvidence> {
  // This indexed lookup is needed only for anomalies. A classification describes
  // one exact revision; older receipts remain valid for the other billing reports.
  const classification = options.includeChargeKind ? `CASE WHEN m.mapping_version='vercel/2'
    AND length(CAST(m.source_record_key AS BLOB))<=384 AND length(CAST(m.billed_cost AS BLOB)) BETWEEN 1 AND 128
    AND length(CAST(m.billing_account_key AS BLOB))=64 THEN
    (SELECT CASE WHEN provenance.charge_kind IN ('usage','adjustment','non_usage') THEN provenance.charge_kind END
     FROM vercel_daily_charge_provenance provenance
     WHERE provenance.connection_id=m.connection_id AND provenance.source_record_key=m.source_record_key
       AND provenance.observed_at=m.observed_at AND provenance.billing_account_key=m.billing_account_key
       AND provenance.billed_cost=m.billed_cost) END AS chargeKind,` : '';
  // Join the indexed charge starts to both true Pacific midnights, including 23/25-hour days.
  // Only the selected connection supplies money. Same-payer peers can contradict a local receipt.
  const {results}=await db.prepare(`WITH accounts AS MATERIALIZED (
      SELECT id,label FROM connections WHERE provider_id='vercel' AND ${connectionId===undefined ? '?1 IS NULL' : 'id=?1'} LIMIT 2
    ), scope AS (SELECT count(*) AS connections,min(id) AS id FROM accounts),
    days AS (SELECT value->>'periodStart' AS start,value->>'periodEnd' AS end FROM json_each(?2)),
    inputs AS MATERIALIZED (
      SELECT m.rowid AS receipt FROM scope s CROSS JOIN days d CROSS JOIN cost_records m
      WHERE s.connections=1 AND m.connection_id=s.id AND m.metric_id='${vercelBilledMetric}'
        AND m.mapping_version='vercel/2'
        AND m.charge_period_start=d.start AND m.charge_period_end=d.end AND m.observed_at BETWEEN d.end AND ?3
        AND m.source_ref='${vercelChargeDocs}' AND m.billing_currency='USD' AND m.grain='daily' AND m.scope='account'
        AND m.source_type='native_focus'
      LIMIT ${dailyCostReportLimit+1}
    ), marker_days AS MATERIALIZED (
      SELECT ${markerPayer('ASC')} AS first,${markerPayer('DESC')} AS last
      FROM scope s CROSS JOIN days d WHERE s.connections=1
    ), markers AS (
      SELECT first AS receipt FROM marker_days UNION SELECT last FROM marker_days
    ), anchors AS MATERIALIZED (
      SELECT m.billing_account_key AS payer,m.charge_period_start AS start,m.charge_period_end AS end,min(m.observed_at) AS since
      FROM inputs i CROSS JOIN cost_records m WHERE m.rowid=i.receipt AND m.mapping_version='vercel/2'
        AND (SELECT count(*) FROM inputs)<=${dailyCostReportLimit}
      GROUP BY payer,start,end
    ), peers AS MATERIALIZED (
      SELECT p.rowid AS receipt FROM scope s CROSS JOIN anchors a CROSS JOIN cost_records p
      JOIN connections owner ON owner.id=p.connection_id AND owner.provider_id='vercel'
      WHERE p.connection_id<>s.id AND p.metric_id='${vercelBilledMetric}' AND p.mapping_version='vercel/2'
        AND p.billing_account_key=a.payer AND p.charge_period_start=a.start AND p.charge_period_end=a.end
        AND p.observed_at BETWEEN a.since AND ?3 AND p.source_type='native_focus' AND p.source_ref='${vercelChargeDocs}'
        AND p.billing_currency='USD' AND p.grain='daily' AND p.scope='account'
      LIMIT ${dailyCostReportLimit+1}
    ), candidates AS (
      SELECT receipt,1 AS own FROM inputs UNION ALL SELECT receipt,1 FROM markers WHERE receipt IS NOT NULL
      UNION ALL SELECT receipt,0 FROM peers
    ), stats AS (SELECT count(*) AS total FROM candidates), receipts AS (
      SELECT c.own,m.mapping_version AS version,substr(m.charge_period_start,1,10) AS date,
        m.charge_period_start AS chargeStart,m.charge_period_end AS chargeEnd,m.observed_at AS observedAt,
        CASE WHEN length(CAST(m.billing_account_key AS BLOB))=64 THEN m.billing_account_key END AS payer,
        CASE WHEN length(CAST(m.source_record_key AS BLOB))<=384 THEN m.source_record_key END AS sourceKey,
        CASE WHEN length(CAST(m.resource_id AS BLOB))<=140 THEN m.resource_id END AS resource,
        CASE WHEN m.mapping_version='vercel/2' AND m.focus_input_version='1.3' AND m.reported_date=substr(m.charge_period_start,1,10)
          AND m.resource_id IS NULL AND m.completeness='complete' AND m.reported_cost IS NULL
          AND m.estimated_cost IS NULL AND m.manual_cost IS NULL AND typeof(m.billed_cost)='text'
          AND length(CAST(m.billed_cost AS BLOB)) BETWEEN 1 AND 128
          THEN m.billed_cost END AS amount,
        ${classification}
        CASE WHEN c.own AND m.mapping_version='vercel/2' THEN ${activeVercelTeamLedgerDay('?','m')} END AS active
      FROM stats CROSS JOIN candidates c CROSS JOIN cost_records m WHERE stats.total<=${dailyCostReportLimit}
        AND m.rowid=c.receipt AND m.observed_at=strftime('%Y-%m-%dT%H:%M:%fZ',m.observed_at,'+0 days')
    )
    SELECT s.connections,a.id AS connectionId,a.label,stats.total,r.*
    FROM scope s CROSS JOIN stats LEFT JOIN accounts a ON s.connections=1 AND a.id=s.id
    LEFT JOIN receipts r ON 1 ORDER BY r.date,r.observedAt DESC`)
    .bind(connectionId ?? null,JSON.stringify(chargeDays(windows)),observedThrough,observedThrough).all<Receipt>();
  const first=results[0]!;
  const connection=first.connections===1 ? {id:first.connectionId!,label:first.label!} : null;
  const empty=(state:'no_connection'|'ambiguous_scope'|'too_many'):DailyCostEvidenceReport=>({state,connection,rows:[],currencies:[]});
  if (!connection) return empty(first.connections ? 'ambiguous_scope' : 'no_connection');
  if (first.total>dailyCostReportLimit) return empty('too_many');

  const hashes=new Map<string,string>();
  const payers=new Set<string>();
  const rows:DailyCostReading[]=[];
  const chargeKinds=options.includeChargeKind ? new Map<string,VercelChargeKind>() : undefined;
  for (const [date,day] of Map.groupBy(results,row=>row.date)) {
    if (!date) continue;
    // Rows are ordered newest first. A partial or conflicting local revision leaves a gap.
    const latest=day.find(row=>row.own);
    if (!latest) continue;
    let eligible=true;
    let kind=latest.chargeKind ?? 'unclassified';
    let newestVerifiedAt:string|undefined;
    for (const row of day) {
      const identity=scopeIdentity(row);
      if (identity && !hashes.has(identity)) hashes.set(identity,await accountKey('vercel',identity));
      const verified=identity!==null && hashes.get(identity)===row.payer;
      if (row.own && verified) payers.add(identity);
      if (row.observedAt<latest.observedAt) continue;
      if (row.own && (!verified || !row.active)) eligible=false;
      if (verified) {
        // A newer or tied verified peer can invalidate the local charge category,
        // even when the two connections agree on the exact billed amount.
        if (chargeKinds && row.chargeKind!==latest.chargeKind) kind='unclassified';
        newestVerifiedAt ??= row.observedAt;
        if (row.observedAt===newestVerifiedAt && row.amount!==latest.amount) eligible=false;
      }
    }
    if (eligible && latest.sourceKey && latest.amount!==null && latest.amount!=='-0' &&
        /^-?(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/.test(latest.amount)) {
      chargeKinds?.set(date,kind);
      rows.push({date,amount:latest.amount,currency:'USD',sourceRecordKey:latest.sourceKey,chargeStart:latest.chargeStart,
        chargeEnd:latest.chargeEnd,observedAt:latest.observedAt,projects:[]});
    }
  }
  if (payers.size>1) return empty('ambiguous_scope');
  return {state:'ready',connection,rows,currencies:['USD'],...(chargeKinds && {chargeKinds})};
}
