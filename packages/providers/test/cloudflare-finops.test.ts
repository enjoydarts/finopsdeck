import assert from 'node:assert/strict'
import {test} from 'node:test'
import {collectProviderPage,findProvider} from '../src/index.ts'
import {collectCloudflareHistorical} from '../cloudflare/adapter.ts'

const accountId = 'a'.repeat(32)
const credentials = {accountId, apiKey:'fixture'}
const asOf = '2026-11-30T10:00:00.000Z'
const periodStart = '2026-11-29T00:00:00.000Z'
const periodEnd = '2026-11-30T00:00:00.000Z'
const billingStart = '2026-11-10T00:00:00.000Z'
const denied = () => new Response(null, {status:403})
const billingRow = {
  BillingAccountId:accountId, BillingCurrency:'USD', BillingPeriodStart:billingStart, ChargeCategory:'Usage',
  ChargePeriodStart:periodStart, ChargePeriodEnd:periodEnd, BilledCost:0.1, CumulatedContractedCost:42
}
const billing = (result: object[]) => Response.json({success:true, errors:[], result})
const data = (extra = {}) => ({viewer:{accounts:[{
  accountTag:accountId,
  workers:[{sum:{requests:400, cpuTimeUs:2012}, avg:{sampleInterval:2}}],
  d1:[{sum:{rowsRead:3000,rowsWritten:0}, avg:{sampleInterval:1}}],
  r2:[{sum:{requests:250}}],
  kv:[{dimensions:{actionType:'read'},sum:{requests:15}}],
  ...extra
}]}})

test('Cloudflare collects account-wide analytics and rated usage even when D1 inventory is denied', async () => {
  const paths: string[] = []
  const page = await collectProviderPage('cloudflare',credentials,asOf,undefined,async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,'https://api.cloudflare.com')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture')
    paths.push(url.pathname)
    if (url.pathname.endsWith('/d1/database')) return denied()
    if (url.pathname.endsWith('/billable-usage')) {
      assert.equal(init?.method,'GET')
      assert.equal(url.search,'')
      return billing([billingRow,{...billingRow,BilledCost:0.2}])
    }
    assert.equal(url.pathname,'/client/v4/graphql')
    assert.equal(init?.method,'POST')
    const body = JSON.parse(init?.body as string)
    assert.deepEqual(body.variables,{accountId, dayFrom:'2026-11-29', dayTo:'2026-11-30', timeFrom:periodStart, timeTo:periodEnd})
    assert.doesNotMatch(body.query,/scriptName|bucketName|databaseId|namespaceId/)
    return Response.json({data:data()})
  })
  assert.equal(paths.length,3)
  assert.equal(page.error,'unauthorized')
  assert.equal(page.resources,undefined)
  assert.deepEqual(page.sources,[
    {id:'inventory',status:'unavailable',error:'unauthorized'},
    {id:'analytics',status:'available'},
    {id:'billing',status:'available'}
  ])
  assert.deepEqual(Object.fromEntries(page.observations.map(row => [
    row.metricId, [row.value,row.quality,row.completeness,row.periodStart,row.periodEnd,row.unit,row.currency]
  ])), {
    'cloudflare.workers_analytics_requests':['400','estimated','unknown',periodStart,periodEnd,'requests',undefined],
    'cloudflare.workers_analytics_cpu_ms':['2.012','estimated','unknown',periodStart,periodEnd,'ms',undefined],
    'cloudflare.d1_analytics_rows_read':['3000','actual','unknown',periodStart,periodEnd,'rows',undefined],
    'cloudflare.d1_analytics_rows_written':['0','actual','unknown',periodStart,periodEnd,'rows',undefined],
    'cloudflare.r2_analytics_operations':['250','estimated','unknown',periodStart,periodEnd,'requests',undefined],
    'cloudflare.kv_analytics_reads':['15','estimated','unknown',periodStart,periodEnd,'requests',undefined],
    'cloudflare.current_period_billed_usage_cost':['0.3','actual','unknown',billingStart,undefined,'money','USD']
  })
  assert.ok(page.observations.every(row => row.resourceId === 'account' && row.coverage === 'account'))
})

test('Cloudflare distinguishes a successful empty billing report from unavailable analytics', async () => {
  const page = await collectProviderPage('cloudflare',credentials,asOf,undefined,async input =>
    String(input).endsWith('/billable-usage') ? billing([]) : denied())
  assert.deepEqual(page.sources,[
    {id:'inventory',status:'unavailable',error:'unauthorized'},
    {id:'analytics',status:'unavailable',error:'unauthorized'},
    {id:'billing',status:'no_data'}
  ])
  assert.deepEqual(page.observations,[])
})

