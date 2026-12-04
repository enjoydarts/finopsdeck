import type { CostChangeWindows } from '../../../../../packages/pricing/src/cost-changes.ts';
import { formatDecimal, parseDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { DailyCostReading } from './daily-cost-evidence.ts';
import { validGitHubCostAmount } from './github-cost-coverage.ts';
import { loadGitHubSkuCostReceipts, type GitHubSkuEvidenceRow } from './github-cost-product-receipts.ts';
import { historyDate } from './history.ts';

export interface GitHubSpendDriverItem {
  product:string; sku:string; unit:string;
  previous:string; current:string; delta:string;
  volumeEffect:string|null; rateEffect:string|null; discountEffect:string|null; residual:string;
  previousQuantity:string|null; currentQuantity:string|null; previousRate:string|null; currentRate:string|null;
}
export type GitHubSpendDrivers =
  | {state:'unavailable'|'too_many'}
  | {state:'ready';volumeEffect:string|null;rateEffect:string|null;discountEffect:string|null;residual:string;
      skuCount:number;items:GitHubSpendDriverItem[];more:boolean};

const dayMilliseconds = 86_400_000;
const maximumDays = 62;
const maximumDailySkus = 128;
const maximumSkus = 512;
const displayLimit = 12;

// Each canonical receipt field is at most 228 characters. Using this common scale
// lets products and sums exceed the decimal parser's input length without rounding.
const inputScale = 228;
const multiplier = 10n ** BigInt(inputScale);
const scaleMultipliers = new Map([[0,multiplier]]);
function scaled(value:string|null): bigint|null {
  if (!validGitHubCostAmount(value)) return null;
  const {coefficient,scale} = parseDecimal(value);
  let factor = scaleMultipliers.get(scale);
  if (factor === undefined) {
    factor = 10n ** BigInt(inputScale - scale);
    scaleMultipliers.set(scale,factor);
  }
  return coefficient * factor;
}
const display = (value:bigint|null,scale = inputScale) => value === null ? null : formatDecimal(value,scale);

type Side = {net:bigint;discount:bigint|null;quantity:bigint|null;rate:bigint|null};
type Sku = Pick<GitHubSpendDriverItem,'product'|'sku'|'unit'> & {previous:Side|null;current:Side|null};

function accumulate(prior:Side|null,row:GitHubSkuEvidenceRow,net:bigint): Side {
  const gross = scaled(row.gross), discount = scaled(row.discount);
  const moneyMatches = gross !== null && discount !== null && discount >= 0n && net >= 0n && gross - discount === net;
  const quantity = scaled(row.quantity), rate = scaled(row.rate);
  const usageMatches = moneyMatches && rate !== null && rate >= 0n && quantity !== null && quantity >= 0n &&
    quantity * rate === gross * multiplier;
  return {
    net:(prior?.net ?? 0n) + net,
    discount:moneyMatches && prior?.discount !== null ? (prior?.discount ?? 0n) + discount : null,
    quantity:usageMatches && prior?.quantity !== null ? (prior?.quantity ?? 0n) + quantity : null,
    rate:usageMatches && (prior === null || prior.rate === rate) ? rate : null
  };
}

function effects({previous,current}:Sku) {
  const delta = (current?.net ?? 0n) - (previous?.net ?? 0n);
  // An absent SKU in a complete period contributes no spend or discount, but supplies no quantity or price.
  const discount = previous?.discount !== null && current?.discount !== null
    ? (previous?.discount ?? 0n) - (current?.discount ?? 0n) : null;
  let volume:bigint|null = null, rate:bigint|null = null;
  if (previous && current && previous.rate !== null && current.rate !== null &&
      previous.quantity !== null && current.quantity !== null) {
    volume = (current.quantity - previous.quantity) * previous.rate;
    rate = (current.rate - previous.rate) * current.quantity;
  }
  const residual = (delta - (discount ?? 0n)) * multiplier - (volume ?? 0n) - (rate ?? 0n);
  return {delta,volume,rate,discount,residual};
}

const magnitude = (value:bigint) => value < 0n ? -value : value;
const alphabetical = (left:string,right:string) => left < right ? -1 : left > right ? 1 : 0;
const sumAvailable = (sum:bigint|null,value:bigint|null) => value === null ? sum : (sum ?? 0n) + value;

export function computeGitHubSpendDrivers(amounts:readonly string[],days:readonly (readonly GitHubSkuEvidenceRow[])[],
  previousDays:number): GitHubSpendDrivers {
  if (days.length > maximumDays || amounts.length > maximumDays) return {state:'too_many'};
  if (days.length !== amounts.length || !Number.isInteger(previousDays) || previousDays < 1 || previousDays >= days.length) {
    return {state:'unavailable'};
  }

  const skus = new Map<string,Sku>();
  for (const [position,rows] of days.entries()) {
    if (rows.length > maximumDailySkus) return {state:'too_many'};
    if (!rows.length) return {state:'unavailable'};
    const side = position < previousDays ? 'previous' : 'current';
    const seen = new Set<string>();
    let netTotal = 0n;
    for (const row of rows) {
      const {product,sku,unit} = row;
      const key = JSON.stringify([product,sku,unit]);
      const net = scaled(row.net);
      if (net === null || seen.has(key)) return {state:'unavailable'};
      seen.add(key);
      const item = skus.get(key) ?? {product,sku,unit,previous:null,current:null};
      item[side] = accumulate(item[side],row,net);
      skus.set(key,item);
      if (skus.size > maximumSkus) return {state:'too_many'};
      netTotal += net;
    }
    if (netTotal !== scaled(amounts[position]!)) return {state:'unavailable'};
  }

  let volume:bigint|null = null, rate:bigint|null = null, discount:bigint|null = null, residual = 0n;
  const ranked = [...skus.values()].map(sku => {
    const effect = effects(sku);
    volume = sumAvailable(volume,effect.volume);
    rate = sumAvailable(rate,effect.rate);
    discount = sumAvailable(discount,effect.discount);
    residual += effect.residual;
    return {sku,effect,magnitude:magnitude(effect.delta)};
  }).sort((a,b) => {
    if (a.magnitude !== b.magnitude) return a.magnitude > b.magnitude ? -1 : 1;
    return alphabetical(a.sku.product,b.sku.product) || alphabetical(a.sku.sku,b.sku.sku) || alphabetical(a.sku.unit,b.sku.unit);
  });

  const items = ranked.slice(0,displayLimit).map(({sku,effect}) => ({
    product:sku.product,sku:sku.sku,unit:sku.unit,
    previous:formatDecimal(sku.previous?.net ?? 0n,inputScale),current:formatDecimal(sku.current?.net ?? 0n,inputScale),
    delta:formatDecimal(effect.delta,inputScale),volumeEffect:display(effect.volume,2 * inputScale),
    rateEffect:display(effect.rate,2 * inputScale),discountEffect:display(effect.discount),
    residual:formatDecimal(effect.residual,2 * inputScale),
    previousQuantity:display(sku.previous?.quantity ?? null),currentQuantity:display(sku.current?.quantity ?? null),
    previousRate:display(sku.previous?.rate ?? null),currentRate:display(sku.current?.rate ?? null)
  }));
  return {state:'ready',volumeEffect:display(volume,2 * inputScale),rateEffect:display(rate,2 * inputScale),
    discountEffect:display(discount),residual:formatDecimal(residual,2 * inputScale),items,skuCount:skus.size,more:skus.size > displayLimit};
}

function validInstant(value:string) {
  return Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

export async function loadGitHubSpendDrivers(db:D1Database,connectionId:string,windows:CostChangeWindows,
  receipts:readonly DailyCostReading[],observedThrough:string): Promise<GitHubSpendDrivers> {
  if (receipts.length > maximumDays) return {state:'too_many'};
  const {previous,current} = windows;
  if (![previous.start,previous.end,current.start,current.end].every(historyDate) ||
      previous.start >= previous.end || current.start >= current.end || previous.end > current.start ||
      !validInstant(observedThrough) || Date.parse(current.end) > Date.parse(observedThrough)) return {state:'unavailable'};

  const daysIn = ({start,end}:CostChangeWindows['previous']) => (Date.parse(end) - Date.parse(start)) / dayMilliseconds;
  const previousDays = daysIn(previous);
  const expected = previousDays + daysIn(current);
  if (expected > maximumDays) return {state:'too_many'};
  if (expected !== receipts.length) return {state:'unavailable'};
  let position = 0;
  for (const window of [previous,current]) {
    const end = Date.parse(window.end);
    for (let time = Date.parse(window.start); time < end; time += dayMilliseconds) {
      const row = receipts[position++]!;
      const start = new Date(time).toISOString();
      if (row.date !== start.slice(0,10) || row.chargeStart !== start || row.chargeEnd !== new Date(time + dayMilliseconds).toISOString() ||
          row.currency !== 'USD' || !validGitHubCostAmount(row.amount) || !validInstant(row.observedAt) ||
          row.observedAt < row.chargeEnd || row.observedAt > observedThrough) return {state:'unavailable'};
    }
  }
  const days = await loadGitHubSkuCostReceipts(db,connectionId,receipts,observedThrough);
  if (days === 'too_many') return {state:'too_many'};
  return days === null ? {state:'unavailable'} : computeGitHubSpendDrivers(receipts.map(row=>row.amount),days,previousDays);
}
