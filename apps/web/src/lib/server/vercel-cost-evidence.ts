import type { VercelChargeKind } from '../../../../../packages/plugin-sdk/src/cost.ts';
import { pacificDay } from '../../../../../packages/plugin-sdk/src/time.ts';
import type { CostChangeWindows } from '../../../../../packages/pricing/src/cost-changes.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import { resolveVercelBillingScope } from '../../../../../packages/providers/vercel/billing.ts';
import { dailyCostReportLimit, evidenceWindowCurrencies, type DailyCostEvidenceReport, type DailyCostReading } from './daily-cost-evidence.ts';
import { activeVercelTeamLedgerDay, vercelBilledMetric, vercelBillingDayMarker, vercelChargeDocs, vercelTeamScopeChangeVersion } from './vercel-billing-coverage.ts';

export type VercelEvidence = DailyCostEvidenceReport & {
  chargeKinds?:Map<string,VercelChargeKind>;billingAccountKey?:string;teamBilledByOrganization?:true;
};

export interface VercelEvidenceReceipt {
  own:number; version:string; date:string|null; chargeStart:string; chargeEnd:string; observedAt:string;
  payer:string|null; sourceKey:string|null; resource:string|null; amount:string|null; active:number; chargeKind?:VercelChargeKind|null;
}

type EvidenceWindow = CostChangeWindows | CostChangeWindows['current'];

export function vercelChargeDays(windows:EvidenceWindow) {
  const days=[];
  for (const {start,end} of 'current' in windows ? [windows.previous,windows.current] : [windows]) {
    for (let time=Date.parse(start);time<Date.parse(end);time+=86_400_000) {
      days.push(pacificDay(new Date(time).toISOString().slice(0,10)));
    }
  }
  return days;
}

