import {addDecimal,subtractDecimal} from '../../../../../packages/pricing/src/decimal.ts';

const axes=['billed','effective','contracted','list'] as const;
const dimensions=['categories','services','resources'] as const;
const partitionLimit=64;
const driverLimit=12;
const subscriptionResourceId=/^\/subscriptions\/[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}\/(?:resourcegroups\/[a-z\d._()-]+\/)?providers\/[a-z][a-z\d.]+(?:\/[a-z][a-z\d]*\/[a-z\d._()-]+)+$/i;
type Axis=typeof axes[number];
type Dimension=typeof dimensions[number];
type Amounts=Record<Axis,string>;
type Change={current:string;previous:string;delta:string};
type Drivers={items:(Change & {id:string;label:string})[];unattributed:Change|null;other:(Change & {count:number})|null};
type Archive={id:string;periodStart:string;periodEnd:string;deliveredAt:string};
type State='ineligible'|'missing_previous'|'different_export'|'too_many_partitions'|'ready';
type SnapshotRow=Archive & {side:'current'|'previous';state:State;charges:string};
type Charge=[billingAccountId:string,currency:string,billed:string,effective:string,contracted:string,list:string,
  chargeCategory:string,chargeClass:string|null,service:string|null,resourceId:string|null];
type DriverValues=Map<string|null,{label:string|null;amount:string}>;
type Partition={billingAccountId:string;currency:string;amounts:Amounts;drivers:Record<Dimension,DriverValues>};
type Gap={billingAccountId:string;currency:string;missing:'current'|'previous'};

const sum=(values:string[])=>values.reduce(addDecimal,'0');
const change=(current:string,previous:string):Change=>({current,previous,delta:subtractDecimal(current,previous)});

function split(report:SnapshotRow) {
  const scopes=new Map<string,Partition>();
  for (const [billingAccountId,currency,billed,effective,contracted,list,category,className,service,resource] of JSON.parse(report.charges) as Charge[]) {
    const key=JSON.stringify([billingAccountId.toLowerCase(),currency]);
    const partition:Partition=scopes.get(key) ?? {billingAccountId,currency,amounts:{billed:'0',effective:'0',contracted:'0',list:'0'},
      drivers:{categories:new Map(),services:new Map(),resources:new Map()}};
    const amounts={billed,effective,contracted,list};
    for (const axis of axes) partition.amounts[axis]=addDecimal(partition.amounts[axis],amounts[axis]);
    const labels={categories:className==='Correction' ? 'Correction' : category,services:service,resources:resource};
    for (const dimension of dimensions) {
      const label=labels[dimension];
      const id=label?.trim() ? dimension==='resources' && subscriptionResourceId.test(label) ? label.toLowerCase() : label : null;
      const groups=partition.drivers[dimension];
      const existing=groups.get(id);
      groups.set(id,{label:existing?.label ?? label,amount:addDecimal(existing?.amount ?? '0',billed)});
    }
    scopes.set(key,partition);
  }
  return scopes;
}

function breakdown(current:DriverValues,previous:DriverValues):Drivers {
  const ids=[...new Set([...current.keys(),...previous.keys()])].filter((id):id is string=>id!==null).sort();
  const known=ids.map(id=>{
    const newer=current.get(id),earlier=previous.get(id);
    return {id,label:newer?.label ?? earlier?.label ?? id,...change(newer?.amount ?? '0',earlier?.amount ?? '0')};
  });
  const ranked=known.sort((a,b)=>{
    const difference=subtractDecimal(b.delta.replace(/^-/,''),a.delta.replace(/^-/,''));
    return difference==='0' ? 0 : difference.startsWith('-') ? -1 : 1;
  });
  const remainder=ranked.slice(driverLimit);
  const unattributed=current.has(null) || previous.has(null) ? change(current.get(null)?.amount ?? '0',previous.get(null)?.amount ?? '0') : null;
  return {items:ranked.slice(0,driverLimit),unattributed,other:remainder.length ?
    {...change(sum(remainder.map(row=>row.current)),sum(remainder.map(row=>row.previous))),count:remainder.length} : null};
}

function archive({id,periodStart,periodEnd,deliveredAt}:SnapshotRow):Archive {
  return {id,periodStart,periodEnd,deliveredAt};
}

function partitionChange(current:Partition,previous:Partition) {
  return {billingAccountId:current.billingAccountId,currency:current.currency,
    billed:change(current.amounts.billed,previous.amounts.billed),effective:change(current.amounts.effective,previous.amounts.effective),
    contracted:change(current.amounts.contracted,previous.amounts.contracted),list:change(current.amounts.list,previous.amounts.list),
    categories:breakdown(current.drivers.categories,previous.drivers.categories),
    services:breakdown(current.drivers.services,previous.drivers.services),resources:breakdown(current.drivers.resources,previous.drivers.resources)};
}

