import assert from 'node:assert/strict'
import test from 'node:test'
import type {ProviderObservation} from '../../plugin-sdk/src/types.ts'
import {discoverConnectionCapabilities,findProviderContract} from '../src/provider-contract.ts'
import {mapProviderQuotaWindows} from '../src/quota-mapping.ts'

const used: ProviderObservation = {
  metricId:'posthog.native_product_usage',kind:'gauge',unit:'rows',value:'0',resourceId:'product/warehouse/addon/imports',
  observedAt:'2026-11-30T09:30:00.000Z',periodStart:'2026-04-08T00:00:00.000Z',periodEnd:'2027-04-08T00:00:00.000Z',
  reportedDate:'2026-11-28',source:'api',quality:'actual',coverage:'resource',completeness:'complete'
}
const limit: ProviderObservation = {...used,metricId:'posthog.native_product_usage_limit',kind:'limit',value:'0',quotaLimitKind:'finite'}
const spendLimit: ProviderObservation = {
  ...limit,metricId:'posthog.product_spend_limit',unit:'money',currency:'USD',value:'50',resourceId:'product/warehouse'
}
const spend: ProviderObservation = {...spendLimit,metricId:'posthog.product_spend',kind:'gauge',value:'13'}

test('PostHog declares cumulative native usage without daily history or forecast', () => {
  const contract = findProviderContract('posthog')!
  const metric = contract.metrics.find(point => point.key === used.metricId)
  assert.equal(contract.verificationByCapability.usage,'experimental')
  assert.equal(metric?.semantic,'cumulative')
  assert.equal(metric?.aggregation,'last')
  assert.equal(metric?.grain,'unknown')
  assert.equal(metric?.scope,'resource')
  assert.equal(metric?.capabilities.history,false)
  assert.equal(metric?.capabilities.forecast,false)
  assert.equal(contract.metrics.find(point => point.key === limit.metricId)?.display,'quota')
})

test('PostHog discovers native usage independently from spend', () => {
  for (const status of ['available','no_data','unavailable'] as const) {
    const states = discoverConnectionCapabilities('posthog',{observations:[spend,spendLimit],sources:[{
      id:'native_usage',status,...(status === 'unavailable' ? {error:'unauthorized'} : {})
    }]})
    assert.equal(states.usage,status === 'unavailable' ? 'permission_required' : 'unknown')
    assert.equal(states.quotas,'supported')
    assert.equal(states.billing,'supported')
  }
  const states = discoverConnectionCapabilities('posthog',{observations:[used],sources:[{id:'native_usage',status:'available'}]})
  assert.equal(states.usage,'supported')
  assert.equal(states.quotas,'unknown')
  assert.equal(states.billing,'unknown')
})

test('PostHog maps explicit zero native usage caps alongside independent USD spend caps', () => {
  for (const unit of ['count','requests','rows','megabytes','emails','credits'] as const) {
    const windows = mapProviderQuotaWindows('posthog','connection',[{...used,unit},{...limit,unit},spend,spendLimit])
    assert.deepEqual(windows.map(window => [window.metricKey,window.unit,window.used,window.limit,window.sourceRef]),[
      ['posthog.product_spend','money','13','50','posthog.organization-billing.limits'],
      ['posthog.native_product_usage',unit,'0','0','posthog.organization-billing.usage']
    ])
    const native = windows.find(window => window.metricKey === used.metricId)
    assert.equal(native?.kind,'hard_limit')
    assert.equal(native?.windowType,'billing')
    assert.equal(native?.scopeId,'product/warehouse/addon/imports')
    assert.equal(native?.currency,null)
    assert.equal(native?.windowStart,'2026-04-08T00:00:00.000Z')
    assert.equal(native?.windowEnd,'2027-04-08T00:00:00.000Z')
    assert.equal(native?.resetAt,null)
  }
})

test('PostHog only pairs actual native readings for the same resource, sample, unit and complete current period', () => {
  for (const wrong of [
    {...limit,unit:'requests'},
    {...limit,resourceId:'product/warehouse'},
    {...limit,observedAt:'2026-11-30T09:32:00.000Z'},
    {...limit,reportedDate:'2026-11-29'},
    {...limit,periodStart:'2026-11-08T00:00:00.000Z'},
    {...limit,quotaLimitKind:undefined},
    {...limit,quotaLimitKind:'unlimited'},
    {...limit,quotaLimitKind:'unknown'},
    {...limit,metricId:'posthog.product_spend_limit'},
    {...limit,quality:'estimated'}
  ] satisfies ProviderObservation[]) {
    assert.deepEqual(mapProviderQuotaWindows('posthog','connection',[used,wrong]),[])
  }
  for (const patch of [
    {periodStart:undefined,periodEnd:undefined,resetAt:undefined},
    {observedAt:'2027-04-08T00:00:00.000Z'},
    {resourceId:'project/12'},
    {resourceId:'product/warehouse/addon/%2F'},
    {unit:'money',currency:'USD'}
  ] satisfies Partial<ProviderObservation>[]) {
    assert.deepEqual(mapProviderQuotaWindows('posthog','connection',[{...used,...patch},{...limit,...patch}]),[])
  }
})
