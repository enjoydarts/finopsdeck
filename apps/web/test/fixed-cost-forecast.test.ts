import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ContractLink, FixedContract } from '../src/lib/server/contracts.ts';
import * as forecast from '../src/lib/server/fixed-cost-forecast.ts';

const periodStart = '2028-02-01';
const periodEnd = '2028-03-01';
const money = (amount: string, currency = 'USD') => ({ amount, currency });

function contract(id: string, options: Partial<FixedContract> = {}): FixedContract {
  return {
    id, revision: 1, archivedAt: null, name: id, billingMode: 'connection', connectionId: 'payer',
    projectId: 'project', url: 'https://example.com/contracts/example', cadence: 'monthly',
    startsOn: '2028-01-31', endsOn: null, firstRenewalOn: '2028-01-31', amount: '10',
    currency: 'USD', taxTreatment: 'exempt', taxAmount: null, ...options
  };
}

function link(id: string, options: Partial<ContractLink> = {}): ContractLink {
  return {
    id: 'link-' + id, contractId: id, contractName: id, projectId: 'project', connectionId: 'payer',
    renewalOn: '2028-02-29', status: 'paid',
    sourceRecordKey: 'key-' + id, metricId: 'provider.invoice', amount: '10', currency: 'USD',
    sourceType: 'provider_api', observedAt: '2028-02-29T00:01:00.000Z', ...options
  };
}

const variable = {
  connectionId: 'payer', currency: 'USD', forecast: money('100.25'),
  scenarioRange: { low: money('87'), high: money('125') }
};

test('charges each contract once and distinguishes billed costs from planned payments in the UTC month', () => {
  const data = forecast.summarizeFixedCosts([
    contract('monthly'), contract('annual', {
      cadence: 'yearly', firstRenewalOn: '2028-02-02', amount: '120', taxTreatment: 'excluded', taxAmount: '12'
    }),
    contract('next-month', { firstRenewalOn: '2028-03-01' })
  ], [link('monthly')], periodStart, periodEnd);
  assert.deepEqual(data.rows.map(row => [row.contractId, row.renewalOn, row.state, row.payable, row.billed]),
    [['annual', '2028-02-02', 'scheduled', money('132'), null], ['monthly', '2028-02-29', 'billed', money('10'), money('10')]]);
  assert.equal(Object.hasOwn(data.rows[0]!, 'url'), false);
  assert.deepEqual(data.totals, [{ currency: 'USD', billed: money('10'), scheduled: money('132'), unresolved: 0 }]);
  assert.deepEqual(forecast.addFixedCosts(variable, data), {
    billed: money('10'), scheduled: money('132'), unresolved: 0, monthEndTotal: money('242.25'),
    scenarioRange: { low: money('229'), high: money('267') }
  });
});

test('keeps originally linked bills after archive, uses original currency, and isolates connections and manual-only contracts', () => {
  const data = forecast.summarizeFixedCosts([
    contract('other', { connectionId: 'other' }),
    contract('euro', { currency: 'EUR' }),
    contract('manual', { billingMode: 'manual', connectionId: null, amount: '16' })
  ], [link('archived', { status: 'paid' })], periodStart, periodEnd);
  assert.deepEqual(data.rows.map(row => [row.contractId,row.state]), [
    ['archived','billed'], ['euro','scheduled'], ['manual','scheduled'], ['other','scheduled']]);
  assert.deepEqual(forecast.addFixedCosts(variable, data)?.monthEndTotal, money('110.25'));
  assert.deepEqual(data.totals.map(total => [total.currency,total.scheduled.amount]), [['EUR','10'],['USD','26']]);
});

test('withholds a combined projection for revised charges, incomplete tax or truncated results', () => {
  const data = forecast.summarizeFixedCosts([
    contract('missing-tax', { taxTreatment: 'excluded' }),
    contract('correction'),
    contract('payer-gone', { connectionId: null }),
    contract('mismatch')
  ], [link('correction', { status: 'changed' }),link('mismatch', { amount: '10.01' })], periodStart, periodEnd);
  assert.deepEqual(data.rows.map(row => [row.contractId,row.state]), [
    ['correction','review'], ['mismatch','review'], ['missing-tax','unknown_tax'], ['payer-gone','payer_missing']]);
  assert.equal(forecast.addFixedCosts(variable,data)?.monthEndTotal,null);
  assert.equal(forecast.addFixedCosts(variable,data)?.unresolved,3);
  assert.equal(forecast.addFixedCosts(variable,{...data,truncated:true,rows:[]})?.monthEndTotal,null);
  assert.equal(forecast.addFixedCosts(variable,{...data,truncated:true,rows:[]})?.unresolved,null);
});

test('does not create a combined total without a variable forecast or introduce unrelated fee scopes', () => {
  const data = forecast.summarizeFixedCosts([contract('monthly')],[],periodStart,periodEnd);
  assert.equal(forecast.addFixedCosts({...variable, connectionId:'other'}, data),null);
  assert.equal(forecast.addFixedCosts({...variable, forecast:null, scenarioRange:null}, data)?.monthEndTotal,null);
  assert.deepEqual(forecast.addFixedCosts({...variable, forecast:null, scenarioRange:null}, data)?.scheduled,money('10'));
});