/** The two latest saved executions are selected together, under one D1 read snapshot. */
export async function loadAzureFocusMonthComparison(db:D1Database,batchId:string) {
  const {results}=await db.prepare(`WITH active AS (
    SELECT b.*,substr(b.period_start,1,10) AS first_day,
      ltrim(b.source_manifest,char(65279)) ->> '$.exportConfig.granularity' AS granularity FROM azure_focus_batches b
    WHERE b.id=?1 AND b.undone_at IS NULL AND b.id=(
      SELECT latest.id FROM azure_focus_batches latest INDEXED BY azure_focus_delivery
      WHERE latest.scope_key=b.scope_key AND latest.undone_at IS NULL ORDER BY latest.delivered_at DESC LIMIT 1)
  ), windows AS (
    SELECT *,period_start=date(first_day,'start of month')||'T00:00:00Z' AND
      period_end=date(first_day,'start of month','+1 month','-1 day')||'T00:00:00Z' AND
      substr(delivered_at,1,10)>substr(period_end,1,10) AS closed_month,
      date(first_day,'start of month','-1 day') AS prior_last_day,
      date(first_day,'start of month','-1 month')||'T00:00:00Z' AS prior_start FROM active
  ), pair AS (
    SELECT w.id AS current_id,p.id AS previous_id,
      CASE WHEN NOT w.closed_month THEN 'ineligible'
        WHEN p.id IS NULL OR substr(p.delivered_at,1,10)<=w.prior_last_day THEN 'missing_previous'
        WHEN (ltrim(w.source_manifest,char(65279)) ->> '$.exportConfig.resourceId') IS NULL
          OR lower(ltrim(w.source_manifest,char(65279)) ->> '$.exportConfig.resourceId') IS NOT
             lower(ltrim(p.source_manifest,char(65279)) ->> '$.exportConfig.resourceId')
          OR COALESCE(w.granularity,'') NOT IN ('Daily','Monthly') OR w.granularity IS NOT
             (ltrim(p.source_manifest,char(65279)) ->> '$.exportConfig.granularity') THEN 'different_export'
        ELSE 'ready' END AS state
    FROM windows w LEFT JOIN azure_focus_batches p ON p.id=(
      SELECT prior.id FROM azure_focus_batches prior INDEXED BY azure_focus_delivery
      WHERE w.closed_month AND prior.scope_key=json_array(w.resource_id,w.prior_start,w.prior_last_day||'T00:00:00Z')
        AND prior.undone_at IS NULL ORDER BY prior.delivered_at DESC LIMIT 1)
  ) SELECT b.id,b.period_start AS periodStart,b.period_end AS periodEnd,b.delivered_at AS deliveredAt,
    CASE WHEN b.id=p.current_id THEN 'current' ELSE 'previous' END AS side,p.state,
    CASE WHEN p.state='ready' THEN (SELECT json_group_array(json_array(
      r.value ->> '$.billingAccountId',r.value ->> '$.currency',r.value ->> '$.billed',r.value ->> '$.effective',
      r.value ->> '$.contracted',r.value ->> '$.list',r.value ->> '$.chargeCategory',r.value ->> '$.chargeClass',
      r.value ->> '$.service',r.value ->> '$.resourceId')) FROM json_each(b.report,'$.rows') r) ELSE '[]' END AS charges
    FROM pair p CROSS JOIN azure_focus_batches b ON b.id IN (p.current_id,p.previous_id)`)
    .bind(batchId).all<SnapshotRow>();
  const currentRow=results.find(row=>row.side==='current');
  if (!currentRow) return null;
  const previousRow=results.find(row=>row.side==='previous');
  const current=archive(currentRow),previous=previousRow ? archive(previousRow) : null;
  const gaps:Gap[]=[];
  const comparisons:ReturnType<typeof partitionChange>[]=[];
  if (!previousRow || currentRow.state!=='ready') return {state:currentRow.state,current,previous,comparisons,gaps};
  const newer=split(currentRow),earlier=split(previousRow);
  const scopes=[...new Set([...newer.keys(),...earlier.keys()])].sort();
  if (scopes.length>partitionLimit) return {state:'too_many_partitions' as const,current,previous,comparisons,gaps};
  for (const key of scopes) {
    const a=newer.get(key),b=earlier.get(key);
    if (a && b) comparisons.push(partitionChange(a,b));
    else if (a) gaps.push({billingAccountId:a.billingAccountId,currency:a.currency,missing:'previous'});
    else if (b) gaps.push({billingAccountId:b.billingAccountId,currency:b.currency,missing:'current'});
  }
  return {state:'ready' as const,current,previous,comparisons,gaps};
}
