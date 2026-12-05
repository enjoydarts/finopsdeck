import {formatDecimal,parseDecimal} from '../../../../../packages/pricing/src/decimal.ts';
import {gcpBillingLimits,normalizeGcpBillingTimestamp,type GcpFocusBillingTotal} from './gcp-billing-format.ts';

const axes=['billed','effective','contracted','list'] as const;
const currencyLimit=64;
const driverLimit=12;
const numericScale=9;
const powersOfTen=Array.from({length:numericScale+1},(_,scale)=>10n**BigInt(scale));

type Axis=typeof axes[number];
type Amounts=Record<Axis,bigint|null>;
type AmountChange<T=string|null>={current:T;previous:T;delta:T};
type Breakdown={
  items:(AmountChange<string> & {id:string;label:string})[];
  unattributed:AmountChange<string>|null;
  other:(AmountChange<string> & {count:number})|null;
};
type CurrencyComparison=Record<Axis,AmountChange> & {
  currency:string;
  categories:Breakdown|null;
  services:Breakdown|null;
  resources:Breakdown|null;
  projects:Breakdown|null;
};
type Capture={id:string;invoiceMonth:string;capturedAt:string};
type State='current_open'|'missing_previous'|'previous_open'|'uncertain'|'too_many_currencies'|'ready';
export type GcpFocusMonthComparison={
  state:State;
  accountId:string;
  current:Capture;
  previous:Capture|null;
  previousMonth:string|null;
  comparisons:CurrencyComparison[];
  gaps:{currency:string;missing:'current'|'previous'}[];
};

type SnapshotRow=Capture & {
  side:'current'|'previous';
  state:State;
  accountId:string;
  previousMonth:string|null;
  totals:string|null;
  charges:string|null;
};
type Charge={
  billed:bigint|null;
  category:string|null;
  service:string|null;
  resource:string|null;
  project:string|null;
};
type Partition={archived:GcpFocusBillingTotal;amounts:Amounts;charges:Charge[]};
type Drivers=Map<string|null,bigint>;

function toUnits(amount:unknown) {
  // 1,000 NUMERIC rows can add three digits to the whole part of the archived total.
  if (typeof amount!=='string' || !/^-?\d{1,32}(?:\.\d{1,9})?(?![\s\S])/.test(amount)) return null;
  const {coefficient,scale}=parseDecimal(amount);
  return coefficient*powersOfTen[numericScale-scale]!;
}

const formatAmount=(amount:bigint)=>formatDecimal(amount,numericScale);
function amountChange(current:bigint,previous:bigint):AmountChange<string> {
  return {current:formatAmount(current),previous:formatAmount(previous),delta:formatAmount(current-previous)};
}
function compareAmount(current:bigint|null,previous:bigint|null):AmountChange {
  if (current!==null && previous!==null) return amountChange(current,previous);
  return {current:current===null ? null : formatAmount(current),previous:previous===null ? null : formatAmount(previous),delta:null};
}
function label(value:unknown) {
  return typeof value==='string' && value.trim() ? value : null;
}
function readSnapshot(snapshot:SnapshotRow) {
  const totals=JSON.parse(snapshot.totals ?? '[]') as GcpFocusBillingTotal[];
  const charges=JSON.parse(snapshot.charges ?? '[]') as (unknown[]|null)[];
  const currencies=new Map<string,Partition>();
  for (const total of totals) {
    if (!total || typeof total.currency!=='string' || !/^[A-Z]{3}$/.test(total.currency) || currencies.has(total.currency)) return null;
    currencies.set(total.currency,{archived:total,amounts:{billed:0n,effective:0n,contracted:0n,list:0n},charges:[]});
  }
  for (const row of charges) {
    if (row===null) return null;
    const [currency,billed,effective,contracted,list,category,chargeClass,service,resource,project]=row;
    const partition=typeof currency==='string' ? currencies.get(currency) : undefined;
    if (!partition) return null;
    const values={billed:toUnits(billed),effective:toUnits(effective),contracted:toUnits(contracted),list:toUnits(list)};
    for (const axis of axes) {
      const total=partition.amounts[axis],amount=values[axis];
      partition.amounts[axis]=total===null || amount===null ? null : total+amount;
    }
    partition.charges.push({billed:values.billed,category:chargeClass==='Correction' ? 'Correction' : label(category),
      service:label(service),resource:label(resource),project:label(project)});
  }
  for (const {archived,amounts,charges} of currencies.values()) {
    if (!charges.length) return null;
    for (const axis of axes) {
      if (amounts[axis]!==toUnits(archived[axis])) amounts[axis]=null;
    }
  }
  return currencies;
}

