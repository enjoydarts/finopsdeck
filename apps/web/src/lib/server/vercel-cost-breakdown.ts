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
export const vercelBreakdownPeerLimit = 256;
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

const authoritativeRecord = `(m.mapping_version,m.source_type,m.source_ref,m.focus_input_version,m.metric_id,
    m.scope,m.grain,m.completeness,m.billing_currency)=
    ('vercel/2','native_focus','${vercelChargeDocs}','1.3','${vercelBilledMetric}','account','daily','complete','USD')
  AND coalesce(m.source_revision,m.resource_id,m.reported_cost,m.manual_cost,m.estimated_cost) IS NULL
  AND m.billed_cost IS NOT NULL AND m.billing_account_key IS NOT NULL`;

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

type ReadMode = 'product_days'|'breakdown'|'breakdown_with_usage';

function storedDaysMatchCtes(mode:ReadMode,input:string,connection:string,payer:string,through:string) {
  const productDays=mode==='product_days';
  const teamColumn=(projection:string)=>productDays ? '' : ', '+projection;
  const usageColumn=(projection:string)=>mode==='breakdown_with_usage' ? ', '+projection : '';
  const usageProvenance=(record:'m'|'peer')=>`EXISTS (SELECT 1 FROM vercel_daily_charge_provenance v
    WHERE (v.connection_id,v.source_record_key,v.observed_at,v.billing_account_key,v.billed_cost,v.charge_kind)=
      (${record}.connection_id,${record}.source_record_key,${record}.observed_at,${record}.billing_account_key,${record}.billed_cost,'usage'))`;
  const peerRecord=authoritativeRecord.replaceAll('m.','peer.');
  const peerGuard=productDays ? `(peer.mapping_version,peer.metric_id,peer.scope,peer.grain,peer.source_type,peer.source_ref,peer.billing_currency)=
    ('vercel/2','${vercelBilledMetric}','account','daily','native_focus','${vercelChargeDocs}','USD')` : `peer.reported_date=substr(q.start,1,10) AND ${peerRecord}`;
  // Labels may differ between credentials. Compare the financial groups using complete stable IDs and exact amounts.
  const peerAgrees=(field:Dimension) => `CASE WHEN peer.billed_cost<>q.amount OR other.${field} IS NULL OR local.${field} IS NULL
      ${field==='teams' ? 'OR other.team_unallocated IS NOT local.unallocated' : ''} THEN 0
    WHEN other.${field}=local.${field} THEN 1
    WHEN json_valid(other.${field}) AND json_valid(local.${field}) THEN
      json_array_length(other.${field})=json_array_length(local.${field}) AND NOT EXISTS (
        SELECT value->>'id',value->>'amount' FROM json_each(local.${field}) WHERE type='object'
        EXCEPT SELECT value->>'id',value->>'amount' FROM json_each(other.${field}) WHERE type='object')
    ELSE 0 END`;
  // Every tied or newer verified payer receipt can contradict charge kind. Only the
  // newest set determines financial agreement; a malformed tied receipt must veto it too.
  const productAgreement=productDays ? `(${peerAgrees('products')} AND newest.all_usage
    AND peer.reported_date=substr(q.start,1,10) AND ${peerRecord}) IS TRUE` : peerAgrees('products');
  return `requested AS (
      SELECT CAST(key AS INTEGER) AS position,value->>0 AS source_key,value->>1 AS observed_at,value->>2 AS start,
        value->>3 AS end,value->>4 AS amount FROM json_each(${input})
    ), local AS MATERIALIZED (
      SELECT q.position,p.products${teamColumn('p.teams,p.team_unallocated AS unallocated')}${usageColumn('p.product_usage')} FROM requested q
      CROSS JOIN connections c ON c.id=${connection} AND c.provider_id='vercel'
      CROSS JOIN cost_records m ON (m.connection_id,m.source_record_key,m.observed_at,m.billing_account_key,m.charge_period_start,
        m.charge_period_end,m.reported_date,m.billed_cost)=(c.id,q.source_key,q.observed_at,${payer},q.start,q.end,substr(q.start,1,10),q.amount) AND ${authoritativeRecord} AND ${activeVercelTeamLedgerDay(through)}
      JOIN vercel_daily_cost_breakdowns p ON p.connection_id=m.connection_id AND p.source_record_key=m.source_record_key
        AND p.observed_at=m.observed_at AND p.billing_account_key=m.billing_account_key AND p.billed_cost=m.billed_cost
      ${productDays ? `WHERE ${usageProvenance('m')}` : ''}
    ), peers AS MATERIALIZED (
      SELECT q.position,peer.rowid AS receipt,peer.observed_at
        ${productDays ? `, peer.source_revision IS NULL AND ${usageProvenance('peer')} AS classified_usage` : ''}
      FROM requested q
      CROSS JOIN cost_records peer INDEXED BY vercel_comparison_payer_day
      JOIN connections owner ON owner.id=peer.connection_id AND owner.provider_id='vercel'
      WHERE peer.connection_id<>${connection} AND peer.billing_account_key=${payer} AND peer.charge_period_start=q.start
        AND peer.charge_period_end=q.end AND peer.source_record_key=q.source_key
        AND peer.observed_at BETWEEN q.observed_at AND ${through} AND peer.observed_at=strftime('%Y-%m-%dT%H:%M:%fZ',peer.observed_at,'+0 days')
        AND ${peerGuard} LIMIT ${vercelBreakdownPeerLimit+1}
    ), newest AS (SELECT position,max(observed_at) AS observed_at${productDays ? ',min(classified_usage) AS all_usage' : ''} FROM peers GROUP BY position),
    peer_checks AS MATERIALIZED (
      SELECT q.position,min(${productAgreement}) AS product_ok${teamColumn(`min(${peerAgrees('teams')}) AS team_ok`)}
        ${usageColumn('min(CASE WHEN other.product_usage=local.product_usage THEN 1 ELSE 0 END) AS usage_ok')}
      FROM peers i JOIN newest USING(position,observed_at) JOIN requested q USING(position) JOIN local USING(position)
      JOIN cost_records peer ON peer.rowid=i.receipt
      LEFT JOIN vercel_daily_cost_breakdowns other ON other.connection_id=peer.connection_id AND other.source_record_key=peer.source_record_key
        AND other.observed_at=peer.observed_at AND other.billed_cost=peer.billed_cost AND other.billing_account_key=peer.billing_account_key
      WHERE (SELECT count(*) FROM peers)<=${vercelBreakdownPeerLimit} GROUP BY q.position
    ), matched AS MATERIALIZED (
      SELECT position,CASE WHEN coalesce(product_ok,1) THEN products END AS products
        ${teamColumn('CASE WHEN coalesce(team_ok,1) THEN teams END AS teams,unallocated')}
        ${usageColumn('product_usage IS NOT NULL AS usage_assessed, CASE WHEN coalesce(product_ok,1) AND coalesce(usage_ok,1) THEN product_usage END AS product_usage')}
      FROM local LEFT JOIN peer_checks USING(position)
    )`;
}

