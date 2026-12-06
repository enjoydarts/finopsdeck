import type { VercelCostBreakdownItem, VercelProductUsageItem } from '../../../../../packages/plugin-sdk/src/index.ts';
import type { CostChangeWindows } from '../../../../../packages/pricing/src/cost-changes.ts';
import { addDecimal, divideIntegerRatio, parseDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { DailyCostReading } from './daily-cost-evidence.ts';
import { historyDate } from './history.ts';

export interface VercelSpendDriverItem {
  id:string;
  label:string;
  unit:string;
  previousQuantity:string;
  currentQuantity:string;
  previousAverageEffectiveCost:string;
  currentAverageEffectiveCost:string;
  delta:string;
  volumeEffect:string;
  unitCostEffect:string;
  commitmentEffect:string;
  residual:string;
}

export type VercelSpendDrivers =
  | {state:'unavailable'|'too_many'}
  | {state:'ready'; comparableProducts:number; excludedProducts:number; volumeEffect:string; unitCostEffect:string;
      commitmentEffect:string; residual:string; items:VercelSpendDriverItem[]};

type WindowSide = keyof CostChangeWindows;
type Amounts = {billed:string;effective:string;quantity:string};
type Product = Record<WindowSide,Amounts> & {label:string;unit?:string;comparable:boolean};

const dayMs=86_400_000;
const maxItems=12;
const unavailable={state:'unavailable'} as const;
const emptyAmounts=():Amounts => ({billed:'0',effective:'0',quantity:'0'});
const magnitude=(value:string) => value.startsWith('-') ? value.slice(1) : value;

export function computeVercelSpendDrivers(windows:CostChangeWindows,
  readings:readonly Pick<DailyCostReading,'date'|'currency'|'amount'>[],
  productDays:readonly (readonly VercelCostBreakdownItem[])[], usageDays:readonly (readonly VercelProductUsageItem[])[]):
VercelSpendDrivers {
  const {previous,current}=windows;
  if (readings.length>62) return {state:'too_many'};
  if (productDays.length!==readings.length || usageDays.length!==readings.length ||
      ![previous.start,previous.end,current.start,current.end].every(historyDate) ||
      previous.start>=previous.end || current.start>=current.end || previous.end>current.start) return unavailable;

  const sides=new Map<string,WindowSide>();
  for (const side of ['previous','current'] as const) {
    const {start,end}=windows[side];
    if ((Date.parse(end)-Date.parse(start))/dayMs>31) return {state:'too_many'};
    for (let time=Date.parse(start);time<Date.parse(end);time+=dayMs) {
      sides.set(new Date(time).toISOString().slice(0,10),side);
    }
  }
  if (readings.length!==sides.size || new Set(readings.map(({date})=>date)).size!==sides.size) return unavailable;

  const products=new Map<string,Product>();
  const totals={previous:'0',current:'0'};
  const days=readings.map((reading,i)=>({reading,bills:productDays[i]!,usage:usageDays[i]!}))
    .sort((a,b)=>a.reading.date.localeCompare(b.reading.date));
  for (const {reading,bills,usage} of days) {
    const side=sides.get(reading.date);
    if (!side || reading.currency!=='USD' || bills.reduce((sum,{amount})=>addDecimal(sum,amount),'0')!==reading.amount) {
      return unavailable;
    }
    const usageById=new Map(usage.map(item=>[item.id,item]));
    const billedIds=new Set(bills.map(({id})=>id));
    if (usageById.size!==usage.length || billedIds.size!==bills.length || usage.some(({id})=>!billedIds.has(id))) {
      return unavailable;
    }
    totals[side]=addDecimal(totals[side],reading.amount);
    for (const {id,label,amount} of bills) {
      const item=products.get(id) ?? {label,comparable:true,previous:emptyAmounts(),current:emptyAmounts()};
      item.label=label;
      const part=usageById.get(id);
      if (!part || (item.unit!==undefined && item.unit!==part.unit)) {
        item.comparable=false;
      } else {
        item.unit=part.unit;
        item[side].quantity=addDecimal(item[side].quantity,part.quantity);
        item[side].effective=addDecimal(item[side].effective,part.effectiveCost);
        item[side].billed=addDecimal(item[side].billed,amount);
      }
      products.set(id,item);
    }
  }

  const comparable:Array<{item:VercelSpendDriverItem;impact:string}>=[];
  for (const [id,product] of products) {
    const {unit,previous:earlier,current:later}=product;
    // A product absent from a complete day contributes zero. A window needs a positive
    // measured quantity on each side to derive both unit costs.
    if (!product.comparable || !unit || earlier.quantity==='0' || later.quantity==='0') continue;
    const {quantity:q0,effective:e0,billed:b0}=earlier;
    const {quantity:q1,effective:e1,billed:b1}=later;
    const decimals=[q0,q1,e0,e1].map(parseDecimal);
    const scale=Math.max(...decimals.map(value=>value.scale));
    const precision=Math.min(36,Math.max(18,scale,parseDecimal(b0).scale,parseDecimal(b1).scale));
    // Keep intermediate products in BigInt. The daily inputs fit the decimal limit,
    // but multiplying two mixed-scale monthly aggregates can exceed it.
    const [previousQuantity,currentQuantity,previousEffective,currentEffective]=decimals
      .map(value=>value.coefficient * 10n ** BigInt(scale-value.scale)) as [bigint,bigint,bigint,bigint];
    const effectDivisor=previousQuantity * 10n ** BigInt(scale);
    const volumeEffect=divideIntegerRatio((currentQuantity-previousQuantity)*previousEffective,effectDivisor,precision);
    const unitCostEffect=divideIntegerRatio(currentEffective*previousQuantity-previousEffective*currentQuantity,effectDivisor,precision);
    const commitmentEffect=subtractDecimal(subtractDecimal(b1,e1),subtractDecimal(b0,e0));
    const delta=subtractDecimal(b1,b0);
    const residual=subtractDecimal(delta,[volumeEffect,unitCostEffect,commitmentEffect].reduce(addDecimal,'0'));
    const impact=[volumeEffect,unitCostEffect,commitmentEffect].map(magnitude).reduce(addDecimal,'0');
    comparable.push({impact,item:{id:'sku/'+encodeURIComponent(id),label:product.label,unit,delta,volumeEffect,unitCostEffect,
      commitmentEffect,residual,previousQuantity:q0,currentQuantity:q1,
      previousAverageEffectiveCost:divideIntegerRatio(previousEffective,previousQuantity,precision),
      currentAverageEffectiveCost:divideIntegerRatio(currentEffective,currentQuantity,precision)}});
  }
  if (!comparable.length) return unavailable;

  comparable.sort((a,b)=>{
    const order=subtractDecimal(b.impact,a.impact);
    return order==='0' ? a.item.id.localeCompare(b.item.id) : order.startsWith('-') ? -1 : 1;
  });
  const items=comparable.slice(0,maxItems).map(({item})=>item);
  const volumeEffect=items.map(item=>item.volumeEffect).reduce(addDecimal,'0');
  const unitCostEffect=items.map(item=>item.unitCostEffect).reduce(addDecimal,'0');
  const commitmentEffect=items.map(item=>item.commitmentEffect).reduce(addDecimal,'0');
  const residual=subtractDecimal(subtractDecimal(totals.current,totals.previous),
    [volumeEffect,unitCostEffect,commitmentEffect].reduce(addDecimal,'0'));
  return {state:'ready',comparableProducts:comparable.length,excludedProducts:products.size-comparable.length,
    volumeEffect,unitCostEffect,commitmentEffect,residual,items};
}
