import { pacificDay, utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/time.ts';
import { addDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { normalizeGcpBillingTimestamp, type GcpBillingRow, type GcpBillingTotal } from './gcp-billing-format.ts';
import { gcpAmountDifference, gcpMonthDriverDifferences, readGcpMonthDrivers,
  type Charge, type DriverCharge } from './gcp-billing-month-drivers.ts';
import { gcpDriverEvidenceSql } from './gcp-billing-month-driver-evidence.ts';

const costTypes=['regular','tax','adjustment','rounding_error'] as const satisfies readonly GcpBillingRow['costType'][];
type CostType=typeof costTypes[number];
type Amounts=Omit<GcpBillingTotal,'currency'>;
type Month={id:string;invoiceMonth:string;capturedAt:string};
type ComparisonSide='current'|'previous';
type SnapshotRow=Month & {accountId:string;previousMonth:string;side:ComparisonSide;totals:string|null;charges:string;
  evidence?:string|null;rowCount?:number;manifest?:string|null};
type Gap={currency:string;missing:'current'|'previous'|'inconsistent'};
type SnapshotTotals=Map<string,{total:GcpBillingTotal;types:Map<CostType,Amounts>}|null>;

const zero:Amounts={gross:'0',credits:'0',net:'0'};

function totalsMatch(total:Amounts,sum:Amounts) {
  try {
    return subtractDecimal(total.gross,sum.gross)==='0' && subtractDecimal(total.credits,sum.credits)==='0' &&
      subtractDecimal(total.net,sum.net)==='0';
  } catch { return false; }
}

function readSnapshot(row:SnapshotRow,charges:(Charge|DriverCharge)[]):SnapshotTotals {
  const totals=JSON.parse(row.totals ?? 'null') as (GcpBillingTotal|null)[]|null;
  const groups=new Map<string,Map<CostType,Amounts>>();
  for (const [currency,type,gross,credits] of charges) {
    const breakdown=groups.get(currency) ?? new Map<CostType,Amounts>();
    const prior=breakdown.get(type) ?? zero;
    const nextGross=addDecimal(prior.gross,gross),nextCredits=addDecimal(prior.credits,credits);
    breakdown.set(type,{gross:nextGross,credits:nextCredits,net:addDecimal(nextGross,nextCredits)});
    groups.set(currency,breakdown);
  }
  const snapshot:SnapshotTotals=new Map();
  for (const total of Array.isArray(totals) ? totals : []) {
    if (!total || typeof total.currency!=='string') continue;
    const {currency}=total;
    const types=groups.get(currency);
    if (!types || snapshot.has(currency)) {
      snapshot.set(currency,null);
      continue;
    }
    const sum=[...types.values()].reduce((a,b)=>({gross:addDecimal(a.gross,b.gross),
      credits:addDecimal(a.credits,b.credits),net:addDecimal(a.net,b.net)}),zero);
    snapshot.set(currency,totalsMatch(total,sum) ? {total,types} : null);
  }
  for (const currency of groups.keys()) {
    if (!snapshot.has(currency)) snapshot.set(currency,null);
  }
  return snapshot;
}

function month({id,invoiceMonth,capturedAt}:SnapshotRow):Month {
  return {id,invoiceMonth,capturedAt};
}

function capturedAfterMonthEnd({invoiceMonth,capturedAt}:Month) {
  if (!/^\d{4}(?:0[1-9]|1[0-2])(?![\s\S])/.test(invoiceMonth) || invoiceMonth.startsWith('0000') ||
      !normalizeGcpBillingTimestamp(capturedAt)) return false;
  const captured=Date.parse(capturedAt);
  const {periodEnd}=utcCalendarMonth(invoiceMonth.slice(0,4)+'-'+invoiceMonth.slice(4));
  // Skip the time-zone lookup if the UTC calendar month has yet to end. This
  // also covers archived YYYYMM values whose ending year cannot be captured.
  if (captured<Date.parse(periodEnd)) return false;
  const {periodStart}=pacificDay(periodEnd.slice(0,10));
  return captured>=Date.parse(periodStart);
}

/** Compare two current revisions from the same Standard export account in one D1 snapshot. */
export async function loadGcpBillingMonthComparison(db:D1Database,batchId:string,options?:{drivers?:boolean}) {
  // The ordinary comparison reads only totals and monetary fields. Opt-in supplies archive
  // evidence from the same statement when both revisions exist.
  const driverPositions=options?.drivers ? `,r.value ->> '$.file',r.value ->> '$.row',
    substr(r.value ->> '$.service',1,160),length(r.value ->> '$.service'),
    substr(r.value ->> '$.sku',1,160),length(r.value ->> '$.sku'),
    substr(r.value ->> '$.project',1,160),length(r.value ->> '$.project')` : '';
  const driverOrder=options?.drivers ? ' ORDER BY r.key' : '';
  const driverColumns=options?.drivers ? `,
      CASE WHEN (SELECT count(id) FROM snapshots)=2 THEN ${gcpDriverEvidenceSql} END AS evidence,
      b.row_count AS rowCount,b.report -> '$.parts' AS manifest` : '';
  const {results}=await db.prepare(`WITH selected AS (
      SELECT b.id,b.account_id,b.invoice_month,
        strftime('%Y%m',date(substr(b.invoice_month,1,4)||'-'||substr(b.invoice_month,5,2)||'-01','-1 month')) AS previous_month
      FROM gcp_billing_batches b WHERE b.id=?1 AND b.undone_at IS NULL AND b.id=(
        SELECT latest.id FROM gcp_billing_batches latest INDEXED BY gcp_billing_current
        WHERE latest.account_id=b.account_id AND latest.invoice_month=b.invoice_month AND latest.undone_at IS NULL
        ORDER BY latest.captured_at DESC LIMIT 1)
    ), snapshots AS (
      SELECT id,previous_month,'current' AS side FROM selected
      UNION ALL
      SELECT (SELECT previous.id FROM gcp_billing_batches previous INDEXED BY gcp_billing_current
        WHERE previous.account_id=s.account_id AND previous.invoice_month=s.previous_month AND previous.undone_at IS NULL
        ORDER BY previous.captured_at DESC LIMIT 1),s.previous_month,'previous' FROM selected s
    )
    SELECT b.id,b.account_id AS accountId,b.invoice_month AS invoiceMonth,b.captured_at AS capturedAt,
      s.side,s.previous_month AS previousMonth,b.report -> '$.totals' AS totals,
      (SELECT json_group_array(json_array(r.value ->> '$.currency', r.value ->> '$.costType',
        r.value ->> '$.gross',r.value ->> '$.credits'${driverPositions})${driverOrder}) FROM json_each(b.report,'$.rows') r) AS charges${driverColumns}
    FROM snapshots s CROSS JOIN gcp_billing_batches b ON b.id=s.id`)
    .bind(batchId).all<SnapshotRow>();
  const current=results.find(row=>row.side==='current');
  if (!current) return null;
  const previous=results.find(row=>row.side==='previous');
  const incompleteMonths:ComparisonSide[]=[];
  if (!capturedAfterMonthEnd(current)) incompleteMonths.push('current');
  if (previous && !capturedAfterMonthEnd(previous)) incompleteMonths.push('previous');
  const metadata={accountId:current.accountId,current:month(current),previous:previous ? month(previous) : null,
    previousMonth:current.previousMonth,incompleteMonths};
  if (previous && incompleteMonths.length) return {...metadata,comparisons:[],gaps:[]};

  const currentCharges=JSON.parse(current.charges) as (Charge|DriverCharge)[];
  const previousCharges=previous ? JSON.parse(previous.charges) as (Charge|DriverCharge)[] : [];
  const later=readSnapshot(current,currentCharges);
  const earlier:SnapshotTotals=previous ? readSnapshot(previous,previousCharges) : new Map();
  const [laterDrivers,earlierDrivers]=options?.drivers && previous &&
    [...later].some(([currency,total])=>total && earlier.get(currency)) ? [
      readGcpMonthDrivers(current.evidence,current.rowCount,current.manifest,currentCharges),
      readGcpMonthDrivers(previous.evidence,previous.rowCount,previous.manifest,previousCharges)
    ] : [null,null];
  const currencies=[...new Set([...later.keys(),...earlier.keys()])].sort();
  const gaps:Gap[]=[];
  const comparisons=currencies.flatMap(currency=>{
    const a=later.get(currency),b=earlier.get(currency);
    if (!a || !b) {
      gaps.push({currency,missing:a===null || b===null ? 'inconsistent' : a===undefined ? 'current' : 'previous'});
      return [];
    }
    return [{currency,...gcpAmountDifference(a.total,b.total),
      ...(options?.drivers ? {drivers:gcpMonthDriverDifferences(laterDrivers,earlierDrivers,a.total,b.total)} : {}),
      costTypes:costTypes.flatMap(costType=>{
      const current=a.types.get(costType),previous=b.types.get(costType);
      return current || previous ? [{costType,...gcpAmountDifference(current ?? zero,previous ?? zero)}] : [];
    })}];
  });
  return {...metadata,comparisons,gaps};
}
