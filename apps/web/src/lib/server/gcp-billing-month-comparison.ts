import { addDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { GcpBillingRow, GcpBillingTotal } from './gcp-billing-format.ts';

const costTypes=['regular','tax','adjustment','rounding_error'] as const satisfies readonly GcpBillingRow['costType'][];
type CostType=typeof costTypes[number];
type Amounts=Omit<GcpBillingTotal,'currency'>;
type Month={id:string;invoiceMonth:string;capturedAt:string};
type SnapshotRow=Month & {accountId:string;previousMonth:string;side:'current'|'previous';totals:string;charges:string};
type Charge=[currency:string,type:CostType,gross:string,credits:string];
type Gap={currency:string;missing:'current'|'previous'|'inconsistent'};
type SnapshotTotals=Map<string,{total:GcpBillingTotal;types:Map<CostType,Amounts>}|null>;

const zero:Amounts={gross:'0',credits:'0',net:'0'};

function readSnapshot(row:SnapshotRow):SnapshotTotals {
  const totals=JSON.parse(row.totals) as GcpBillingTotal[];
  const charges=JSON.parse(row.charges) as Charge[];
  const groups=new Map<string,Map<CostType,Amounts>>();
  for (const [currency,type,gross,credits] of charges) {
    const breakdown=groups.get(currency) ?? new Map<CostType,Amounts>();
    const prior=breakdown.get(type) ?? zero;
    const nextGross=addDecimal(prior.gross,gross),nextCredits=addDecimal(prior.credits,credits);
    breakdown.set(type,{gross:nextGross,credits:nextCredits,net:addDecimal(nextGross,nextCredits)});
    groups.set(currency,breakdown);
  }
  return new Map(totals.map(total=>{
    const {currency}=total;
    const types=groups.get(currency);
    if (!types) return [currency,null];
    const sum=[...types.values()].reduce((a,b)=>({gross:addDecimal(a.gross,b.gross),
      credits:addDecimal(a.credits,b.credits),net:addDecimal(a.net,b.net)}),zero);
    const compared=subtractDecimal(total.gross,sum.gross)==='0' && subtractDecimal(total.credits,sum.credits)==='0' &&
      subtractDecimal(total.net,sum.net)==='0' ? {total,types} : null;
    return [currency,compared];
  }));
}

function difference(current:Amounts,previous:Amounts) {
  function axis(name:keyof Amounts) {
    return {current:current[name],previous:previous[name],delta:subtractDecimal(current[name],previous[name])};
  }
  return {gross:axis('gross'),credits:axis('credits'),net:axis('net')};
}

function month({id,invoiceMonth,capturedAt}:SnapshotRow):Month {
  return {id,invoiceMonth,capturedAt};
}

/** Compare two current revisions from the same Standard export account in one D1 snapshot. */
export async function loadGcpBillingMonthComparison(db:D1Database,batchId:string) {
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
        r.value ->> '$.gross',r.value ->> '$.credits')) FROM json_each(b.report,'$.rows') r) AS charges
    FROM snapshots s CROSS JOIN gcp_billing_batches b ON b.id=s.id`)
    .bind(batchId).all<SnapshotRow>();
  const current=results.find(row=>row.side==='current');
  if (!current) return null;
  const previous=results.find(row=>row.side==='previous');
  const later=readSnapshot(current);
  const earlier:SnapshotTotals=previous ? readSnapshot(previous) : new Map();
  const currencies=[...new Set([...later.keys(),...earlier.keys()])].sort();
  const gaps:Gap[]=[];
  const comparisons=currencies.flatMap(currency=>{
    const a=later.get(currency),b=earlier.get(currency);
    if (!a || !b) {
      gaps.push({currency,missing:!later.has(currency)?'current':!earlier.has(currency)?'previous':'inconsistent'});
      return [];
    }
    return [{currency,...difference(a.total,b.total),costTypes:costTypes.flatMap(costType=>{
      const current=a.types.get(costType),previous=b.types.get(costType);
      return current || previous ? [{costType,...difference(current ?? zero,previous ?? zero)}] : [];
    })}];
  });
  return { accountId:current.accountId,current:month(current),previous:previous ? month(previous) : null,
    previousMonth:current.previousMonth,comparisons,gaps };
}