function scopeIdentity(row:VercelEvidenceReceipt):string|null {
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
// extremes detect different payer identities without returning every confirmation.
// activeVercelTeamLedgerDay separately checks withdrawals at the amount's own revision.
function markerPayer(order:'ASC'|'DESC',through:string) {
  return `(SELECT absent.rowid FROM cost_records absent WHERE absent.connection_id=s.id
    AND absent.charge_period_start=d.start AND absent.charge_period_end=d.end
    AND absent.observed_at BETWEEN d.end AND ${through} AND ${vercelBillingDayMarker('absent')}
    ORDER BY absent.billing_account_key ${order},absent.observed_at ${order} LIMIT 1)`;
}

// Parameters are trusted SQL expressions. The same bounded receipt set is used by the
// manual reports, the scheduled assessment, and its in-transaction evidence check.
export function vercelCostEvidenceCtes(accountScope:string,days:string,through:string,includeChargeKind:boolean,
  verifyCurrentTeamPayer = false) {
  // This indexed lookup is needed only for anomalies. A classification describes
  // one exact revision; older receipts remain valid for the other billing reports.
  const classification = includeChargeKind ? `CASE WHEN m.mapping_version='vercel/2' AND m.source_revision IS NULL
    AND length(CAST(m.source_record_key AS BLOB))<=384 AND length(CAST(m.billed_cost AS BLOB)) BETWEEN 1 AND 128
    AND length(CAST(m.billing_account_key AS BLOB))=64 THEN
    (SELECT CASE WHEN provenance.charge_kind IN ('usage','adjustment','non_usage') THEN provenance.charge_kind END
     FROM vercel_daily_charge_provenance provenance
     WHERE provenance.connection_id=m.connection_id AND provenance.source_record_key=m.source_record_key
       AND provenance.observed_at=m.observed_at AND provenance.billing_account_key=m.billing_account_key
       AND provenance.billed_cost=m.billed_cost) END AS chargeKind,` : '';
  // Empty reports for the same payer can occupy both indexed extremes. A scoped forecast
  // also retains explicit payer changes, which a later empty report cannot reverse.
  const teamChanges = verifyCurrentTeamPayer ? `UNION SELECT receipt FROM (
      SELECT absent.rowid AS receipt FROM scope s CROSS JOIN days d CROSS JOIN cost_records absent
      WHERE s.connections=1 AND absent.connection_id=s.id AND absent.mapping_version='${vercelTeamScopeChangeVersion}'
        AND absent.charge_period_start=d.start AND absent.charge_period_end=d.end
        AND absent.observed_at BETWEEN d.end AND ${through} AND ${vercelBillingDayMarker('absent')}
      LIMIT ${dailyCostReportLimit+1}
    )` : '';
  // Join the indexed charge starts to both true Pacific midnights, including 23/25-hour days.
  // Only the selected connection supplies money. Same-payer peers can contradict a local receipt.
  return `${accountScope},
    days AS (SELECT value->>'periodStart' AS start,value->>'periodEnd' AS end FROM json_each(${days})),
    inputs AS MATERIALIZED (
      SELECT m.rowid AS receipt FROM scope s CROSS JOIN days d CROSS JOIN cost_records m
      WHERE s.connections=1 AND m.connection_id=s.id AND m.metric_id='${vercelBilledMetric}'
        AND m.mapping_version='vercel/2'
        AND m.charge_period_start=d.start AND m.charge_period_end=d.end AND m.observed_at BETWEEN d.end AND ${through}
        AND m.source_ref='${vercelChargeDocs}' AND m.billing_currency='USD' AND m.grain='daily' AND m.scope='account'
        AND m.source_type='native_focus'
      LIMIT ${dailyCostReportLimit+1}
    ), marker_days AS MATERIALIZED (
      SELECT ${markerPayer('ASC',through)} AS first,${markerPayer('DESC',through)} AS last
      FROM scope s CROSS JOIN days d WHERE s.connections=1
    ), markers AS (
      SELECT DISTINCT CASE side.value WHEN 0 THEN first ELSE last END AS receipt
      FROM marker_days CROSS JOIN json_each('[0,1]') side
      ${teamChanges}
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
        AND p.observed_at BETWEEN a.since AND ${through} AND p.source_type='native_focus' AND p.source_ref='${vercelChargeDocs}'
        AND p.billing_currency='USD' AND p.grain='daily' AND p.scope='account'
      LIMIT ${dailyCostReportLimit+1}
    ), candidates AS (
      SELECT receipt,1 AS own FROM inputs UNION ALL SELECT receipt,1 FROM markers WHERE receipt IS NOT NULL
      UNION ALL SELECT receipt,0 FROM peers
    ), counted AS MATERIALIZED (SELECT candidates.*,count(*) OVER () AS total FROM candidates),
    stats AS (SELECT coalesce(max(total),0) AS total FROM counted), receipts AS (
      SELECT c.receipt,c.own,m.mapping_version AS version,substr(m.charge_period_start,1,10) AS date,
        m.charge_period_start AS chargeStart,m.charge_period_end AS chargeEnd,m.observed_at AS observedAt,
        CASE WHEN typeof(m.billing_account_key)='text' AND length(CAST(m.billing_account_key AS BLOB))=64 THEN m.billing_account_key END AS payer,
        CASE WHEN typeof(m.source_record_key)='text' AND length(CAST(m.source_record_key AS BLOB))<=384 THEN m.source_record_key END AS sourceKey,
        CASE WHEN typeof(m.resource_id)='text' AND length(CAST(m.resource_id AS BLOB))<=140 THEN m.resource_id END AS resource,
        CASE WHEN m.mapping_version='vercel/2' AND m.focus_input_version='1.3' AND m.reported_date=substr(m.charge_period_start,1,10)
          AND m.resource_id IS NULL AND m.completeness='complete' AND m.reported_cost IS NULL
          AND m.estimated_cost IS NULL AND m.manual_cost IS NULL AND typeof(m.billed_cost)='text'
          AND length(CAST(m.billed_cost AS BLOB)) BETWEEN 1 AND 128
          THEN m.billed_cost END AS amount,
        ${classification}
        CASE WHEN c.own AND m.mapping_version='vercel/2' THEN ${activeVercelTeamLedgerDay(through,'m')} END AS active
      FROM counted c CROSS JOIN cost_records m WHERE c.total<=${dailyCostReportLimit}
        AND m.rowid=c.receipt AND m.observed_at=strftime('%Y-%m-%dT%H:%M:%fZ',m.observed_at,'+0 days')
    )`;
}

// Keep the exact bounded receipt inputs in a deterministic order for in-transaction rechecks.
export function vercelReceiptSnapshotCtes(connection:string,days:string,through:string,includeChargeKind:boolean) {
  const ledger=vercelCostEvidenceCtes(`scope AS (SELECT 1 AS connections,${connection} AS id)`,days,through,includeChargeKind);
  return `${ledger}, vercel_snapshot AS MATERIALIZED (
    SELECT json_group_array(json_object('own',own,'version',version,'date',date,'chargeStart',chargeStart,'chargeEnd',chargeEnd,
      'observedAt',observedAt,'payer',payer,'sourceKey',sourceKey,'resource',resource,'amount',amount,${includeChargeKind ? "'chargeKind',chargeKind," : ''}
      'active',active) ORDER BY date,observedAt DESC,receipt) AS signature FROM receipts)`;
}

export async function loadVercelCostEvidence(db:D1Database,windows:EvidenceWindow,observedThrough:string,
  connectionId?:string,options:{includeChargeKind?:boolean;currentStart?:string;verifyCurrentTeamPayer?:boolean}={}):Promise<VercelEvidence> {
  const accountScope=`accounts AS MATERIALIZED (
      SELECT id,label FROM connections WHERE provider_id='vercel' AND ${connectionId===undefined ? '?1 IS NULL' : 'id=?1'} LIMIT 2
    ), scope AS (SELECT count(*) AS connections,min(id) AS id FROM accounts)`;
  const ctes=vercelCostEvidenceCtes(accountScope,'?2','?3',!!options.includeChargeKind,options.verifyCurrentTeamPayer);
  const {results}=await db.prepare(`WITH ${ctes}
    SELECT s.connections,a.id AS connectionId,a.label,stats.total,r.*
    FROM scope s CROSS JOIN stats LEFT JOIN accounts a ON s.connections=1 AND a.id=s.id
    LEFT JOIN receipts r ON 1 ORDER BY r.date,r.observedAt DESC,r.receipt`)
    .bind(connectionId ?? null,JSON.stringify(vercelChargeDays(windows)),observedThrough)
    .all<VercelEvidenceReceipt & {connections:number;connectionId:string|null;label:string|null;total:number}>();
  const first=results[0]!;
  const connection=first.connections===1 ? {id:first.connectionId!,label:first.label!} : null;
  if (!connection || first.total>dailyCostReportLimit) {
    const state=!connection ? (first.connections ? 'ambiguous_scope' : 'no_connection') : 'too_many';
    return {state,connection,rows:[],currencies:[]};
  }
  return resolveVercelEvidenceReceipts(results,connection,!!options.includeChargeKind,options.currentStart,options.verifyCurrentTeamPayer);
}

export async function resolveVercelEvidenceReceipts(results:VercelEvidenceReceipt[],connection:{id:string;label:string},
  includeChargeKind:boolean,currentStart?:string,verifyCurrentTeamPayer = false):Promise<VercelEvidence> {
  const hashes=new Map<string,string>();
  const payers=new Set<string>();
  const witnessed:{date:string;currency:string}[]=[];
  const rows:DailyCostReading[]=[];
  const chargeKinds=includeChargeKind ? new Map<string,VercelChargeKind>() : undefined;
  let latestTeamChange:VercelEvidenceReceipt|undefined;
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
      if (row.own && verified) {
        payers.add(identity);
        if (currentStart !== undefined) witnessed.push({date,currency:'USD'});
        if (verifyCurrentTeamPayer && row.version===vercelTeamScopeChangeVersion && identity.startsWith('team/') &&
            (!latestTeamChange || row.chargeStart>latestTeamChange.chargeStart)) latestTeamChange=row;
      }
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
  if (payers.size>1) return {state:'ambiguous_scope',connection,rows:[],currencies:[]};
  // Paired Pacific charge dates take precedence over collection times for different days.
  // A late backfill of an earlier directly billed day does not establish the current payer.
  const last = rows.at(-1);
  if (latestTeamChange && (!last || last.chargeStart<latestTeamChange.chargeStart ||
      (last.chargeStart===latestTeamChange.chargeStart && last.observedAt<=latestTeamChange.observedAt))) {
    return {state:'ready',connection,rows:[],currencies:['USD'],teamBilledByOrganization:true};
  }
  const [payer]=payers;
  return {state:'ready',connection,rows,currencies:['USD'],...evidenceWindowCurrencies(currentStart,witnessed,{implicitCurrentCurrency:'USD'}),...(chargeKinds && {chargeKinds}),...(payer && {billingAccountKey:hashes.get(payer)})};
}
