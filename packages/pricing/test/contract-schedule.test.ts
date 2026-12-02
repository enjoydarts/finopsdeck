import assert from 'node:assert/strict';
import test from 'node:test';
import {
  contractAmounts, contractRenewals, isContractDate, nextContractRenewal, type ContractSchedule, type ContractTerms
} from '../src/contract-schedule.ts';

const monthly: ContractSchedule = {
  startsOn: '2023-12-01', firstRenewalOn: '2024-01-31', endsOn: null, cadence: 'monthly'
};
const terms: ContractTerms = { amount: '120.00', currency: 'USD', taxTreatment: 'excluded', taxAmount: '12.24' };

test('monthly renewals keep the original day through short months, beginning at the first renewal', () => {
  assert.deepEqual(contractRenewals(monthly, '2023-12-01', '2024-05-31'),
    ['2024-01-31', '2024-02-29', '2024-03-31', '2024-04-30']);
  assert.equal(nextContractRenewal(monthly, '2024-02-29'), '2024-02-29');
  assert.equal(nextContractRenewal(monthly, '2024-04-01'), '2024-04-30');
  assert.equal(nextContractRenewal(monthly, '1900-01-01'), '2024-01-31');
});

test('an annual leap-day renewal returns to leap day and excludes the contract end', () => {
  const annual: ContractSchedule = {
    cadence: 'yearly', startsOn: '2024-02-29', firstRenewalOn: '2024-02-29', endsOn: '2029-02-28'
  };
  assert.deepEqual(contractRenewals(annual, '2024-02-29', '2025-03-01'), ['2024-02-29', '2025-02-28']);
  assert.equal(nextContractRenewal(annual, '2027-03-01'), '2028-02-29');
  assert.equal(nextContractRenewal(annual, '2028-03-01'), null);
  assert.equal(nextContractRenewal({...monthly, endsOn: '2024-01-15'}, '2023-12-01'), null);
  assert.equal(nextContractRenewal({...annual, endsOn: null}, '9999-12-31'), null);
});

test('report dates require actual Gregorian calendar days in the supported year range', () => {
  for (const value of ['1900-01-01', '2000-02-29', '9999-12-31']) assert.ok(isContractDate(value));
  for (const value of ['1899-12-31', '1900-02-29', '2024-04-31', '2024-1-01', '2024-01-01T00:00Z', '', null]) {
    assert.equal(isContractDate(value), false);
  }
});

test('invalid schedules and invalid reporting windows fail explicitly', () => {
  for (const override of [{ startsOn: '2024-02-01' }, { endsOn: monthly.startsOn }, { endsOn: 'bad' },
    { cadence: 'weekly' }, { firstRenewalOn: '2024-02-31' }]) {
    assert.throws(() => nextContractRenewal({...monthly, ...override} as ContractSchedule, '2024-01-01'), RangeError);
  }
  for (const end of ['2023-12-31', '2024-01-01', 'bad', '2025-01-02']) {
    assert.throws(() => contractRenewals(monthly, '2024-01-01', end), RangeError);
  }
  assert.throws(() => nextContractRenewal(monthly, '2024-01-00'), RangeError);
});

test('tax-exclusive annual quotes preserve the original amount and annualize gross only once', () => {
  assert.deepEqual(contractAmounts(terms, 'yearly'), {
    quoted: { amount: '120.00', currency: 'USD' }, payable: { amount: '132.24', currency: 'USD' },
    monthlyEquivalent: { amount: '11.02', currency: 'USD' }
  });
});

test('included and exempt terms preserve the quoted charge while unknown totals stay unknown', () => {
  for (const taxTreatment of ['included', 'exempt'] as const) {
    const result = contractAmounts({...terms, taxTreatment}, 'monthly');
    assert.deepEqual(result.payable, result.quoted);
    assert.deepEqual(result.monthlyEquivalent, result.quoted);
  }
  for (const taxTreatment of ['excluded', 'unknown'] as const) {
    const result = contractAmounts({...terms, amount: '1', taxTreatment, taxAmount: null}, 'yearly');
    assert.equal(result.payable, null);
    assert.deepEqual(result.monthlyEquivalent, { amount: '0.083333333333333333', currency: 'USD' });
  }
  assert.equal(contractAmounts({...terms, taxTreatment: 'unknown'}, 'monthly').payable, null);
});

test('explicit zero is payable and tiny terminating annual ratios retain their exact value', () => {
  assert.deepEqual(contractAmounts({...terms, amount: '0', taxAmount: '0'}, 'yearly').payable, {amount:'0', currency:'USD'});
  assert.equal(contractAmounts({...terms, amount: '0.00000000000000000003', taxAmount: '0'}, 'yearly')
    .monthlyEquivalent.amount, '0.0000000000000000000025');
});
