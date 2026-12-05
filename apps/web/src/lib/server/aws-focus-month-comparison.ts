import {z} from 'zod';
import {parseLosslessJson} from '../../../../../packages/plugin-sdk/src/validation.ts';
import {formatDecimal,parseDecimal} from '../../../../../packages/pricing/src/decimal.ts';
import {readAwsCostUsageExportIds} from './aws-focus-cost-usage-export.ts';
import {awsFocusLimits} from './aws-focus-format.ts';

export const awsFocusMonthComparisonEvidenceLimit=64*1024;

const awsTime=z.iso.datetime({offset:true}).max(40).refine(value=>!(/\.\d{10,}/.test(value)));
const monthPattern=/^(?!0000)\d{4}-(?:0[1-9]|1[0-2])(?![\s\S])/;
const decimalPattern=/^-?\d+(?:\.\d+)?(?![\s\S])/;
const nativeCurrencies=new Set(Intl.supportedValuesOf('currency'));
const chargeCategories=new Set(['Usage','Purchase','Tax','Credit','Adjustment']);
const evidenceSchema=z.object({
  ExecutionId:z.string().min(1).max(128),
  ExecutionStatus:z.object({StatusCode:z.literal('DELIVERY_SUCCESS'),CreatedAt:awsTime,CompletedAt:awsTime}),
  Export:z.object({
    ExportArn:z.string().min(1).max(2048),
    DataQuery:z.object({
      QueryStatement:z.string().max(36000).refine(query=>query.trim().length>0),
      TableConfigurations:z.record(z.string(),z.record(z.string(),z.string())).optional()
    })
  })
});

type Reason='selection'|'unavailable'|'period'|'execution'|'definition'|'scope'|'archive';
type Archive={
  id:string;exportArn:string;billingMonth:string;executionId:string;createdAt:string;rowCount:number;charges:string|null;anchorArn:string|null;
};
type Charge=[
  payer:string,currency:string,billed:string,effective:string,contracted:string,list:string,
  category:string,className:string|null,service:string,resource:string|null
];
type Change={current:string;previous:string;delta:string};
type DriverValues=Map<string|null,bigint>;

function invalid(reason:Reason) {
  return {state:'invalid' as const,reason};
}

function exactTime(value:string) {
  const milliseconds=Date.parse(value);
  if (!Number.isFinite(milliseconds)) return null;
  const fraction=/\.(\d+)/.exec(value)?.[1] ?? '';
  const tail=fraction.slice(3).padEnd(6,'0');
  const utc=new Date(milliseconds).toISOString();
  return {nanos:BigInt(milliseconds)*1_000_000n+BigInt(tail),
    iso:tail==='000000' ? utc : utc.slice(0,-1)+tail.replace(/0+$/,'')+'Z'};
}

function readEvidence(text:string) {
  if (new TextEncoder().encode(text).byteLength>awsFocusMonthComparisonEvidenceLimit) return null;
  try {
    const parsed=evidenceSchema.safeParse(parseLosslessJson(text.replace(/^\uFEFF/,''),{rejectDuplicateKeys:true}));
    if (!parsed.success) return null;
    const {ExecutionId,ExecutionStatus,Export}=parsed.data;
    const created=exactTime(ExecutionStatus.CreatedAt),completed=exactTime(ExecutionStatus.CompletedAt);
    if (!created || !completed || completed.nanos<created.nanos) return null;
    const {QueryStatement,TableConfigurations={}}=Export.DataQuery;
    const configurations=Object.entries(TableConfigurations).sort(([a],[b])=>a<b ? -1 : a>b ? 1 : 0)
      .map(([key,settings])=>[key,Object.entries(settings).sort(([a],[b])=>a<b ? -1 : a>b ? 1 : 0)]);
    return {executionId:ExecutionId,exportArn:Export.ExportArn,created,completed,
      definition:JSON.stringify([QueryStatement,configurations])};
  } catch {
    return null;
  }
}

function closedAt(month:string) {
  if (!monthPattern.test(month)) return null;
  const end=new Date(month+'-01T00:00:00Z');
  end.setUTCMonth(end.getUTCMonth()+1);
  return end;
}

