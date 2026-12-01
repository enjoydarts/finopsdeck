import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderPage, collectProviderHistory, discoverConnectionCapabilities, findProviderContract, providerHistoryCadence} from '../src/index.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'

const now = '2026-12-01T00:00:00.000Z'
const key = {apiKey:'synthetic-read-key'}
const day = '/v1/billing/billing/last-day-cost'
const usage = '/v1/billing/billing/usage'
const inactive = usage + '?deleted=true'
const credit = '/v1/billing/user-credit/credit'
const envelope = (data:unknown) => ({status:true,data})
const activeRow = {resource_type:'volume',resource_id:101,organization_id:405,active:true,exclude_billing:false,
  total_up_time:34.5,bill_per_minute:0.000012345,total_bill:0.0004259025,name:'sensitive-resource-name'}
const ended = {...activeRow,active:false,total_up_time:60,bill_per_minute:null,total_bill:0}
const defaults = {
  [day]:envelope({total_cost:12.55,instances_cost:10.00,clusters_cost:0}),
  [usage]:envelope([activeRow,{...activeRow,resource_id:102,exclude_billing:true,total_up_time:0}]),
  [inactive]:envelope([ended]),[credit]:envelope({credit:-1.25,threshold:0,can_create_instance:false})
}
function read(overrides:Record<string,unknown> = {}): typeof fetch {
  const responses:Record<string,unknown> = {...defaults,...overrides}
  return async (input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,'https://infrahub-api.nexgencloud.com')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(init?.body,undefined)
    assert.equal(new Headers(init?.headers).get('api_key'),key.apiKey)
    assert.ok(Object.hasOwn(responses,url.pathname + url.search))
    const value = responses[url.pathname + url.search]
    return value instanceof Response ? value : Response.json(value)
  }
}
const collect = (overrides?:Record<string,unknown>) => collectProviderPage('hyperstack',key,now,undefined,read(overrides))

test('Hyperstack preserves organization, resource, and balance measures independently of the UTC calendar',async () => {
  const page = await collect()
  assert.equal(page.error,undefined)
  const rows = page.observations
  assert.deepEqual(rows.map(row => [row.metricId.slice(11),row.resourceId,row.value,row.unit,row.currency]),[
    ['previous_day_cost','account','12.55','money','USD'],['previous_day_vm_cost','account','10','money','USD'],
    ['previous_day_cluster_cost','account','0','money','USD'],
    ['active_resource_uptime','resource/volume/101','34.5','minutes',undefined],
    ['active_resource_total_cost','resource/volume/101','0.0004259025','money','USD'],
    ['active_resource_rate','resource/volume/101','0.000012345','money_per_minute','USD'],
    ['active_resource_uptime','resource/volume/102','0','minutes',undefined],
    ['inactive_resource_uptime','resource/volume/101','60','minutes',undefined],
    ['inactive_resource_total_cost','resource/volume/101','0','money','USD'],
    ['credit_balance','account','-1.25','money','USD'],['credit_threshold','account','0','money','USD']
  ])
  assert.ok(rows.every(row => row.observedAt === now && !row.periodStart && !row.periodEnd && !row.reportedDate))
  assert.doesNotMatch(JSON.stringify(page),/sensitive-resource-name|synthetic-read-key/)
  assert.deepEqual(await mapCostRecords('hyperstack','connection',rows),[])
  assert.equal(providerHistoryCadence('hyperstack'),undefined)
  const history = await collectProviderHistory('hyperstack',key,'2026-11-30',now,async () => assert.fail('unexpected history request'))
  assert.deepEqual(history.observations,[])
})

test('Hyperstack preserves independent sources when a read is forbidden, unavailable, or empty',async () => {
  const page = await collect({[credit]:new Response(null,{status:403}),[inactive]:envelope([])})
  assert.equal(page.error,undefined)
  assert.ok(page.refreshMetricIds?.includes('hyperstack.inactive_resource_total_cost'))
  assert.ok(!page.refreshMetricIds?.includes('hyperstack.credit_balance'))
  assert.ok(page.observations.some(row => row.metricId.endsWith('.previous_day_cost')))
  assert.ok(!page.observations.some(row => row.kind === 'balance'))
  assert.deepEqual(page.sources?.find(source => source.id === 'hyperstack-credit'),
    {id:'hyperstack-credit',status:'unavailable',error:'unauthorized'})
  assert.deepEqual(page.sources?.find(source => source.id === 'hyperstack-inactive-billing-usage'),
    {id:'hyperstack-inactive-billing-usage',status:'no_data'})
  const partial = await collect({[usage]:new Response(null,{status:429,headers:{'Retry-After':'60'}})})
  assert.equal(partial.error,'rate_limited')
  assert.ok(partial.retryAt)
  assert.ok(!partial.refreshMetricIds?.includes('hyperstack.active_resource_rate'))
  assert.ok(partial.refreshMetricIds?.includes('hyperstack.credit_threshold'))
  assert.ok(partial.observations.some(row => row.kind === 'balance'))
  assert.ok(!partial.observations.some(row => row.metricId.includes('.active_resource')))
  await assert.rejects(collectProviderPage('hyperstack',key,now,undefined,async () => new Response(null,{status:401})),{code:'unauthorized'})
})

