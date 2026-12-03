import { fail } from '@sveltejs/kit';
import type { Actions,PageServerLoad } from './$types';
import { readForm } from '$lib/server/forms';
import { isDisplayCurrency } from '$lib/server/fx';
import { compareWhatIfMonthlyCosts,maximumWhatIfTiers,type WhatIfCase } from '../../../../../../../packages/pricing/src/what-if.ts';

const units = ['requests','tokens','hours','gigabytes','units'] as const;
const caseFields = ['quantity','freeUnits','includedUnits','minimumUsageCharge','fixedFee','price'] as const;
const laterTiers = maximumWhatIfTiers-1;

function readCase(form?: FormData,prefix='') {
  const field = (name:string) => {
    const value=form?.get(prefix+name);
    return typeof value==='string' ? value.trim() : '';
  };
  return {
    quantity:field('quantity'),
    freeUnits:field('freeUnits') || '0',
    includedUnits:field('includedUnits') || '0',
    minimumUsageCharge:field('minimumUsageCharge') || '0',
    fixedFee:field('fixedFee') || '0',
    price:field('price'),
    tiers:Array.from({length:laterTiers},(_,index)=>({
      through:field('through'+index),
      nextPrice:field('nextPrice'+index)
    }))
  };
}

function plan({price,tiers:entries,...input}:ReturnType<typeof readCase>,decimal:(value:string)=>string):WhatIfCase {
  const tiers:WhatIfCase['tiers'][number][] = [];
  let lastPrice = price;
  let blank = false;
  for (const {through,nextPrice} of entries) {
    if (!through && !nextPrice) {
      blank=true;
      continue;
    }
    if (blank || !through || !nextPrice) throw new RangeError('invalid_what_if_tiers');
    tiers.push({through:decimal(through),price:decimal(lastPrice)});
    lastPrice=nextPrice;
  }
  tiers.push({through:null,price:decimal(lastPrice)});
  return {quantity:decimal(input.quantity),freeUnits:decimal(input.freeUnits),includedUnits:decimal(input.includedUnits),
    minimumUsageCharge:decimal(input.minimumUsageCharge),fixedFee:decimal(input.fixedFee),tiers};
}

export const load:PageServerLoad = ({locals}) => ({
  units,caseFields,input:{currency:locals.settings.displayCurrency,unit:'units',baseline:readCase(),scenario:readCase()}
});

export const actions:Actions = {
  default: async ({locals,request}) => {
    const fields=await readForm(request,locals.locale,16*1024);
    const currency=String(fields.get('currency') ?? '').trim().toUpperCase();
    const unit=String(fields.get('unit') ?? '');
    const input={currency,unit,baseline:readCase(fields,'baseline_'),scenario:readCase(fields,'scenario_')};
    if (!isDisplayCurrency(currency) || !units.some(value=>value===unit)) return fail(400,{input,invalid:true as const});
    const separator=new Intl.NumberFormat(locals.locale).formatToParts(1.1).find(part=>part.type==='decimal')?.value ?? '.';
    const decimal=(value:string)=>value.replaceAll(separator,'.');
    try {
      return {input,report:compareWhatIfMonthlyCosts(plan(input.baseline,decimal),plan(input.scenario,decimal))};
    } catch (cause) {
      if (!(cause instanceof RangeError)) throw cause;
      return fail(400,{input,invalid:true as const});
    }
  }
};
