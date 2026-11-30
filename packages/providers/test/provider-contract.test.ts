import assert from 'node:assert/strict'
import test from 'node:test'
import {discoverConnectionCapabilities,findProviderContract,providerCatalog,providerLocales,providerText} from '../src/public.ts'
import {providerHistoryCadence,syncProviderPage} from '../src/index.ts'
import {counterDelta,validateMetricObservation} from '../../plugin-sdk/src/metric-definitions.ts'

test('catalog contract covers each registered metric and uses its translated label', () => {
  assert.ok(providerCatalog.filter(provider => !provider.synthetic).length >= 100);
  for (const provider of providerCatalog) {
    const contract = findProviderContract(provider.id)!
    const hasLiveEvidence = ['cloudflare','neon','openai','upstash'].includes(provider.id)
    assert.equal(contract.verification,hasLiveEvidence ? 'beta' : 'experimental')
    assert.equal(Boolean(contract.verificationEvidence.length),hasLiveEvidence)
    for (const evidence of contract.verificationEvidence) {
      assert.equal(contract.capabilities[evidence.feature],'supported')
      assert.equal(contract.verificationByCapability[evidence.feature],'beta')
    }
    if (!hasLiveEvidence) {
      assert.ok(Object.values(contract.verificationByCapability).every(level => level === 'experimental' || level === 'planned'))
    }
    assert.equal(contract.capabilities.historicalUsage === 'supported',Boolean(providerHistoryCadence(provider.id)))
    assert.deepEqual(contract.metrics.map(metric => metric.key),provider.metrics.map(metric => metric.id))
    for (const metric of contract.metrics) {
      for (const locale of providerLocales) assert.notEqual(providerText(locale,provider.id,metric.labelKey),metric.key)
    }
  }
  const metric = (id: string) => findProviderContract(id.split('.')[0]!)!.metrics.find(def => def.key === id)!
  assert.equal(metric('supabase.filesystem_used_bytes').scope,'project')
  assert.equal(metric('qdrant.cluster_ram_bytes').scope,'resource')
  assert.equal(metric('qdrant.monthly_metered_cost').scope,'account')
  assert.equal(metric('cloudflare.d1_storage').aggregation,'last')
  assert.equal(metric('cloudflare.d1_storage').scope,'resource')
  assert.equal(metric('openrouter.credits_purchased').semantic,'cumulative')
  assert.equal(metric('openrouter.daily_requests').capabilities.history,true)
  assert.equal(metric('upstash.monthly_storage_bytes').aggregation,'last')
  assert.equal(metric('upstash.daily_commands').aggregation,'last')
  assert.equal(findProviderContract('upstash')?.verificationByCapability.historicalUsage,'beta')
  assert.equal(findProviderContract('upstash')?.verificationByCapability.billing,'beta')
  assert.deepEqual(findProviderContract('openai')?.verificationByCapability,
    {billing:'beta',usage:'beta',quotas:'beta',historicalUsage:'experimental'})
  assert.deepEqual(findProviderContract('neon')?.verificationByCapability,
    {usage:'beta',resources:'beta',quotas:'beta',historicalUsage:'experimental',billing:'planned'})
  assert.equal(discoverConnectionCapabilities('neon',{observations:[],sources:[
    {id:'consumption',status:'unavailable',restriction:'plan_required'}
  ]}).historicalUsage,'plan_required')
  assert.deepEqual(findProviderContract('vast_ai')?.verificationByCapability,{balance:'experimental',billing:'planned'})
})

test('empty successful inventory and billing denial produce independent connection capabilities', () => {
  const caps = discoverConnectionCapabilities('cloudflare',{observations:[],sources:[
    {id:'inventory',status:'no_data'},{id:'billing',status:'unavailable',error:'unauthorized'}
  ]})
  assert.equal(caps.resources,'supported')
  assert.equal(caps.billing,'permission_required')
  assert.equal(caps.quotas,'unknown')
  assert.equal(caps.usage,'unknown')
})

test('validate observation shape and preserve signed corrections and precision', () => {
  const observation = {connectionId:'abc',scopeId:'account',dimensions:{},metricKey:'openrouter.daily_inference_cost',
    kind:'numeric',value:'-0.002',observedAt:'2026-11-30T00:00:00Z',quality:'actual',windowStart:null,windowEnd:null}
  const def = findProviderContract('openrouter')!.metrics.find(metric => metric.key === observation.metricKey)!
  assert.doesNotThrow(() => validateMetricObservation(def,observation))
  assert.throws(() => validateMetricObservation(def,{...observation,value:NaN}))
  assert.throws(() => validateMetricObservation(def,{...observation,value:'pending',kind:'status'}))
  assert.throws(() => validateMetricObservation(def,{...observation,windowStart:'bad'}))
  assert.equal(counterDelta('999999999999999999.1','999999999999999999.123'),'0.023')
  assert.equal(counterDelta('52','2'),null)
})

test('sync dispatch preserves offline fixture results and cancellation', async () => {
  const request = {kind:'snapshot',observedAt:'2026-11-30T00:00:00Z'} as const
  assert.equal((await syncProviderPage('fixture',{},request)).observations[0]?.value,'42.5')
  await assert.rejects(syncProviderPage('fixture',{}, {...request,signal:AbortSignal.abort()}),{name:'AbortError'})
})