// Both reads rely on the same exact local receipt, classification and corroborating peers.
export function vercelProductBreakdownMatchCtes(input:string,connection:string,payer:string,through:string) {
  return storedDaysMatchCtes('product_days',input,connection,payer,through);
}

function storedDaysQuery(mode:ReadMode) {
  const productDays=mode==='product_days';
  const includeProductUsage=mode==='breakdown_with_usage';
  const readState=(field:Dimension|'product_usage') => `CASE
    ${productDays ? '' : `WHEN count(${field})<>?4 OR min(json_valid(${field}))<>1 THEN 'missing'`}
    WHEN sum(length(CAST(${field} AS BLOB)))>${readBytes} OR sum(CASE WHEN json_valid(${field}) THEN json_array_length(${field}) END)>${readGroups}
      THEN 'limited' ELSE 'ready' END`;
  const teamColumn=(projection:string)=>productDays ? '' : ', '+projection;
  const usageColumn=(projection:string)=>includeProductUsage ? ', '+projection : '';
  return `WITH ${storedDaysMatchCtes(mode,'?1','?2','?3','?5')}, size AS (
      SELECT ${readState('products')} AS product_state${teamColumn(`${readState('teams')} AS team_state`)},
        (SELECT count(*) FROM peers)>${vercelBreakdownPeerLimit} AS peer_overflow
        ${usageColumn(`${readState('product_usage')} AS usage_state,max(usage_assessed) AS assessed`)}
      FROM matched
    )
    SELECT coalesce(position,-1) AS position,CASE WHEN product_state='ready' THEN products END AS products,
      product_state='limited' OR peer_overflow AS productsLimited
      ${teamColumn(`CASE WHEN team_state='ready' THEN teams END AS teams,CASE WHEN team_state='ready' THEN unallocated END AS unallocated,
        team_state='limited' OR peer_overflow AS teamsLimited`)}
      ${usageColumn(`CASE WHEN product_state='ready' AND usage_state='ready' THEN product_usage END AS productUsage,
        usage_state='limited' OR ((peer_overflow OR product_state='limited') AND assessed) AS productUsageLimited`)}
    FROM size LEFT JOIN matched ON NOT peer_overflow
    WHERE position IS NOT NULL OR peer_overflow
    ORDER BY position`
}

