import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectCloudflareWorkersAllowance } from '../src/lib/server/allowance-forecasts.ts';

const at = (day: number) => '2028-03-' + String(day).padStart(2, '0') + 'T00:00:00.000Z';
const observedAt = '2028-03-12T17:00:00.000Z';
const now = Date.parse(observedAt) + 1_000;
const account = {
  connectionId: 'workers', connectionLabel: 'Workers account', connectionStatus: 'connected',
  providerId: 'cloudflare', scopeId: 'account', scopeLabel: null,
  metricId: 'cloudflare.workers_standard_metered_requests', unit: 'requests',
  sourceRef: 'https://developers.cloudflare.com/api/resources/billing/subresources/usage/methods/get_account_usage_v1/',
  used: '9600000', limit: '10000000', observedAt, windowStart: '2028-02-14T00:00:00.000Z', resetAt: at(15), usdPrices: 1,
  history: JSON.stringify([[at(12),'9600000'],[at(11),'8600000'],[at(10),'7600000'],[at(9),'6600000']])
} as const;
const priceSource = 'https://developers.cloudflare.com/workers/platform/pricing/';

test('Workers requests project from the closed usage day to the subscription reset', () => {
  const report = projectCloudflareWorkersAllowance(account, now);
  assert.equal(report.reason, 'projected');
  assert.equal(report.observedAt, observedAt);
  assert.equal(report.usageThrough, at(12));
  assert.equal(report.sampleStart, at(9));
  assert.equal(report.observedDays, 3);
  assert.equal(report.resetAt, at(15));
  assert.equal(report.dailyUsage, '1000000');
  assert.equal(report.projectedLimitAt, '2028-03-12T09:36:00.000Z');
  assert.deepEqual(report.scenarioRange, {earliestAt:report.projectedLimitAt,latestAt:report.projectedLimitAt});
  assert.deepEqual(report.backtest, {meanAbsoluteError:'0',scoredDays:1});
  assert.deepEqual(report.projectedOverageCost, {
    amount:'0.78',currency:'USD',unitPrice:'0.0000003',priceSource
  });
  assert.equal(projectCloudflareWorkersAllowance({...account,usdPrices:0},now).projectedOverageCost,null);
});

test('Workers CPU uses exact fractional milliseconds in usage, limit time and list-rate overage', () => {
  const report = projectCloudflareWorkersAllowance({
    ...account, metricId:'cloudflare.workers_standard_metered_cpu_ms', unit:'ms', used:'29999999.75', limit:'30000000',
    history:JSON.stringify([[at(12),'29999999.75'],[at(11),'29999999.25'],
      [at(10),'29999998.75'],[at(9),'29999998.25']])
  },now);
  assert.equal(report.dailyUsage,'0.5');
  assert.equal(report.projectedLimitAt,'2028-03-12T12:00:00.000Z');
  assert.deepEqual(report.projectedOverageCost,{amount:'0.000000025',currency:'USD',unitPrice:'0.00000002',priceSource});
});

test('Workers CPU retains terminating precision below eighteen fractional digits', () => {
  const used = '30000000.' + '0'.repeat(19) + '3';
  const report = projectCloudflareWorkersAllowance({
    ...account, metricId:'cloudflare.workers_standard_metered_cpu_ms', unit:'ms', used, limit:'30000000',
    history:JSON.stringify([[at(12),used],[at(11),'30000000.' + '0'.repeat(19) + '2'],
      [at(10),'30000000.' + '0'.repeat(19) + '1'],[at(9),'30000000']])
  },now);
  assert.equal(report.reason,'at_limit');
  assert.equal(report.dailyUsage,'0.' + '0'.repeat(19) + '1');
  assert.equal(report.projectedOverageCost?.amount,'0.' + '0'.repeat(26) + '12');
});

test('a Workers receipt across UTC midnight preserves the measured cutoff and projection origin', () => {
  const receipt = '2028-03-13T00:00:05.000Z';
  const report = projectCloudflareWorkersAllowance({...account,observedAt:receipt},Date.parse(receipt));
  assert.equal(report.observedAt,receipt);
  assert.equal(report.usageThrough,at(12));
  assert.equal(report.projectedLimitAt,'2028-03-12T09:36:00.000Z');
  assert.equal(report.projectedOverageCost?.amount,'0.78');
  const delayed = '2028-03-14T00:00:05.000Z';
  const olderCoverage = projectCloudflareWorkersAllowance({...account,observedAt:delayed},Date.parse(delayed));
  assert.equal(olderCoverage.reason,'insufficient_history');
  assert.equal(olderCoverage.usageThrough,undefined);
});