function isCharge(row:unknown):row is Charge {
  if (!Array.isArray(row) || row.length!==10) return false;
  const [payer,currency,billed,effective,contracted,list,category,className,service,resource]=row;
  return typeof payer==='string' && /^[0-9]{12}(?![\s\S])/.test(payer) && nativeCurrencies.has(currency) &&
    [billed,effective,contracted,list].every(value=>typeof value==='string' && value.length<=230 && decimalPattern.test(value)) &&
    chargeCategories.has(category) && (className===null || className==='Correction') &&
    typeof service==='string' && !!service.trim() && (resource===null || typeof resource==='string');
}

function readCharges(archive:Archive):Charge[]|null {
  if (archive.charges===null || !Number.isSafeInteger(archive.rowCount) || archive.rowCount<0 || archive.rowCount>awsFocusLimits.rows) return null;
  try {
    const rows:unknown=JSON.parse(archive.charges);
    return Array.isArray(rows) && rows.length===archive.rowCount && rows.every(isCharge) ? rows : null;
  } catch {
    return null;
  }
}

function compareCharges(earlier:Charge[],newer:Charge[]) {
  let scale=0;
  for (const row of [...earlier,...newer]) {
    for (const amount of [row[2],row[3],row[4],row[5]]) {
      const dot=amount.indexOf('.');
      if (dot!==-1) scale=Math.max(scale,amount.length-dot-1);
    }
  }
  const powers=Array.from({length:scale+1},(_,digits)=>10n**BigInt(digits));
  const change=(current:bigint,previous:bigint):Change=>({
    current:formatDecimal(current,scale),previous:formatDecimal(previous,scale),delta:formatDecimal(current-previous,scale)
  });

  function currencies(charges:Charge[]) {
    const partitions=new Map<string,{
      billed:bigint;effective:bigint;contracted:bigint;list:bigint;
      categories:DriverValues;services:DriverValues;resources:DriverValues;
    }>();
    function units(value:string) {
      const parsed=parseDecimal(value);
      return parsed.coefficient*powers[scale-parsed.scale]!;
    }
    for (const [,currency,billed,effective,contracted,list,category,className,service,resource] of charges) {
      let partition=partitions.get(currency);
      if (!partition) {
        partition={billed:0n,effective:0n,contracted:0n,list:0n,categories:new Map(),services:new Map(),resources:new Map()};
        partitions.set(currency,partition);
      }
      const amount=units(billed);
      partition.billed+=amount;
      partition.effective+=units(effective);
      partition.contracted+=units(contracted);
      partition.list+=units(list);
      const drivers=[
        [partition.categories,className ?? category],[partition.services,service],[partition.resources,resource?.trim() ? resource : null]
      ] as const;
      for (const [group,key] of drivers) group.set(key,(group.get(key) ?? 0n)+amount);
    }
    return partitions;
  }

  function breakdown(current:DriverValues,previous:DriverValues) {
    const ids=new Set([...current.keys(),...previous.keys()]);
    const unattributed=ids.delete(null) ? change(current.get(null) ?? 0n,previous.get(null) ?? 0n) : null;
    const ranked=Array.from(ids,id=>{
      const key=id!;
      const newer=current.get(key) ?? 0n,earlier=previous.get(key) ?? 0n;
      return {id:key,newer,earlier,magnitude:newer>=earlier ? newer-earlier : earlier-newer};
    }).sort((a,b)=>a.magnitude!==b.magnitude ? a.magnitude>b.magnitude ? -1 : 1 : a.id<b.id ? -1 : a.id>b.id ? 1 : 0);
    const driversShown=12;
    const items=ranked.slice(0,driversShown).map(({id,newer,earlier})=>({id,label:id,...change(newer,earlier)}));
    const omitted=ranked.slice(driversShown);
    const other=omitted.length ? {
      ...change(omitted.reduce((sum,row)=>sum+row.newer,0n),omitted.reduce((sum,row)=>sum+row.earlier,0n)),count:omitted.length
    } : null;
    return {items,unattributed,other};
  }

  const current=currencies(newer),previous=currencies(earlier);
  const all=[...new Set([...current.keys(),...previous.keys()])].sort();
  const comparisons=[];
  const gaps:{currency:string;missing:'current'|'previous'}[]=[];
  for (const currency of all) {
    const a=current.get(currency),b=previous.get(currency);
    if (!a || !b) {
      gaps.push({currency,missing:a ? 'previous' : 'current'});
      continue;
    }
    comparisons.push({currency,billed:change(a.billed,b.billed),effective:change(a.effective,b.effective),
      contracted:change(a.contracted,b.contracted),list:change(a.list,b.list),
      categories:breakdown(a.categories,b.categories),services:breakdown(a.services,b.services),resources:breakdown(a.resources,b.resources)});
  }
  return {comparisons,gaps};
}

