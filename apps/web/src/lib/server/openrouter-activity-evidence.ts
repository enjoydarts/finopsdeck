import type { CollectionPage, CostRecord } from '../../../../../packages/plugin-sdk/src/index.ts';
import { addDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { DailyCostReading } from './daily-cost-evidence.ts';
import { historyDate } from './history.ts';

export const openRouterActivityMetric = 'openrouter.daily_inference_cost';
export const openRouterActivitySourceRef = 'https://openrouter.ai/docs/api/api-reference/analytics/get-user-activity-grouped-by-endpoint';
export const openRouterWithdrawal = 'openrouter/activity_absence';
const maximumGroups = 128;
const maximumDayBytes = 16_384;
const maximumComparisonBytes = 512 * 1024;
const maximumScheduledSplitRows = 1024;
const labelPattern = /^[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]{1,256}$/u;
const canonicalAmount = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const validAmount = (value:unknown): value is string => typeof value === 'string' && value.length <= 228 && canonicalAmount.test(value);
const validTime = (value:string) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
export const isOpenRouterLedgerAmount = (value:unknown,observedAt:string|null) => validAmount(value) && observedAt !== null && validTime(observedAt);
type RawSplit = readonly [label:string,amount:string];
type Dimension = 'providers'|'models';
type Detail = {id:string;label:string;amount:string};

const utcStart = (date:string) => `(${date} || 'T00:00:00.000Z')`;
const utcEnd = (date:string) => utcStart(`date(${date},'+1 day')`);
export const openRouterLedgerKeySql = (date:string) => `json_array('${openRouterActivityMetric}','account','USD',${utcStart(date)},${utcEnd(date)})`;

// All three joins use the receipt or ledger primary key. The same evidence defines a review and an incident.
export function openRouterDayJoins(connection:string,date:string,withdrawalCutoff?:string) {
  return `LEFT JOIN openrouter_activity_receipts r ON r.connection_id=${connection} AND r.charge_date=${date}
    LEFT JOIN cost_records m ON m.connection_id=${connection} AND m.source_record_key=${openRouterLedgerKeySql(date)}
    LEFT JOIN cost_records w ON w.connection_id=${connection} AND w.source_record_key=json_array('${openRouterWithdrawal}',${date})
      AND w.mapping_version='${openRouterWithdrawal}' ${withdrawalCutoff ? `AND w.observed_at<=${withdrawalCutoff}` : ''}`;
}

export function openRouterMatchedAmount(date:string) {
  return `CASE WHEN m.mapping_version='openrouter/2' AND m.source_type='provider_api' AND m.source_ref='${openRouterActivitySourceRef}'
    AND m.metric_id='${openRouterActivityMetric}' AND m.billing_currency='USD' AND m.billing_account_key IS NULL
    AND m.resource_id IS NULL AND m.scope='account' AND m.grain='daily' AND m.completeness='complete'
    AND m.billed_cost IS NULL AND m.reported_date IS NULL
    AND m.charge_period_start=${utcStart(date)} AND m.charge_period_end=${utcEnd(date)}
    AND m.observed_at=r.observed_at AND m.reported_cost=r.credit_amount
    AND (w.observed_at IS NULL OR w.observed_at<m.observed_at) THEN m.reported_cost END`;
}

// Payer identity is unavailable. A successful absence can only supersede the same connection and UTC date.
function activeDay(periodStart:string, asOf?:string) {
  return `NOT EXISTS (SELECT 1 FROM cost_records retired WHERE retired.connection_id=m.connection_id
    AND retired.source_record_key=json_array('${openRouterWithdrawal}',substr(${periodStart},1,10))
    AND retired.mapping_version='${openRouterWithdrawal}' AND retired.observed_at>=m.observed_at
    ${asOf ? `AND retired.observed_at<=${asOf}` : ''})`;
}

export function activeOpenRouterLedgerDay(asOf?:string) {
  return `(m.metric_id<>'${openRouterActivityMetric}' OR (m.mapping_version<>'${openRouterWithdrawal}'
    AND ${activeDay('m.charge_period_start',asOf)}))`;
}

export const activeOpenRouterObservation = `(m.metric_id NOT GLOB 'openrouter.daily_*' OR (${activeDay('m.period_start')}
  AND NOT EXISTS (SELECT 1 FROM openrouter_activity_receipts revision WHERE revision.connection_id=m.connection_id
    AND revision.charge_date=substr(m.period_start,1,10) AND revision.credit_amount IS NOT NULL AND revision.observed_at>m.observed_at)))`;

function normalizedSplit(rows:unknown, expected:string): RawSplit[] | null {
  if (!Array.isArray(rows) || !rows.length || rows.length > maximumGroups) return null;
  const labels = new Map<string,string>();
  let sum = '0';
  for (const item of rows) {
    if (!Array.isArray(item) || item.length !== 2) return null;
    const [label,amount] = item;
    if (typeof label !== 'string' || label.length > 256 || !labelPattern.test(label) || label !== label.trim() ||
      labels.has(label) || !validAmount(amount)) return null;
    const canonical = addDecimal(amount,'0');
    labels.set(label,canonical);
    sum = addDecimal(sum,canonical);
  }
  if (subtractDecimal(sum,expected) !== '0') return null;
  return [...labels.keys()].sort().map(label=>[label,labels.get(label)!]);
}

function unchangedSplit(index:0|1) {
  const old = `json_extract(openrouter_activity_receipts.breakdowns,'$[${index}]')`;
  const incoming = `json_extract(excluded.breakdowns,'$[${index}]')`;
  return `CASE WHEN ${old} IS ${incoming} THEN json(${old}) END`;
}

export function openRouterActivityWrites(db:D1Database,job:{connectionId:string;generation:number;leaseToken:string;
  observedAt:string;historyDate?:string},page:CollectionPage,records:readonly CostRecord[]) {
  const date = page.openRouterActivityDate;
  if (!date || !historyDate(date) || job.historyDate && date !== job.historyDate || !validTime(job.observedAt)) return [];
  const start = `${date}T00:00:00.000Z`;
  const end = new Date(Date.parse(start)+86_400_000).toISOString();
  if (end > job.observedAt || !page.sources?.some(source=>source.id==='credits' && source.status==='available' && !source.error)) return [];
  const activity = page.sources.find(source=>source.id === 'activity');
  if (!activity || activity.error || activity.status === 'unavailable') return [];

  const points = page.observations.filter(point=>point.metricId === openRouterActivityMetric);
  const matching = records.filter(record=>record.metricId === openRouterActivityMetric);
  let amount:string|null = null;
  let breakdowns:string|null = null;
  if (activity.status === 'available') {
    const [point] = points;
    const [record] = matching;
    if (points.length !== 1 || matching.length !== 1 || !point || !record || record.connectionId !== job.connectionId ||
      record.sourceRecordKey !== JSON.stringify([openRouterActivityMetric,'account','USD',start,end]) ||
      record.mappingVersion !== 'openrouter/2' || record.sourceRef !== openRouterActivitySourceRef || record.sourceType !== 'provider_api' ||
      record.resourceId !== null || record.billingAccountKey !== null || record.billingCurrency !== 'USD' || record.scope !== 'account' ||
      record.grain !== 'daily' || record.completeness !== 'complete' || record.billedCost !== null || record.chargePeriodStart !== start ||
      record.chargePeriodEnd !== end || record.observedAt !== job.observedAt || point.observedAt !== job.observedAt ||
      point.periodStart !== start || point.periodEnd !== end || !validAmount(record.reportedCost) || !validAmount(point.value) ||
      subtractDecimal(record.reportedCost,point.value) !== '0') return [];
    amount = addDecimal(record.reportedCost,'0');
    const details = point.costEvidence?.openRouterActivityBreakdown;
    if (details) {
      const lists = ([details.providers,details.models] as const)
        .map(rows=>Array.isArray(rows) ? normalizedSplit(rows.map(row=>row && [row.label,row.amount]),amount!) : null);
      const encoded = JSON.stringify(lists);
      if (lists.some(list=>list !== null) && new TextEncoder().encode(encoded).byteLength <= maximumDayBytes) breakdowns = encoded;
    }
  } else if (points.length || matching.length) return [];

  const historyGuard = job.historyDate ? `AND EXISTS (SELECT 1 FROM connection_backfills h
    WHERE h.connection_id=c.id AND h.status='pending' AND h.next_date=?)` : '';
  const sourceKey = JSON.stringify([openRouterActivityMetric,'account','USD',start,end]);
  const statements = [db.prepare(`WITH input(date,receipt,amount,details,source_key) AS (VALUES (?,?,?,?,?))
    INSERT INTO openrouter_activity_receipts(connection_id,charge_date,observed_at,credit_amount,breakdowns)
    SELECT c.id,i.date,i.receipt,CASE WHEN saved.reported_cost = i.amount THEN i.amount END,
      CASE WHEN saved.reported_cost = i.amount THEN i.details END
    FROM connections c CROSS JOIN input i LEFT JOIN cost_records saved ON saved.connection_id=c.id
      AND saved.source_record_key=i.source_key AND saved.observed_at=i.receipt AND saved.mapping_version='openrouter/2'
    WHERE c.id=? AND c.provider_id='openrouter'
      AND c.generation=? AND c.lease_token=? AND c.status<>'paused' ${historyGuard}
    ON CONFLICT(connection_id,charge_date) DO UPDATE SET observed_at=excluded.observed_at,
      credit_amount=CASE WHEN excluded.observed_at>openrouter_activity_receipts.observed_at OR
        excluded.credit_amount IS openrouter_activity_receipts.credit_amount THEN excluded.credit_amount END,
      breakdowns=CASE WHEN excluded.observed_at>openrouter_activity_receipts.observed_at THEN excluded.breakdowns
        WHEN excluded.credit_amount IS openrouter_activity_receipts.credit_amount AND excluded.credit_amount IS NOT NULL
          THEN json_array(${unchangedSplit(0)},${unchangedSplit(1)}) END
    WHERE excluded.observed_at>openrouter_activity_receipts.observed_at
      OR (excluded.observed_at=openrouter_activity_receipts.observed_at AND
        (excluded.credit_amount IS NOT openrouter_activity_receipts.credit_amount OR
          excluded.breakdowns IS NOT openrouter_activity_receipts.breakdowns))`)
    .bind(date,job.observedAt,amount,breakdowns,sourceKey,job.connectionId,job.generation,job.leaseToken,...(job.historyDate ? [job.historyDate] : [])),
  db.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,
    charge_period_start,charge_period_end,metric_id,grain,scope,completeness,observed_at)
    SELECT c.id,?,?, 'provider_api',?,'USD',?,?,'${openRouterActivityMetric}','daily','account','unknown',r.observed_at
    FROM connections c JOIN openrouter_activity_receipts r ON r.connection_id=c.id AND r.charge_date=?
    WHERE c.id=? AND c.provider_id='openrouter' AND c.generation=? AND c.lease_token=? AND c.status<>'paused'
      AND r.observed_at=? AND r.credit_amount IS NULL ${historyGuard}
    ON CONFLICT(connection_id,source_record_key) DO UPDATE SET observed_at=excluded.observed_at
    WHERE excluded.observed_at>cost_records.observed_at`)
    .bind(JSON.stringify([openRouterWithdrawal,date]),openRouterWithdrawal,openRouterActivitySourceRef,start,end,date,job.connectionId,
      job.generation,job.leaseToken,job.observedAt,...(job.historyDate ? [job.historyDate] : []))];
  if (job.historyDate && amount !== null) {
    // Backfill can revise the day already tracked by the current snapshot. Other dates remain historical.
    statements.push(db.prepare(`UPDATE metric_current AS m SET value=o.value,observed_at=o.observed_at
      FROM openrouter_activity_receipts r JOIN connections c ON c.id=r.connection_id
      JOIN observations o ON o.connection_id=c.id AND o.observed_at=r.observed_at AND o.period_start=? AND o.period_end=?
      WHERE r.connection_id=? AND r.charge_date=? AND r.observed_at=? AND r.credit_amount IS NOT NULL
        AND c.provider_id='openrouter' AND c.generation=? AND c.lease_token=? AND c.status<>'paused' ${historyGuard}
        AND m.connection_id=c.id AND m.metric_id GLOB 'openrouter.daily_*' AND m.period_start=o.period_start AND m.period_end=o.period_end
        AND m.metric_id=o.metric_id AND m.currency=o.currency AND m.unit=o.unit AND m.kind=o.kind AND m.resource_id=o.resource_id
        AND m.source=o.source AND m.coverage=o.coverage AND m.quality=o.quality AND m.completeness=o.completeness
        AND o.source='api' AND o.coverage='account' AND o.quality='actual' AND o.completeness='complete' AND o.observed_at>m.observed_at`)
      .bind(start,end,job.connectionId,date,job.observedAt,job.generation,job.leaseToken,job.historyDate));
  }
  return statements;
}

export async function loadOpenRouterActivityBreakdowns(db:D1Database,connectionId:string,
  receipts:readonly Pick<DailyCostReading,'currency'|'date'|'observedAt'|'amount'>[],maxBytes = maximumComparisonBytes,
  {includeReceiptProof=false}: {includeReceiptProof?:boolean} = {}):Promise<{providers:Detail[][]|null;models:Detail[][]|null;
    scheduled?:{providers:(Detail[]|null)[];models:(Detail[]|null)[];receiptProof:string}}> {
  const empty = {providers:null,models:null};
  if (!receipts.length || receipts.length > 62 || receipts.some(row=>row.currency !== 'USD' || !validAmount(row.amount))) return empty;
  // Scheduled account readings contain the exact ledger/receipt text. Review callers may provide normalized amounts.
  const requested = receipts.map(({date,observedAt,amount})=>[date,observedAt,includeReceiptProof ? amount : addDecimal(amount,'0')]);
  const countSplits = includeReceiptProof ? `,sum(coalesce(json_array_length(breakdowns,'$[0]'),0)
    + coalesce(json_array_length(breakdowns,'$[1]'),0)) AS splitRows` : '';
  const {results} = await db.prepare(`WITH requested AS (
      SELECT CAST(key AS INTEGER) AS position,value ->> 0 AS date,value ->> 1 AS receipt,value ->> 2 AS amount
      FROM json_each(?1)
    ), matched AS MATERIALIZED (
      SELECT q.position,r.breakdowns FROM requested q CROSS JOIN openrouter_activity_receipts r
        ON r.connection_id=?2 AND r.charge_date=q.date AND r.observed_at=q.receipt AND r.credit_amount=q.amount
    ), total AS (SELECT count(*) AS rows,sum(length(CAST(breakdowns AS BLOB))) AS bytes ${countSplits} FROM matched)
    SELECT position,breakdowns FROM matched CROSS JOIN total WHERE rows=?3 AND bytes<=?4
      ${includeReceiptProof ? `AND splitRows<=${maximumScheduledSplitRows}` : ''} ORDER BY position`)
    .bind(JSON.stringify(requested),connectionId,receipts.length,maxBytes).all<{position:number;breakdowns:string|null}>();
  if (results.length !== receipts.length || results.some((entry,i)=>entry.position !== i)) return empty;
  const parsed = results.map((entry):unknown=>entry.breakdowns===null ? null : JSON.parse(entry.breakdowns));
  const dimensions = (dimension:Dimension,index:0|1) => {
    const prefix = dimension === 'providers' ? 'provider/' : 'model/';
    return parsed.map((raw,position)=>{
      const split = Array.isArray(raw) && raw.length === 2 ? normalizedSplit(raw[index],receipts[position]!.amount) : null;
      return split?.map(([label,amount])=>({id:prefix+encodeURIComponent(label),label,amount})) ?? null;
    });
  };
  const providers = dimensions('providers',0), models = dimensions('models',1);
  const details = {providers:providers.every(day=>day!==null) ? providers : null,models:models.every(day=>day!==null) ? models : null};
  return includeReceiptProof ? {...details,scheduled:{providers,models,
    receiptProof:JSON.stringify(results.map((entry,i)=>[...requested[i]!,entry.breakdowns]))}} : details;
}