test('Workers forecasts preserve variable-rate scenarios and retrospective error', () => {
  const report = projectCloudflareWorkersAllowance({...account,
    history:JSON.stringify([[at(12),'9600000'],[at(11),'8200000'],[at(10),'6600000'],[at(9),'6000000']])
  },now);
  assert.equal(report.dailyUsage,'1200000');
  assert.deepEqual(report.scenarioRange,{earliestAt:'2028-03-12T06:00:00.000Z',latestAt:'2028-03-12T16:00:00.000Z'});
  assert.deepEqual(report.backtest,{meanAbsoluteError:'300000',scoredDays:1});
  assert.equal(report.projectedOverageCost?.amount,'0.96');
});

test('Workers forecasts withhold conclusions after stale, gapped, adjusted or mismatched evidence', () => {
  for (const candidate of [
    {...account,history:'[]'},
    {...account,used:'9600001'},
    {...account,history:JSON.stringify([[at(12),'9600000'],[at(11),'8600000'],[at(9),'7600000'],[at(8),'6600000']])},
    {...account,history:JSON.stringify([[at(12),'9600000'],[at(11),'8600000'],[at(10),'9000000'],[at(9),'6600000']])}
  ]) {
    const report = projectCloudflareWorkersAllowance(candidate,now);
    assert.equal(report.reason,'insufficient_history');
    assert.equal(report.projectedLimitAt,null);
    assert.equal(report.projectedOverageCost,null);
  }
  for (const candidate of [account,{...account,connectionStatus:'paused'}]) {
    assert.equal(projectCloudflareWorkersAllowance(candidate,now + 7_200_000).reason,'stale');
  }
  assert.equal(projectCloudflareWorkersAllowance(account,Date.parse(at(15))).projectedOverageCost,null);
});

test('Workers forecasts distinguish exact reset, observed zero, already used allowance and missing USD pricing', () => {
  const atReset = projectCloudflareWorkersAllowance({
    ...account, used:'7000000', history:JSON.stringify([[at(12),'7000000'],[at(11),'6000000'],[at(10),'5000000'],[at(9),'4000000']])
  },now);
  assert.equal(atReset.reason,'below_limit');
  assert.equal(atReset.projectedLimitAt,null);
  assert.equal(atReset.projectedOverageCost?.amount,'0');
  const noUsage = projectCloudflareWorkersAllowance({
    ...account, used:'0', history:JSON.stringify([12,11,10,9].map(day=>[at(day),'0']))
  },now);
  assert.equal(noUsage.reason,'no_usage');
  assert.equal(noUsage.projectedOverageCost?.amount,'0');
  const atLimit = projectCloudflareWorkersAllowance({
    ...account, used:'11000000',
    history:JSON.stringify([[at(12),'11000000'],[at(11),'10000000'],[at(10),'9000000'],[at(9),'8000000']])
  },now);
  assert.equal(atLimit.reason,'at_limit');
  assert.equal(atLimit.projectedLimitAt,null);
  assert.equal(atLimit.projectedOverageCost?.amount,'1.2');
});

test('D1 and KV operations use their native units and exact published rates per operation',()=>{
  const cases = [
    ['cloudflare.d1_metered_rows_read','rows','25000000000','0.000000001','d1'],
    ['cloudflare.d1_metered_rows_written','rows','50000000','0.000001','d1'],
    ['cloudflare.kv_metered_keys_read','count','10000000','0.0000005','kv'],
    ['cloudflare.kv_metered_keys_written','count','1000000','0.000005','kv'],
    ['cloudflare.kv_metered_keys_deleted','count','1000000','0.000005','kv'],
    ['cloudflare.kv_metered_list_requests','requests','1000000','0.000005','kv']
  ] as const;
  for (const [metricId,unit,limit,price,product] of cases) {
    const amount=BigInt(limit)-2n;
    const usage={...account,metricId,unit,limit,used:String(amount),history:JSON.stringify(
      [12,11,10,9].map((day,index)=>[at(day),String(amount-BigInt(index))])
    )};
    const report=projectCloudflareWorkersAllowance(usage,now);
    assert.equal(report.dailyUsage,'1');
    assert.equal(report.projectedLimitAt,at(14));
    assert.deepEqual(report.projectedOverageCost,{
      amount:price,currency:'USD',unitPrice:price,priceSource:`https://developers.cloudflare.com/${product}/platform/pricing/`
    },metricId);
    assert.equal(projectCloudflareWorkersAllowance({...usage,usdPrices:0},now).projectedOverageCost,null);
  }
});
