import { addDecimal, multiplyDecimal, subtractDecimal } from './decimal.ts';

export const whatIfNumber = /^(?:0|[1-9]\d{0,29})(?:\.\d{1,18})?$/;
export const maximumWhatIfTiers = 4;

export interface WhatIfCase {
  quantity:string;
  freeUnits:string;
  includedUnits:string;
  minimumUsageCharge:string;
  fixedFee:string;
  /** Cumulative metered unit boundaries. The last tier is open ended. */
  tiers:readonly {through:string|null;price:string}[];
}

function amount(value:string) {
  if (!whatIfNumber.test(value)) throw new RangeError('invalid_what_if_amount');
  return addDecimal(value,'0');
}

function clampZero(value:string) {
  return value.startsWith('-') ? '0' : value;
}

export function calculateWhatIfMonthlyCost(input:WhatIfCase) {
  const fixedFee = amount(input.fixedFee);
  const minimum = amount(input.minimumUsageCharge);
  const allowance = addDecimal(amount(input.freeUnits),amount(input.includedUnits));
  const meteredUnits = clampZero(subtractDecimal(amount(input.quantity),allowance));
  if (!input.tiers.length || input.tiers.length>maximumWhatIfTiers) throw new RangeError('invalid_what_if_tiers');
  let priorThrough = '0';
  let remaining = meteredUnits;
  let usageCharge = '0';
  const tierCharges = input.tiers.map(({through,price},index)=>{
    if ((index===input.tiers.length-1)!==(through===null)) throw new RangeError('invalid_what_if_tiers');
    let units = remaining;
    if (through!==null) {
      const upper = amount(through);
      const capacity = subtractDecimal(upper,priorThrough);
      if (capacity==='0' || capacity.startsWith('-')) throw new RangeError('invalid_what_if_tiers');
      if (!subtractDecimal(remaining,capacity).startsWith('-')) units=capacity;
      priorThrough=upper;
    }
    remaining=subtractDecimal(remaining,units);
    const charge=multiplyDecimal(units,amount(price));
    usageCharge=addDecimal(usageCharge,charge);
    return {units,charge};
  });
  const minimumAdjustment=clampZero(subtractDecimal(minimum,usageCharge));
  return {meteredUnits,usageCharge,minimumAdjustment,fixedFee,
    total:addDecimal(addDecimal(usageCharge,minimumAdjustment),fixedFee),tierCharges};
}

export function compareWhatIfMonthlyCosts(current:WhatIfCase,changed:WhatIfCase) {
  const baseline=calculateWhatIfMonthlyCost(current);
  const scenario=calculateWhatIfMonthlyCost(changed);
  return {baseline,scenario,delta:subtractDecimal(scenario.total,baseline.total)};
}