test('Hyperstack validates exact JSON numbers and rejects ambiguous or oversized resource cohorts atomically',async () => {
  const rows = Array.from({length:101},(_,i)=>({...activeRow,resource_id:i+1}))
  assert.equal((await collect({[usage]:envelope(rows)})).observations.filter(row => row.metricId.endsWith('.active_resource_uptime')).length,101)
  for (const bad of [
    {status:false,data:[activeRow]},envelope({}),envelope([activeRow,activeRow]),
    envelope([activeRow,{...activeRow,resource_id:102,organization_id:406}]),
    envelope([{...activeRow,resource_type:'a/b'}]),envelope([{...activeRow,resource_id:1.2}]),
    envelope([{...activeRow,active:false}]),envelope([{...activeRow,exclude_billing:null}]),
    envelope([{...activeRow,total_up_time:-1}]),envelope([{...activeRow,total_bill:'0'}]),envelope([{...activeRow,currency:'EUR'}])
  ]) {
    const page = await collect({[usage]:bad})
    assert.equal(page.error,'invalid_response')
    assert.ok(page.observations.every(row => !row.metricId.includes('.active_resource')))
  }
  for (const bad of [envelope({}),envelope({total_cost:'12.00'}),envelope({total_cost:0,currency:'EUR'}),{status:false,data:{total_cost:0}}]) {
    const page = await collect({[day]:bad})
    assert.equal(page.error,'invalid_response')
    assert.ok(page.observations.every(row => !row.metricId.includes('.previous_day_')))
  }
  const sparse = await collect({[usage]:envelope([{...activeRow,total_bill:null,bill_per_minute:null}])})
  assert.deepEqual(sparse.observations.filter(row => row.metricId.includes('.active_resource')).map(row => row.value),['34.5'])
  for (const response of [
    new Response(null,{status:206}),
    Response.json(envelope([]),{headers:{link:'</v1/billing/billing/usage?page=2>; rel="next"'}})
  ]) {
    const page = await collect({[usage]:response})
    assert.equal(page.error,'invalid_response')
    assert.ok(page.observations.some(row => row.kind === 'balance'))
  }
  const oversized = await collect({[usage]:Response.json(envelope([{...activeRow,name:'x'.repeat(256*1024)}]))})
  assert.equal(oversized.error,'response_too_large')
  assert.ok(oversized.observations.every(row => !row.metricId.includes('.active_resource')))
  const exact = await collect({[credit]:new Response('{"status":true,"data":{"credit":-0.1234567890123456789}}',
    {headers:{'content-type':'application/json'}})})
  assert.equal(exact.observations.find(row => row.kind === 'balance')?.value,'-0.1234567890123456789')
  const page = await collect({[credit]:envelope({credit:null,threshold:0})})
  assert.equal(page.error,'invalid_response')
  assert.ok(page.observations.every(row => !row.metricId.includes('.credit_')))
  const zero = await collect({[day]:envelope({total_cost:0}),[usage]:envelope([]),[inactive]:envelope([]),[credit]:envelope({credit:0})})
  assert.deepEqual(zero.observations.map(row => row.value),['0','0'])
  await assert.rejects(collectProviderPage('hyperstack',key,now,'1',async () => assert.fail('unexpected continuation')),{code:'unsupported_cursor'})
})

test('Hyperstack attributes pricing to a reported rate and credit to its own permission',async () => {
  const full = discoverConnectionCapabilities('hyperstack',await collect())
  assert.equal(full.pricing,'supported')
  const denied = () => new Response(null,{status:403})
  const balanceOnly = discoverConnectionCapabilities('hyperstack',await collect({
    [day]:denied(),[usage]:denied(),[inactive]:denied()
  }))
  assert.equal(balanceOnly.balance,'supported')
  assert.equal(balanceOnly.billing,'permission_required')
  assert.equal(balanceOnly.resources,'permission_required')
  assert.equal(balanceOnly.usage,'permission_required')
  assert.notEqual(balanceOnly.pricing,'supported')
  const stages = findProviderContract('hyperstack')?.verificationByCapability
  for (const cap of ['billing','usage','resources','balance','pricing'] as const) assert.equal(stages?.[cap],'experimental')
  for (const cap of ['historicalUsage','quotas','nativeFocus'] as const) assert.equal(stages?.[cap],'planned')
})