function group(charges:Charge[],dimension:Exclude<keyof Charge,'billed'>,expected:bigint) {
  const values:Drivers=new Map();
  for (const charge of charges) {
    if (charge.billed===null) return null;
    const id=charge[dimension];
    values.set(id,(values.get(id) ?? 0n)+charge.billed);
  }
  let sum=0n;
  for (const amount of values.values()) sum+=amount;
  return sum===expected ? values : null;
}

function breakdown(newer:Partition,earlier:Partition,dimension:Exclude<keyof Charge,'billed'>):Breakdown|null {
  const {billed:currentBilled}=newer.amounts,{billed:previousBilled}=earlier.amounts;
  if (currentBilled===null || previousBilled===null) return null;
  const current=group(newer.charges,dimension,currentBilled),previous=group(earlier.charges,dimension,previousBilled);
  if (!current || !previous) return null;
  const ids=new Set([...current.keys(),...previous.keys()]);
  const unattributed=ids.delete(null) ? amountChange(current.get(null) ?? 0n,previous.get(null) ?? 0n) : null;
  const ranked=[];
  for (const id of ids) {
    if (id===null) continue;
    const a=current.get(id) ?? 0n,b=previous.get(id) ?? 0n;
    ranked.push({id,current:a,previous:b,magnitude:a<b ? b-a : a-b});
  }
  ranked.sort((a,b)=>{
    if (a.magnitude!==b.magnitude) return a.magnitude>b.magnitude ? -1 : 1;
    return a.id<b.id ? -1 : a.id>b.id ? 1 : 0;
  });
  const items=ranked.slice(0,driverLimit).map(row=>({id:row.id,label:row.id,...amountChange(row.current,row.previous)}));
  let otherCurrent=0n,otherPrevious=0n;
  const omitted=ranked.slice(driverLimit);
  for (const row of omitted) {
    otherCurrent+=row.current;
    otherPrevious+=row.previous;
  }
  const other=omitted.length ? {count:omitted.length,...amountChange(otherCurrent,otherPrevious)} : null;
  return {items,unattributed,other};
}

function compareCurrency(currency:string,current:Partition,previous:Partition):CurrencyComparison {
  const a=current.amounts,b=previous.amounts;
  return {currency,billed:compareAmount(a.billed,b.billed),effective:compareAmount(a.effective,b.effective),
    contracted:compareAmount(a.contracted,b.contracted),list:compareAmount(a.list,b.list),
    categories:breakdown(current,previous,'category'),services:breakdown(current,previous,'service'),
    resources:breakdown(current,previous,'resource'),projects:breakdown(current,previous,'project')};
}

function capture({id,invoiceMonth,capturedAt}:SnapshotRow):Capture {
  return {id,invoiceMonth,capturedAt};
}