export async function loadAwsFocusMonthComparison(db:D1Database,input:readonly unknown[],evidence:readonly string[],anchorId:string|null=null) {
  const ids=readAwsCostUsageExportIds(input);
  if (!ids || ids.length!==2 || evidence.length!==2) return invalid('selection');
  const first=readEvidence(evidence[0]!),second=readEvidence(evidence[1]!);
  if (!first || !second || first.executionId===second.executionId) return invalid('execution');

  // Read exactly two active snapshots by primary key. Project only the fields used for comparison.
  const {results}=await db.prepare(`
    SELECT b.id,b.export_arn AS exportArn,b.billing_month AS billingMonth,b.execution_id AS executionId,
      b.created_at AS createdAt,b.row_count AS rowCount,
      (SELECT export_arn FROM aws_focus_batches WHERE id=?2 AND undone_at IS NULL) AS anchorArn,
      CASE WHEN json_type(b.report,'$.rows')='array' THEN (SELECT json_group_array(json_array(r.value ->> '$.billingAccountId',r.value ->> '$.currency',
        r.value ->> '$.billed',r.value ->> '$.effective',r.value ->> '$.contracted',r.value ->> '$.list',
        r.value ->> '$.chargeCategory',r.value ->> '$.chargeClass',r.value ->> '$.service',r.value ->> '$.resourceId'))
        FROM json_each(b.report,'$.rows') r) END AS charges
    FROM json_each(?1) selected CROSS JOIN aws_focus_batches b ON b.id=selected.value
    WHERE b.undone_at IS NULL ORDER BY b.billing_month,b.id
  `).bind(JSON.stringify(ids),anchorId).all<Archive>();
  const [previous,current]=results;
  if (!previous || !current || (anchorId && !current.anchorArn)) return invalid('unavailable');
  if (previous.exportArn!==current.exportArn || (current.anchorArn && current.exportArn!==current.anchorArn)) return invalid('scope');
  const previousEnd=closedAt(previous.billingMonth),currentEnd=closedAt(current.billingMonth);
  if (!previousEnd || !currentEnd || previousEnd.toISOString().slice(0,7)!==current.billingMonth) return invalid('period');

  const receipts=[first,second];
  function matched(archive:Archive) {
    const receipt=receipts.find(item=>item.executionId===archive.executionId);
    const archived=exactTime(archive.createdAt);
    return receipt?.exportArn===archive.exportArn && archived && receipt.completed.nanos<=archived.nanos ? receipt : null;
  }
  const previousReceipt=matched(previous),currentReceipt=matched(current);
  if (!previousReceipt || !currentReceipt || previousReceipt===currentReceipt) return invalid('execution');
  if (previousReceipt.created.nanos<BigInt(previousEnd.getTime())*1_000_000n ||
      currentReceipt.created.nanos<BigInt(currentEnd.getTime())*1_000_000n) return invalid('period');
  if (previousReceipt.definition!==currentReceipt.definition) return invalid('definition');

  const earlier=readCharges(previous),newer=readCharges(current);
  if (!earlier || !newer) return invalid('archive');
  const billingAccountId=earlier[0]?.[0];
  if (!billingAccountId || !newer.length ||
      earlier.some(row=>row[0]!==billingAccountId) || newer.some(row=>row[0]!==billingAccountId)) return invalid('scope');
  function capture(archive:Archive,executedAt:string) {
    return {id:archive.id,billingMonth:archive.billingMonth,executionId:archive.executionId,executedAt};
  }
  return {state:'ready' as const,billingAccountId,
    current:capture(current,currentReceipt.created.iso),previous:capture(previous,previousReceipt.created.iso),...compareCharges(earlier,newer)};
}