test('Cloudflare historical usage reads only the selected past day without inventory or current charges', async () => {
  const selectedEnd = '2026-11-23T00:00:00.000Z'
  let reads = 0
  const page = await collectCloudflareHistorical(findProvider('cloudflare')!,credentials,selectedEnd,async (url,init) => {
    reads++
    assert.equal(String(url),'https://api.cloudflare.com/client/v4/graphql')
    const {variables} = JSON.parse(init?.body as string)
    assert.equal(variables.dayFrom,'2026-11-22')
    assert.equal(variables.dayTo,'2026-11-23')
    return Response.json({data:data()})
  })
  assert.equal(reads,1)
  assert.ok(page.observations.length > 0)
  assert.ok(page.observations.every(row => row.periodStart === '2026-11-22T00:00:00.000Z' && row.periodEnd === selectedEnd && row.kind !== 'cost'))
})

test('Cloudflare rejects missing and mismatched billing data without fabricating zero or erasing valid analytics', async () => {
  for (const response of [
    () => billing([]),
    () => billing([{...billingRow,BilledCost:undefined}]),
    () => billing([{...billingRow,BillingAccountId:'b'.repeat(32)}]),
    denied
  ]) {
    const page = await collectProviderPage('cloudflare',credentials,asOf,undefined,async input => {
      const url = String(input)
      if (url.endsWith('/client/v4/graphql')) return Response.json({data:data({workers:[],r2:[],kv:[]})})
      if (url.endsWith('/billable-usage')) return response()
      return denied()
    })
    assert.deepEqual(page.observations.map(row => row.metricId),['cloudflare.d1_analytics_rows_read','cloudflare.d1_analytics_rows_written'])
    assert.ok(page.refreshMetricIds?.includes('cloudflare.current_period_billed_usage_cost'))
  }
})

test('Cloudflare accepts the documented PayGo launch fields and partitions costs without double-counting', async () => {
  const v1Launch = {
    BillingCurrency:'USD', BillingPeriodStart:billingStart, ChargePeriodStart:periodStart, ChargePeriodEnd:periodEnd,
    ServiceName:'Workers Standard', ServiceFamilyName:'Workers', ContractedCost:0.1
  }
  const rows = [
    v1Launch,
    {...billingRow,ServiceName:'Workers Standard',ServiceFamilyName:'Workers',BillingPeriodStart:'2026-11-01T00:00:00Z',BilledCost:0.2},
    {...billingRow,ServiceName:'R2 Storage',ServiceFamilyName:'R2',BilledCost:0},
    {...billingRow,ServiceName:'Another cloud service',BillingCurrency:'EUR',BilledCost:1.1}
  ]
  const page = await collectProviderPage('cloudflare',credentials,asOf,undefined,async input =>
    String(input).endsWith('/billable-usage') ? billing(rows) : denied())
  const costs = page.observations.filter(point => point.kind === 'cost')
  const secondBillingStart = '2026-11-01T00:00:00.000Z'
  assert.deepEqual(costs.map(row => [row.metricId,row.value,row.currency,row.periodStart,row.periodEnd]),[
    ['cloudflare.workers_billed_usage_cost','0.1','USD',billingStart,undefined],
    ['cloudflare.workers_billed_usage_cost','0.2','USD',secondBillingStart,undefined],
    ['cloudflare.r2_billed_usage_cost','0','USD',billingStart,undefined],
    ['cloudflare.other_billed_usage_cost','1.1','EUR',billingStart,undefined]
  ])
  assert.ok(costs.every(row => row.coverage === 'account' && row.resourceId === 'account/billing-period/' + row.periodStart))
})

test('Cloudflare keeps successful GraphQL groups and rated spend when a dataset reports an error', async () => {
  const page = await collectProviderPage('cloudflare',credentials,asOf,undefined,async input => {
    const url = String(input)
    if (url.endsWith('/client/v4/graphql')) {
      return Response.json({data:data({workers:null}),errors:[{message:'dataset unavailable',path:['viewer','accounts',0,'workers']}]})
    }
    if (url.endsWith('/billable-usage')) return billing([{...billingRow,BilledCost:0}])
    return denied()
  })
  assert.ok(!page.observations.some(row => row.metricId.includes('workers')))
  assert.ok(page.observations.some(row => row.metricId === 'cloudflare.d1_analytics_rows_read'))
  assert.equal(page.observations.find(row => row.metricId === 'cloudflare.current_period_billed_usage_cost')?.value,'0')
})
