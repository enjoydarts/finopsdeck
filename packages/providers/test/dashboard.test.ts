import assert from 'node:assert/strict'
import test from 'node:test'
import {createProviderDashboard, type ProviderDashboardLayout} from '../../plugin-sdk/src/index.ts'
import {findProvider, findProviderContract, findProviderDashboard, providerCatalog} from '../src/public.ts'

test('each provider dashboard places every SDK metric once, with its declared grain', () => {
  for (const provider of providerCatalog) {
    const dashboard = findProviderDashboard(provider.id)!
    assert.ok(dashboard.sections.every(section => section.metrics.length > 0), provider.id)
    const metrics = dashboard.sections.flatMap(section => section.metrics)
    const expected = findProviderContract(provider.id)!.metrics.map(({key, grain}) => [key, grain])
    assert.deepEqual(metrics.map(({id, grain}) => [id, grain]).sort(), expected.sort(), provider.id)
  }
  assert.equal(findProviderDashboard('unknown-provider'), undefined)
})

test('a provider without a custom layout uses standard sections and charts', () => {
  const vercel = findProviderDashboard('vercel')!
  assert.equal(vercel.sections[0]?.label, 'billing')
  assert.equal(vercel.sections[0]?.metrics.find(metric => metric.id === 'vercel.daily_billed_cost')?.chart, 'bar')
  assert.equal(vercel.sections[1]?.label, 'usage')
  assert.deepEqual(findProviderDashboard('twilio')!.sections.find(section => section.label === 'balance')?.metrics[0],
    {id:'twilio.account_balance', chart:'line', grain:'instant'})
  const supabase = findProviderDashboard('supabase')!
  assert.equal(supabase.sections.find(section => section.label === 'resources')?.metrics[0]?.chart, 'line')
  assert.equal(supabase.sections.find(section => section.label === 'usage')?.metrics[0]?.chart, 'point')
})

test('Vercel groups both financial axes outside the usage quantities', () => {
  const sections = findProviderDashboard('vercel')!.sections
  assert.deepEqual(sections.find(section => section.id === 'billing')?.metrics.map(metric => metric.id),
    ['vercel.daily_billed_cost','vercel.daily_effective_cost'])
  assert.deepEqual(sections.find(section => section.id === 'usage')?.metrics.map(metric => metric.id),
    ['vercel.daily_consumed_quantity','vercel.daily_pricing_quantity'])
})

test('Cloudflare puts overall billing first and groups metrics by Cloudflare service', () => {
  const {sections} = findProviderDashboard('cloudflare')!
  assert.deepEqual(sections.map(({label}) => label), [
    'billing', 'workers', 'd1', 'r2', 'kv', 'workersAi', 'vectorize', 'images', 'stream'
  ])
  assert.deepEqual(sections[0]?.metrics.slice(0, 2).map(({id}) => id),
    ['cloudflare.current_period_billed_usage_cost', 'cloudflare.daily_billed_usage_cost'])
  assert.deepEqual(sections[1]?.metrics.slice(0, 2).map(({chart}) => chart), ['bar', 'line'])
  assert.ok(sections[2]?.metrics.some(({id}) => id === 'cloudflare.d1_storage'))
  assert.ok(sections[3]?.metrics.some(({id}) => id === 'cloudflare.r2_standard_included_storage'))
})

test('Upstash separates Redis metrics from account-wide Vector and Search charts', () => {
  const {sections} = findProviderDashboard('upstash')!
  assert.deepEqual(sections.map(({label}) => label), ['redis', 'billing', 'resources', 'limits', 'upstashVector', 'upstashSearch', 'qstash'])
  assert.deepEqual(sections[0]?.metrics.slice(0, 2).map(({id, chart}) => [id, chart]),
    [['upstash.daily_commands', 'line'], ['upstash.previous_day_requests', 'bar']])
  assert.deepEqual(sections[1]?.metrics.map(({id, chart}) => [id, chart]),
    [['upstash.previous_day_cost', 'bar'], ['upstash.monthly_cost', 'line']])
  assert.ok(sections[2]?.metrics.some(({id}) => id === 'upstash.current_storage_bytes'))
  assert.ok(sections[3]?.metrics.some(({id}) => id === 'upstash.monthly_budget'))
  for (const id of ['vector','search']) {
    const section = sections.find(section => section.id === id)!
    assert.deepEqual(section.metrics[0],{id:`upstash.${id}_reported_cost`,chart:'point',grain:'unknown'})
    assert.equal(section.metrics.length,id==='vector'?28:29)
    const metrics = findProviderContract('upstash')!.metrics.filter(metric => metric.serviceKey === id)
    const account = metrics.filter(metric=>metric.scope==='account')
    assert.equal(account.length,6)
    assert.ok(account.every(metric => !metric.capabilities.history && !metric.capabilities.forecast && !metric.capabilities.alert))
    const resources = metrics.filter(metric=>metric.scope==='resource')
    assert.equal(resources.length,id==='vector'?22:23)
    assert.equal(resources.filter(metric=>metric.capabilities.history).length,3)
    assert.ok(resources.every(metric=>!metric.capabilities.forecast && !metric.capabilities.alert))
  }
  const qstash = sections.find(section => section.id === 'qstash')!
  assert.deepEqual(qstash.metrics.slice(0,2),[
    {id:'upstash.qstash_daily_cost',chart:'bar',grain:'daily'},
    {id:'upstash.qstash_monthly_reported_cost',chart:'point',grain:'unknown'}
  ])
  assert.ok(findProviderContract('upstash')!.metrics.filter(metric=>metric.serviceKey==='qstash').every(metric=>metric.scope==='resource'))
})

test('OpenRouter shows daily activity before credit balances and lifetime counters', () => {
  const {sections} = findProviderDashboard('openrouter')!
  assert.deepEqual(sections.map(({label}) => label), ['activity', 'balance'])
  assert.deepEqual(sections[0]?.metrics.slice(0, 2).map(({id, chart}) => [id, chart]),
    [['openrouter.daily_inference_cost', 'bar'], ['openrouter.daily_requests', 'bar']])
  assert.deepEqual(sections[1]?.metrics.map(({id, chart}) => [id, chart]),
    [['openrouter.remaining_credits', 'line'], ['openrouter.credits_used', 'point'], ['openrouter.credits_purchased', 'point']])
})

test('the SDK rejects unknown metrics, duplicate assignments and unsupported charts', () => {
  const id = 'upstash'
  const manifest = findProvider(id)!
  const contract = findProviderContract(id)!
  const metricId = 'upstash.daily_commands'
  const invalid: ProviderDashboardLayout[] = [
    {sections:[{id:'redis', label:'redis', metricIds:['upstash.typo']}]},
    {sections:[{id:'redis', label:'redis', metricIds:[metricId]}, {id:'usage', label:'usage', metricIds:[metricId]}]},
    {sections:[{id:'redis', label:'redis'}, {id:'redis', label:'usage'}]},
    {sections:[{id:'redis', label:'redis', serviceKeys:['typo']}]},
    {sections:[{id:'redis', label:'redis', serviceKeys:['redis']}, {id:'usage', label:'usage', serviceKeys:['redis']}]},
    {sections:[{id:'other', label:'redis'}]},
    {sections:[{id:null, label:'redis'}]} as unknown as ProviderDashboardLayout,
    {charts:{'upstash.typo':'line'}},
    {charts:{[metricId]:'html'}} as unknown as ProviderDashboardLayout
  ]
  for (const layout of invalid) {
    assert.throws(() => createProviderDashboard(contract.metrics, manifest.metrics, layout), {code:'invalid_manifest'})
  }
})
