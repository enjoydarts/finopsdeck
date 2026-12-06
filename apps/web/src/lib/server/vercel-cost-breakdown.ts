import { isVercelBreakdownText, isVercelConsumedUnit, vercelBreakdownMaxBytes, vercelBreakdownMaxGroups,
  type CostRecord, type VercelCostBreakdownItem, type VercelProductUsageItem } from '../../../../../packages/plugin-sdk/src/cost.ts';
import { pacificDay, previousPacificDay } from '../../../../../packages/plugin-sdk/src/time.ts';
import type { CollectionPage } from '../../../../../packages/plugin-sdk/src/types.ts';
import { addDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import { isVercelOrganizationScope, vercelTeamIdPattern } from '../../../../../packages/providers/vercel/billing.ts';
import type { CollectionJob } from './collector.ts';
import { costRecordWrites } from './cost-records.ts';
import type { DailyCostReading } from './daily-cost-evidence.ts';
import { activeVercelTeamLedgerDay, vercelBilledMetric, vercelChargeDocs } from './vercel-billing-coverage.ts';

type Group = VercelCostBreakdownItem;
type Dimension = 'products'|'teams';
type Breakdown = Record<Dimension,Group[][]|null> & {
  productUsage?:VercelProductUsageItem[][];
  productsLimited?:true;
  teamsLimited?:true;
  productUsageLimited?:true;
};
const encoder = new TextEncoder();
const comparisonDays = 64;
const readBytes = 512 * 1024;
const readGroups = 2500;
const peerLimit = 256;
const validAmount = (s:unknown):s is string => typeof s==='string' && s.length<=128 && s!=='-0' &&
  /^-?(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/.test(s);
const sourceKey = (resource:string,start:string,end:string) => JSON.stringify([vercelBilledMetric,resource,'USD',start,end]);

function groups(dimension:Dimension, input:unknown, unallocated:unknown, amount:string, resource:string):Group[]|null {
  const teams = dimension==='teams';
  if (!Array.isArray(input) || input.length>vercelBreakdownMaxGroups || (!teams && !input.length) ||
      !validAmount(amount) || !validAmount(unallocated)) return null;
  const teamScope = teams && resource.startsWith('team/');
  if (teamScope && (unallocated!=='0' || input.length!==1)) return null;
  const seen = new Set<string>();
  const rows:Group[] = [];
  let total = unallocated;
  for (const row of input) {
    if (!row || !isVercelBreakdownText(row.id) || !isVercelBreakdownText(row.label) || !validAmount(row.amount) ||
        seen.has(row.id) || (teams && !vercelTeamIdPattern.test(row.id)) || (teamScope && resource!=='team/'+row.id)) return null;
    seen.add(row.id);
    rows.push({id:row.id,label:row.label,amount:row.amount});
    total=addDecimal(total,row.amount);
  }
  if (total!==amount || encoder.encode(JSON.stringify(rows)).length>vercelBreakdownMaxBytes) return null;
  return rows.sort((a,b)=>a.id<b.id ? -1 : a.id>b.id ? 1 : 0);
}

function productUsageRows(input:unknown, products:Group[]|null):VercelProductUsageItem[]|null {
  if (!products || !Array.isArray(input) || input.length>products.length) return null;
  const billedBySku=new Map(products.map(({id,amount})=>[id,amount]));
  const rows:VercelProductUsageItem[]=[];
  for (const row of input) {
    if (!row || typeof row!=='object' || Array.isArray(row) || Object.keys(row).length!==4 ||
        !isVercelConsumedUnit(row.unit) || !validAmount(row.quantity) || row.quantity.startsWith('-') ||
        !validAmount(row.effectiveCost)) return null;
    const billed=billedBySku.get(row.id);
    if (billed===undefined || billed.startsWith('-') || subtractDecimal(row.effectiveCost,billed).startsWith('-') ||
        (row.quantity==='0' && row.effectiveCost!=='0')) return null;
    billedBySku.delete(row.id);
    rows.push({id:row.id,unit:row.unit,quantity:row.quantity,effectiveCost:row.effectiveCost});
  }
  if (encoder.encode(JSON.stringify(rows)).length>vercelBreakdownMaxBytes) return null;
  return rows.sort((a,b)=>a.id<b.id ? -1 : a.id>b.id ? 1 : 0);
}

const authoritativeRecord = `m.mapping_version='vercel/2' AND m.source_revision IS NULL AND m.source_type='native_focus'
  AND m.source_ref='${vercelChargeDocs}' AND m.focus_input_version='1.3' AND m.metric_id='${vercelBilledMetric}'
  AND m.scope='account' AND m.grain='daily' AND m.completeness='complete' AND m.resource_id IS NULL
  AND m.billing_currency='USD' AND m.billed_cost IS NOT NULL AND m.billing_account_key IS NOT NULL
  AND m.reported_cost IS NULL AND m.manual_cost IS NULL AND m.estimated_cost IS NULL`;

export function vercelDailyCostRecordWrites(db:D1Database, job:CollectionJob, page:CollectionPage, records:readonly CostRecord[]) {
  const writes=costRecordWrites(db,job,records);
  const [record]=records;
  if (records.length!==1 || writes.length!==1 || !record || record.connectionId!==job.connectionId ||
      record.mappingVersion!=='vercel/2' || record.metricId!==vercelBilledMetric || !record.billingAccountKey ||
      !validAmount(record.billedCost) || record.reportedDate!==(job.historyDate ?? previousPacificDay(job.observedAt).date)) return writes;
  const billed=page.observations.filter(p=>p.metricId===vercelBilledMetric);
  const point=billed[0];
  const resource=point?.resourceId ?? '';
  const evidence=point?.costEvidence;
  const breakdown=billed.length===1 && !page.error && !page.nextCursor && !page.teamBillingScopeChange && !page.vercelEmptyBillingDay &&
    point?.observedAt===record.observedAt && point.value===record.billedCost && evidence?.billedCost===record.billedCost &&
    point.periodStart===record.chargePeriodStart && point.periodEnd===record.chargePeriodEnd &&
    point.periodStart && point.periodEnd && record.sourceRecordKey===sourceKey(resource,point.periodStart,point.periodEnd)
    ? evidence.vercelBreakdown : undefined;
  const products=groups('products',breakdown?.products,'0',record.billedCost,resource);
  const teams=groups('teams',breakdown?.teams,breakdown?.teamUnallocated,record.billedCost,resource);
  const usage=productUsageRows(breakdown?.productUsage,products);
  const historyGuard=job.historyDate ? "AND EXISTS (SELECT 1 FROM connection_backfills h WHERE h.connection_id=c.id AND h.status='pending' AND h.next_date=?14)" : '';
  // changes() is the preceding single ledger upsert in this batch. A tied replay with no
  // matching sidecar has already seen a receipt without detail and cannot introduce it.
  const matching = 'm.billed_cost=?1 AND m.billing_account_key=?2';
  const equalRevision = (field:string) => `prior.observed_at<excluded.observed_at OR prior.${field}=excluded.${field}`;
  const equalTeams = `(${equalRevision('teams')}) AND (${equalRevision('team_unallocated')})`;
  writes.push(db.prepare(`INSERT INTO vercel_daily_cost_breakdowns AS prior
      (connection_id,source_record_key,observed_at,billing_account_key,billed_cost,products,teams,team_unallocated,product_usage)
    SELECT c.id,m.source_record_key,m.observed_at,m.billing_account_key,m.billed_cost,
      CASE WHEN ${matching} THEN ?3 END,CASE WHEN ${matching} THEN ?4 END,CASE WHEN ${matching} THEN ?5 END,CASE WHEN ${matching} THEN ?13 END
    FROM connections c JOIN cost_records m ON m.connection_id=c.id
    WHERE c.id=?6 AND c.provider_id='vercel' AND c.generation=?7 AND c.lease_token=?8 AND c.status<>'paused'
      AND m.source_record_key=?9 AND m.observed_at=?10 AND m.charge_period_start=?11 AND m.charge_period_end=?12
      AND m.reported_date=substr(?11,1,10) AND ${authoritativeRecord} ${historyGuard}
      AND ((changes()=1 AND (?3 IS NOT NULL OR ?4 IS NOT NULL)) OR EXISTS (
        SELECT 1 FROM vercel_daily_cost_breakdowns p WHERE p.connection_id=c.id AND p.source_record_key=m.source_record_key
          AND p.observed_at=m.observed_at))
    ON CONFLICT(connection_id,source_record_key) DO UPDATE SET
      observed_at=excluded.observed_at,billing_account_key=excluded.billing_account_key,billed_cost=excluded.billed_cost,
      products=CASE WHEN ${equalRevision('products')} THEN excluded.products END,
      product_usage=CASE WHEN (${equalRevision('products')}) AND (${equalRevision('product_usage')}) THEN excluded.product_usage END,
      teams=CASE WHEN ${equalTeams} THEN excluded.teams END,
      team_unallocated=CASE WHEN ${equalTeams} THEN excluded.team_unallocated END
    WHERE excluded.observed_at>=prior.observed_at`)
    .bind(record.billedCost,record.billingAccountKey,products && JSON.stringify(products),teams && JSON.stringify(teams),
      teams ? breakdown!.teamUnallocated : null,job.connectionId,job.generation,job.leaseToken,
      record.sourceRecordKey,record.observedAt,record.chargePeriodStart,record.chargePeriodEnd,usage && JSON.stringify(usage),...(job.historyDate ? [job.historyDate] : [])));
  return writes;
}

function validReading(row:DailyCostReading,resource:string) {
  if (row.currency!=='USD' || !validAmount(row.amount) || !Number.isFinite(Date.parse(row.observedAt)) ||
      new Date(row.observedAt).toISOString()!==row.observedAt || row.observedAt<row.chargeEnd) return false;
  const day=pacificDay(row.date);
  return row.chargeStart===day.periodStart && row.chargeEnd===day.periodEnd && row.sourceRecordKey===sourceKey(resource,row.chargeStart,row.chargeEnd);
}

interface StoredDay {
  position:number; products:string|null; teams:string|null; unallocated:string|null; productUsage:string|null;
  productsLimited:number; teamsLimited:number; productUsageLimited:number;
}

export async function loadVercelCostBreakdown(db:D1Database,connectionId:string,billingAccountKey:string|undefined,
  rows:readonly DailyCostReading[],observedThrough:string,includeProductUsage=true):Promise<Breakdown> {
  const unavailable:Breakdown={products:null,teams:null};
  if (!Number.isFinite(Date.parse(observedThrough)) || new Date(observedThrough).toISOString()!==observedThrough ||
      !rows.length || rows.length>comparisonDays || !billingAccountKey || !/^[a-f0-9]{64}$/.test(billingAccountKey) ||
      new Set(rows.map(r=>r.date)).size!==rows.length || rows[0]!.sourceRecordKey.length>384) return unavailable;
  let resource:string;
  try {
    resource=JSON.parse(rows[0]!.sourceRecordKey)[1];
    if (typeof resource!=='string') return unavailable;
    const team=resource.startsWith('team/');
    const payer=team ? resource : resource.slice('organization/'.length);
    if (team ? !vercelTeamIdPattern.test(resource.slice(5)) : resource!=='organization/'+payer || !isVercelOrganizationScope(payer)) return unavailable;
    if (!rows.every(row=>row.observedAt<=observedThrough && validReading(row,resource)) || billingAccountKey!==await accountKey('vercel',payer)) return unavailable;
  } catch { return unavailable; }
  const readState=(field:Dimension|'product_usage') => `CASE WHEN count(${field})<>?4 OR min(json_valid(${field}))<>1 THEN 'missing'
    WHEN sum(length(CAST(${field} AS BLOB)))>${readBytes} OR sum(CASE WHEN json_valid(${field}) THEN json_array_length(${field}) END)>${readGroups}
      THEN 'limited' ELSE 'ready' END`;
  const usageColumn=(projection:string)=>includeProductUsage ? ', '+projection : '';
  // Labels may differ between credentials. Compare the financial groups using complete stable IDs and exact amounts.
  const peerAgrees=(field:Dimension) => `CASE WHEN peer.billed_cost<>q.amount OR other.${field} IS NULL OR local.${field} IS NULL
      ${field==='teams' ? 'OR other.team_unallocated IS NOT local.unallocated' : ''} THEN 0
    WHEN other.${field}=local.${field} THEN 1
    WHEN json_valid(other.${field}) AND json_valid(local.${field}) THEN
      json_array_length(other.${field})=json_array_length(local.${field}) AND NOT EXISTS (
        SELECT value->>'id',value->>'amount' FROM json_each(local.${field})
        EXCEPT SELECT value->>'id',value->>'amount' FROM json_each(other.${field}))
    ELSE 0 END`;
  const {results}=await db.prepare(`WITH requested AS (
      SELECT CAST(key AS INTEGER) AS position,value->>0 AS source_key,value->>1 AS observed_at,value->>2 AS start,
        value->>3 AS end,value->>4 AS amount FROM json_each(?1)
    ), local AS MATERIALIZED (
      SELECT q.position,p.products,p.teams,p.team_unallocated AS unallocated${usageColumn('p.product_usage')} FROM requested q
      CROSS JOIN connections c ON c.id=?2 AND c.provider_id='vercel'
      CROSS JOIN cost_records m ON m.connection_id=c.id AND m.source_record_key=q.source_key AND m.observed_at=q.observed_at
        AND m.billing_account_key=?3 AND m.charge_period_start=q.start AND m.charge_period_end=q.end AND m.reported_date=substr(q.start,1,10)
        AND m.billed_cost=q.amount AND ${authoritativeRecord} AND ${activeVercelTeamLedgerDay('?5')}
      JOIN vercel_daily_cost_breakdowns p ON p.connection_id=m.connection_id AND p.source_record_key=m.source_record_key
        AND p.observed_at=m.observed_at AND p.billing_account_key=m.billing_account_key AND p.billed_cost=m.billed_cost
    ), peers AS MATERIALIZED (
      SELECT q.position,peer.rowid AS receipt,peer.observed_at FROM requested q
      CROSS JOIN cost_records peer INDEXED BY vercel_comparison_payer_day
      JOIN connections owner ON owner.id=peer.connection_id AND owner.provider_id='vercel'
      WHERE peer.connection_id<>?2 AND peer.billing_account_key=?3 AND peer.charge_period_start=q.start
        AND peer.charge_period_end=q.end AND peer.source_record_key=q.source_key AND peer.reported_date=substr(q.start,1,10)
        AND peer.observed_at BETWEEN q.observed_at AND ?5 AND peer.observed_at=strftime('%Y-%m-%dT%H:%M:%fZ',peer.observed_at,'+0 days')
        AND ${authoritativeRecord.replaceAll('m.','peer.')} LIMIT ${peerLimit+1}
    ), newest AS (SELECT position,max(observed_at) AS observed_at FROM peers GROUP BY position),
    peer_checks AS MATERIALIZED (
      SELECT q.position,min(${peerAgrees('products')}) AS product_ok,min(${peerAgrees('teams')}) AS team_ok
        ${usageColumn('min(CASE WHEN other.product_usage=local.product_usage THEN 1 ELSE 0 END) AS usage_ok')}
      FROM peers i JOIN newest USING(position,observed_at) JOIN requested q USING(position) JOIN local USING(position)
      JOIN cost_records peer ON peer.rowid=i.receipt
      LEFT JOIN vercel_daily_cost_breakdowns other ON other.connection_id=peer.connection_id AND other.source_record_key=peer.source_record_key
        AND other.observed_at=peer.observed_at AND other.billed_cost=peer.billed_cost AND other.billing_account_key=peer.billing_account_key
      WHERE (SELECT count(*) FROM peers)<=${peerLimit} GROUP BY q.position
    ), matched AS MATERIALIZED (
      SELECT position,CASE WHEN coalesce(product_ok,1) THEN products END AS products,
        CASE WHEN coalesce(team_ok,1) THEN teams END AS teams,unallocated
        ${usageColumn('product_usage IS NOT NULL AS usage_assessed, CASE WHEN coalesce(product_ok,1) AND coalesce(usage_ok,1) THEN product_usage END AS product_usage')}
      FROM local LEFT JOIN peer_checks USING(position)
    ), size AS (
      SELECT ${readState('products')} AS product_state,${readState('teams')} AS team_state,
        (SELECT count(*) FROM peers)>${peerLimit} AS peer_overflow
        ${usageColumn(`${readState('product_usage')} AS usage_state,max(usage_assessed) AS assessed`)}
      FROM matched
    )
    SELECT coalesce(position,-1) AS position,CASE WHEN product_state='ready' THEN products END AS products,
      CASE WHEN team_state='ready' THEN teams END AS teams,CASE WHEN team_state='ready' THEN unallocated END AS unallocated,
      product_state='limited' OR peer_overflow AS productsLimited,team_state='limited' OR peer_overflow AS teamsLimited
      ${usageColumn(`CASE WHEN product_state='ready' AND usage_state='ready' THEN product_usage END AS productUsage,
        usage_state='limited' OR ((peer_overflow OR product_state='limited') AND assessed) AS productUsageLimited`)}
    FROM size LEFT JOIN matched ON NOT peer_overflow
    WHERE position IS NOT NULL OR peer_overflow
    ORDER BY position`)
    .bind(JSON.stringify(rows.map(r=>[r.sourceRecordKey,r.observedAt,r.chargeStart,r.chargeEnd,r.amount])),connectionId,billingAccountKey,rows.length,observedThrough)
    .all<StoredDay>();
  if (results.length===1 && results[0]?.position===-1) return {...unavailable,productsLimited:true,teamsLimited:true,
    ...(results[0].productUsageLimited && {productUsageLimited:true})};
  if (results.length!==rows.length || results.some((r,i)=>r.position!==i)) return unavailable;
  function readDimension(dimension:Dimension) {
    const days:Group[][]=[];
    for (const [i,day] of results.entries()) {
      const json=day[dimension];
      if (json===null) return null;
      let input:unknown;
      try { input=JSON.parse(json); } catch { return null; }
      const parsed=groups(dimension,input,dimension==='teams' ? day.unallocated : '0',rows[i]!.amount,resource);
      if (!parsed) return null;
      days.push(parsed);
    }
    return days;
  }
  const products=readDimension('products');
  let productUsage:VercelProductUsageItem[][]|undefined;
  if (includeProductUsage && products && results.every(day=>day.productUsage!==null)) {
    const days:VercelProductUsageItem[][]=[];
    for (const [i,day] of results.entries()) {
      let input:unknown;
      try { input=JSON.parse(day.productUsage!); } catch { break; }
      const parsed=productUsageRows(input,products[i]!);
      if (!parsed) break;
      days.push(parsed);
    }
    if (days.length===results.length) productUsage=days;
  }
  return {products,teams:readDimension('teams'),...(productUsage && {productUsage}),
    ...(results[0]!.productUsageLimited && {productUsageLimited:true}),
    ...(results[0]!.productsLimited && {productsLimited:true}),...(results[0]!.teamsLimited && {teamsLimited:true})};
}
