import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calculateWhatIfMonthlyCost, compareWhatIfMonthlyCosts, type WhatIfCase } from '../src/what-if.ts';

const base:WhatIfCase = {
  quantity:'133.75',freeUnits:'10',includedUnits:'20',minimumUsageCharge:'12',fixedFee:'4',
  tiers:[{through:'100',price:'0.1'},{through:null,price:'0.2'}]
};

test('What-if charges only excess units and applies the usage floor before the fixed fee',()=>{
  assert.deepEqual(calculateWhatIfMonthlyCost(base),{
    meteredUnits:'103.75',usageCharge:'10.75',minimumAdjustment:'1.25',fixedFee:'4',total:'16',
    tierCharges:[{units:'100',charge:'10'},{units:'3.75',charge:'0.75'}]
  });
  const report=compareWhatIfMonthlyCosts(base,{...base,quantity:'130',minimumUsageCharge:'0',fixedFee:'2'});
  assert.equal(report.scenario.total,'12');
  assert.equal(report.delta,'-4');
});

test('What-if preserves explicit zeros, exact large counts and variable minimums',()=>{
  assert.deepEqual(calculateWhatIfMonthlyCost({...base,quantity:'5',tiers:[{through:null,price:'0'}]}),{
    meteredUnits:'0',usageCharge:'0',minimumAdjustment:'12',fixedFee:'4',total:'16',
    tierCharges:[{units:'0',charge:'0'}]
  });
  assert.equal(calculateWhatIfMonthlyCost({
    quantity:'9007199254740993',freeUnits:'0',includedUnits:'0',minimumUsageCharge:'0',fixedFee:'0',
    tiers:[{through:null,price:'0.000000000000000001'}]
  }).total,'0.009007199254740993');
});

test('What-if rejects unsupported rates, tier gaps and out-of-order thresholds',()=>{
  for (const tiers of [
    [],
    [{through:'100',price:'0.1'}],
    [{through:null,price:'0.1'},{through:null,price:'0.2'}],
    [{through:'100',price:'0.1'},{through:'100',price:'0.2'},{through:null,price:'0.3'}],
    [{through:'0',price:'0.1'},{through:null,price:'0.2'}],
    [{through:null,price:'-0.2'}],
    [{through:null,price:'1e-9'}]
  ]) assert.throws(()=>calculateWhatIfMonthlyCost({...base,tiers}),RangeError);
  assert.throws(()=>calculateWhatIfMonthlyCost({...base,quantity:'1.2345678901234567890'}),RangeError);
  assert.throws(()=>calculateWhatIfMonthlyCost({...base,fixedFee:''}),RangeError);
});
