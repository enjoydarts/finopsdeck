import type { CostChangeWindows } from '../../../../../packages/pricing/src/cost-changes.ts';
import { addDecimal, divideDecimal, parseDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { DailyCostReading } from './daily-cost-evidence.ts';
import { historyDate } from './history.ts';
import { isOpenRouterLedgerAmount } from './openrouter-activity-evidence.ts';
import { readOpenRouterUnitCostDays, sumOpenRouterUnitCostDays } from './openrouter-unit-costs.ts';

export type OpenRouterSpendUnitDrivers =
  | {state:'missing_quantity'}
  | {state:'zero_quantity';previousQuantity:string;currentQuantity:string}
  | {state:'ready';previousQuantity:string;currentQuantity:string;previousUnitCost:string;currentUnitCost:string;
      volumeEffect:string;unitCostEffect:string;residual:string};

export type OpenRouterSpendDrivers =
  | {state:'ready';requests:OpenRouterSpendUnitDrivers;tokens:OpenRouterSpendUnitDrivers}
  | {state:'unavailable'|'adjustment'|'too_many'};

const dayMilliseconds = 86_400_000;
const maximumDays = 62;
type ComparisonReceipt = Pick<DailyCostReading,'date'|'amount'|'observedAt'|'currency'>;

function roundedRatio(numerator:bigint, denominator:bigint, scale:number): string {
  // The full numerator can exceed the decimal helper's input bound. Dividing out whole
  // dollars keeps the remainder bounded and preserves half-even parity at a positive scale.
  const whole = numerator / denominator;
  return addDecimal(whole.toString(),divideDecimal((numerator % denominator).toString(),denominator.toString(),scale));
}

export async function loadOpenRouterSpendDrivers(db:D1Database,connectionId:string,windows:CostChangeWindows,
  receipts:readonly ComparisonReceipt[],now:Date): Promise<OpenRouterSpendDrivers> {
  const {previous,current} = windows;
  if (receipts.length > maximumDays) return {state:'too_many'};
  if (![previous.start,previous.end,current.start,current.end].every(historyDate) ||
    previous.start >= previous.end || current.start >= current.end || previous.end > current.start ||
    !Number.isFinite(now.getTime()) || Date.parse(current.end) > now.getTime()) return {state:'unavailable'};

  const previousDays = (Date.parse(previous.end) - Date.parse(previous.start)) / dayMilliseconds;
  const currentDays = (Date.parse(current.end) - Date.parse(current.start)) / dayMilliseconds;
  if (previousDays + currentDays > maximumDays) return {state:'too_many'};

  const byDate = Map.groupBy(receipts,receipt=>receipt.date);
  const selected: ComparisonReceipt[] = [];
  for (const {start,end} of [previous,current]) {
    for (let time = Date.parse(start); time < Date.parse(end); time += dayMilliseconds) {
      const date = new Date(time).toISOString().slice(0,10);
      const [receipt,duplicate] = byDate.get(date) ?? [];
      if (!receipt || duplicate || receipt.currency !== 'USD' || !isOpenRouterLedgerAmount(receipt.amount,receipt.observedAt)) {
        return {state:'unavailable'};
      }
      selected.push(receipt);
    }
  }

  const days = await readOpenRouterUnitCostDays(db,connectionId,now,{receipts:selected});
  if (days.length !== selected.length) return {state:'unavailable'};
  const prior = sumOpenRouterUnitCostDays(days.slice(0,previousDays));
  const latest = sumOpenRouterUnitCostDays(days.slice(previousDays));
  if (!prior || !latest) return {state:'unavailable'};

  const amounts = selected.map(({amount})=>parseDecimal(amount));
  if (amounts.some(({coefficient})=>coefficient < 0n)) return {state:'adjustment'};
  const costScale = Math.max(...amounts.map(({scale})=>scale));
  const ratioScale = Math.min(36,Math.max(18,costScale));
  const dollars = 10n ** BigInt(costScale);
  function costCoefficient(amount:string) {
    const {coefficient,scale} = parseDecimal(amount);
    return coefficient * 10n ** BigInt(costScale - scale);
  }
  const priorCost = costCoefficient(prior.total);
  const currentCost = costCoefficient(latest.total);
  const delta = subtractDecimal(latest.total,prior.total);

  function unit(previousQuantity:string|null,currentQuantity:string|null,unitsPerRate:bigint): OpenRouterSpendUnitDrivers {
    if (previousQuantity === null || currentQuantity === null) return {state:'missing_quantity'};
    if (previousQuantity === '0' || currentQuantity === '0') {
      return {state:'zero_quantity',previousQuantity,currentQuantity};
    }
    const priorCount = BigInt(previousQuantity);
    const currentCount = BigInt(currentQuantity);
    const priorDenominator = priorCount * dollars;
    const previousUnitCost = roundedRatio(priorCost * unitsPerRate,priorDenominator,ratioScale);
    const currentUnitCost = roundedRatio(currentCost * unitsPerRate,currentCount * dollars,ratioScale);
    const volumeEffect = roundedRatio((currentCount-priorCount) * priorCost,priorDenominator,ratioScale);
    const unitCostEffect = roundedRatio(currentCost * priorCount - priorCost * currentCount,priorDenominator,ratioScale);
    return {state:'ready',previousQuantity,currentQuantity,previousUnitCost,currentUnitCost,volumeEffect,unitCostEffect,
      residual:subtractDecimal(delta,addDecimal(volumeEffect,unitCostEffect))};
  }

  return {state:'ready',requests:unit(prior.requests,latest.requests,1n),tokens:unit(prior.tokens,latest.tokens,1000n)};
}