/** The archive validates direct billing and Google's invoice.month UTC bounds when saving. */
export async function loadGcpFocusMonthComparison(db:D1Database,batchId:string):Promise<GcpFocusMonthComparison|null> {
  const {results}=await db.prepare(`WITH selected AS (
    SELECT b.id,b.account_id,b.captured_at,substr(b.invoice_month,1,4)||'-'||substr(b.invoice_month,5,2)||'-01' AS start_day
    FROM gcp_focus_batches b WHERE b.id=?1 AND b.undone_at IS NULL AND b.id=(
      SELECT latest.id FROM gcp_focus_batches latest INDEXED BY gcp_focus_current
      WHERE latest.account_id=b.account_id AND latest.invoice_month=b.invoice_month AND latest.undone_at IS NULL
      ORDER BY latest.captured_at DESC LIMIT 1)
  ), windows AS (
    SELECT *,strftime('%Y%m',start_day,'-1 month') AS previous_month,
      date(start_day,'+1 month')||'T00:00:00.000000Z' AS current_end,start_day||'T00:00:00.000000Z' AS previous_end
    FROM selected
  ), pair AS MATERIALIZED (
    SELECT w.id AS current_id,p.id AS previous_id,w.previous_month,
      CASE WHEN w.current_end IS NULL THEN 'uncertain'
        WHEN w.captured_at<w.current_end THEN 'current_open'
        WHEN p.id IS NULL THEN 'missing_previous'
        WHEN p.captured_at<w.previous_end THEN 'previous_open'
        ELSE 'ready' END AS state
    FROM windows w LEFT JOIN gcp_focus_batches p ON p.id=(
      SELECT prior.id FROM gcp_focus_batches prior INDEXED BY gcp_focus_current
      WHERE w.captured_at>=w.current_end AND prior.account_id=w.account_id
        AND prior.invoice_month=w.previous_month AND prior.undone_at IS NULL
      ORDER BY prior.captured_at DESC LIMIT 1)
  ), snapshots AS MATERIALIZED (
    SELECT b.id,b.account_id,b.invoice_month,b.captured_at,p.state,p.previous_month,
      CASE WHEN p.state='ready' THEN b.report END AS report,
      CASE WHEN b.id=p.current_id THEN 'current' ELSE 'previous' END AS side,
      CASE WHEN p.state='ready' THEN b.row_count BETWEEN 1 AND ?2
        AND json_type(b.report,'$.rows') IS 'array' AND json_array_length(b.report,'$.rows')=b.row_count
        AND json_type(b.report,'$.totals') IS 'array' AND json_array_length(b.report,'$.totals') BETWEEN 1 AND b.row_count
      ELSE 1 END AS valid
    FROM pair p CROSS JOIN gcp_focus_batches b ON b.id IN (p.current_id,p.previous_id)
  ), comparison AS MATERIALIZED (
    SELECT CASE WHEN EXISTS (SELECT 1 FROM snapshots s WHERE NOT s.valid) THEN 'uncertain'
      WHEN (SELECT count(*) FROM (
        SELECT DISTINCT t.value ->> '$.currency' FROM snapshots s,json_each(s.report,'$.totals') t
        WHERE s.state='ready' AND t.type='object' LIMIT ?3+1
      ))>?3 THEN 'too_many_currencies'
      ELSE (SELECT state FROM pair) END AS state
  )
  SELECT s.id,s.account_id AS accountId,s.invoice_month AS invoiceMonth,s.captured_at AS capturedAt,
    s.previous_month AS previousMonth,s.side,c.state,
    CASE WHEN c.state='ready' THEN s.report -> '$.totals' END AS totals,
    CASE WHEN c.state='ready' THEN (
      SELECT json_group_array(CASE WHEN r.type='object' THEN json_array(
        r.value ->> '$.currency',r.value ->> '$.billed',r.value ->> '$.effective',r.value ->> '$.contracted',
        r.value ->> '$.list',r.value ->> '$.chargeCategory',r.value ->> '$.chargeClass',
        r.value ->> '$.service',r.value ->> '$.resource',r.value ->> '$.project') END)
      FROM json_each(s.report,'$.rows') r) END AS charges
  FROM comparison c CROSS JOIN snapshots s`).bind(batchId,gcpBillingLimits.rows,currencyLimit).all<SnapshotRow>();

  const currentRow=results.find(row=>row.side==='current');
  if (!currentRow) return null;
  const previousRow=results.find(row=>row.side==='previous');
  const result:GcpFocusMonthComparison={state:currentRow.state,accountId:currentRow.accountId,
    current:capture(currentRow),previous:previousRow ? capture(previousRow) : null,previousMonth:currentRow.previousMonth,
    comparisons:[],gaps:[]};
  if (results.some(row=>normalizeGcpBillingTimestamp(row.capturedAt)!==row.capturedAt)) {
    return {...result,state:'uncertain'};
  }
  if (result.state!=='ready' || !previousRow) return result;
  const current=readSnapshot(currentRow),previous=readSnapshot(previousRow);
  if (!current || !previous) return {...result,state:'uncertain'};
  for (const currency of [...new Set([...current.keys(),...previous.keys()])].sort()) {
    const a=current.get(currency),b=previous.get(currency);
    if (a && b) result.comparisons.push(compareCurrency(currency,a,b));
    else result.gaps.push({currency,missing:a ? 'previous' : 'current'});
  }
  return result;
}