async function readStoredDays(db:D1Database,connectionId:string,billingAccountKey:string|undefined,
  requested:readonly DailyCostReading[],observedThrough:string,mode:ReadMode) {
  if (!Number.isFinite(Date.parse(observedThrough)) || new Date(observedThrough).toISOString()!==observedThrough ||
      !requested.length || requested.length>comparisonDays || !billingAccountKey || !/^[a-f0-9]{64}$/.test(billingAccountKey)) return null;
  const productDays=mode==='product_days';
  const dates=new Set<string>();
  const duplicates=new Set<string>();
  for (const {date} of requested) {
    if (dates.has(date)) duplicates.add(date);
    dates.add(date);
  }
  const rows:DailyCostReading[]=[];
  let resource='';
  for (const row of requested) {
    if (duplicates.has(row.date) || row.observedAt>observedThrough || row.sourceRecordKey.length>384) continue;
    try {
      if (!resource) {
        const candidate=JSON.parse(row.sourceRecordKey)[1];
        if (typeof candidate!=='string') continue;
        const team=candidate.startsWith('team/');
        const payer=team ? candidate : candidate.slice('organization/'.length);
        if (team ? !vercelTeamIdPattern.test(candidate.slice(5)) : candidate!=='organization/'+payer || !isVercelOrganizationScope(payer)) continue;
        if (billingAccountKey!==await accountKey('vercel',payer)) continue;
        resource=candidate;
      }
      if (validReading(row,resource)) rows.push(row);
    } catch { /* A malformed key or Pacific date cannot establish a partition. */ }
  }
  if (!rows.length || (!productDays && rows.length!==requested.length)) return null;
  const query=storedDaysQuery(mode);
  const {results}=await db.prepare(query)
    .bind(JSON.stringify(rows.map(r=>[r.sourceRecordKey,r.observedAt,r.chargeStart,r.chargeEnd,r.amount])),connectionId,billingAccountKey,rows.length,observedThrough)
    .all<StoredDay>();
  return {results,rows,resource};
}

function readStoredGroups(dimension:Dimension,raw:string|null,unallocated:string|null,amount:string,resource:string) {
  if (raw===null) return null;
  let value:unknown;
  try { value=JSON.parse(raw); } catch { return null; }
  return groups(dimension,value,dimension==='teams' ? unallocated : '0',amount,resource);
}

export function readVercelUsageProductPartition(raw:string|null,amount:string):Group[]|null {
  const products=readStoredGroups('products',raw,null,amount,'');
  return products?.every(product=>!product.amount.startsWith('-')) ? products : null;
}

export async function loadVercelProductBreakdownDays(db:D1Database,connectionId:string,billingAccountKey:string|undefined,
  rows:readonly DailyCostReading[],observedThrough:string):Promise<
    {state:'ready';days:{date:string;products:VercelCostBreakdownItem[]}[]}|{state:'unavailable'|'too_many'}> {
  if (rows.length>comparisonDays) return {state:'too_many'};
  const stored=await readStoredDays(db,connectionId,billingAccountKey,rows,observedThrough,'product_days');
  if (!stored) return {state:'unavailable'};
  if (stored.results[0]?.productsLimited) return {state:'too_many'};
  const days=[];
  for (const day of stored.results) {
    const row=stored.rows[day.position]!;
    const products=readVercelUsageProductPartition(day.products,row.amount);
    if (products) days.push({date:row.date,products});
  }
  return days.length ? {state:'ready',days} : {state:'unavailable'};
}

export async function loadVercelCostBreakdown(db:D1Database,connectionId:string,billingAccountKey:string|undefined,
  rows:readonly DailyCostReading[],observedThrough:string,includeProductUsage=true):Promise<Breakdown> {
  const unavailable:Breakdown={products:null,teams:null};
  const stored=await readStoredDays(db,connectionId,billingAccountKey,rows,observedThrough,includeProductUsage ? 'breakdown_with_usage' : 'breakdown');
  if (!stored) return unavailable;
  const {results,resource}=stored;
  if (results.length===1 && results[0]?.position===-1) return {...unavailable,productsLimited:true,teamsLimited:true,
    ...(results[0].productUsageLimited && {productUsageLimited:true})};
  if (results.length!==rows.length || results.some((r,i)=>r.position!==i)) return unavailable;
  function readDimension(dimension:Dimension) {
    const days:Group[][]=[];
    for (const [i,day] of results.entries()) {
      const parsed=readStoredGroups(dimension,day[dimension],day.unallocated,rows[i]!.amount,resource);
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
