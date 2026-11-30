import assert from 'node:assert/strict'
import {test} from 'node:test'
import {collectProviderHistory, collectProviderPage, providerHistoryCadence} from '../src/index.ts'

const organizationId = 'a0000000-1111-4111-8111-000000000001'
const warehouseId = 'a0000000-1111-4111-8111-000000000002'
const serviceId = 'a0000000-1111-4111-8111-000000000003'
const clickPipeId = 'a0000000-1111-4111-8111-000000000004'
const balanceId = 'a0000000-1111-4111-8111-000000000005'
const trialBalanceId = 'a0000000-1111-4111-8111-000000000006'
const requestId = 'a0000000-1111-4111-8111-000000000007'
const credentials = {organizationId,keyId:'fixture-id',apiKey:'fixture-secret'}
const now = '2026-11-30T08:00:00.000Z'
const yesterday = '2026-11-29'
const moneyToken = '2.000000000000000001'

function usage(date = yesterday) {
  return {grandTotalCHC:6,
    costs:[
      {date,dataWarehouseId:warehouseId,entityType:'datawarehouse',entityId:warehouseId,entityName:'Warehouse',serviceId:null,
        totalCHC:1,locked:true,metrics:{storageCHC:0.5,backupCHC:0.5}},
      {date,dataWarehouseId:warehouseId,entityType:'service',entityId:serviceId,entityName:'SQL',serviceId,
        totalCHC:2,locked:false,metrics:{computeCHC:1,publicDataTransferCHC:0.5,interRegionTier1DataTransferCHC:0.125,
          interRegionTier2DataTransferCHC:0.125,interRegionTier3DataTransferCHC:0.125,interRegionTier4DataTransferCHC:0.125}},
      {date,dataWarehouseId:warehouseId,entityType:'clickpipe',entityId:clickPipeId,entityName:'CDC pipe',serviceId,
        totalCHC:3,locked:true,metrics:{computeCHC:1,dataTransferCHC:1,initialLoadCHC:1}}
    ]}
}
function inference(date = yesterday) {
  return {grandTotalCHC:3,costs:[{date,provider:'anthropic',model:'model-2026',modelName:'Example model',totalCHC:3,
    locked:true,metrics:[{metric:'input',tokensMillions:1.5,pricePerMillionTokensCHC:2,totalCHC:3}]}]}
}
const balances = {totalRemainingCredits:7,balances:[{id:balanceId,type:'prepaid',remainingCredits:7,totalAmount:10,amountSpent:3,
  startDate:'2026-11-01T00:00:00Z',expirationDate:'2027-01-01T00:00:00Z'}]}

function collect(handler: (name: string, url: URL) => Response, date?: string, fields = credentials) {
  const fetcher: typeof fetch = async (input,init) => {
    const url = new URL(input.toString())
    assert.equal(url.origin,'https://api.clickhouse.cloud')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Basic ' + btoa('fixture-id:fixture-secret'))
    assert.ok(url.pathname.startsWith(`/v1/organizations/${organizationId}/`))
    return handler(url.pathname.split('/').at(-1)!,url)
  }
  return date === undefined ? collectProviderPage('clickhouse_cloud',fields,now,undefined,fetcher) :
    collectProviderHistory('clickhouse_cloud',fields,date,now,fetcher)
}

const report = (result: unknown) => Response.json({status:200,requestId,result})

test('collects authoritative daily CHC and every reported entity meter without adding inference', async () => {
  const paths = new Set<string>()
  const result = await collect((name,url) => {
    paths.add(name)
    if (name === 'creditBalances') {
      assert.equal(url.search,'')
      return report(balances)
    }
    assert.deepEqual(Object.fromEntries(url.searchParams),{from_date:yesterday,to_date:yesterday})
    if (name === 'inferenceUsageCost') return report(inference())
    const body = JSON.stringify({status:200,result:usage()}).replace('"totalCHC":2','"totalCHC":' + moneyToken)
    return new Response(body,{headers:{'content-type':'application/json'}})
  })
  assert.deepEqual([...paths].sort(),['creditBalances','inferenceUsageCost','usageCost'])
  const points = (name: string) => result.observations.filter(point => point.metricId === 'clickhouse_cloud.' + name)
  const [total] = points('daily_usage_cost')
  assert.equal(total?.value,'6')
  assert.equal(total?.resourceId,`organization/${organizationId}`)
  assert.equal(total?.coverage,'account')
  assert.equal(total?.quality,'estimated')
  assert.equal(total?.unit,'credits')
  assert.equal(total?.periodStart,'2026-11-29T00:00:00.000Z')
  assert.equal(total?.periodEnd,'2026-11-30T00:00:00.000Z')
  assert.ok(result.observations.every(point => point.currency === undefined && point.costEvidence === undefined))
  assert.equal(points('daily_service_usage_cost')[0]?.value,moneyToken)
  assert.equal(points('daily_clickpipe_usage_cost')[0]?.coverage,'resource')
  assert.equal(points('daily_warehouse_usage_cost')[0]?.quality,'actual')
  assert.equal(points('daily_compute_cost').length,2)
  assert.equal(points('daily_inter_region_tier4_cost')[0]?.value,'0.125')
  assert.equal(points('daily_inference_usage_cost')[0]?.value,'3')
  assert.equal(points('daily_model_usage_cost')[0]?.coverage,'resource')
  assert.equal(points('daily_inference_tokens')[0]?.value,'1.5')
  assert.equal(points('inference_price_per_million_tokens')[0]?.value,'2')
  assert.equal(points('current_remaining_credits')[0]?.value,'7')
  assert.equal(points('credit_balance_spent')[0]?.periodEnd,'2027-01-01T00:00:00.000Z')
  assert.ok(result.resources?.some(resource => resource.id === `warehouse/${warehouseId}/service/${serviceId}/clickpipe/${clickPipeId}` && resource.name === 'CDC pipe'))
  assert.ok(result.resources?.some(resource => resource.name === 'Example model (anthropic) / input'))
})

test('imports exactly the requested completed day and skips the current-only balance API', async () => {
  assert.equal(providerHistoryCadence('clickhouse_cloud'),'day')
  const date = '2025-04-09'
  const paths: string[] = []
  const result = await collect((name,url) => {
    paths.push(name)
    assert.deepEqual(Object.fromEntries(url.searchParams),{from_date:date,to_date:date})
    return report(name === 'usageCost' ? usage(date) : inference(date))
  },date)
  assert.deepEqual(paths.sort(),['inferenceUsageCost','usageCost'])
  assert.ok(result.observations.every(point => point.observedAt === now && point.reportedDate === date))
  for (const invalidDate of ['2026-11-30','2026-02-30']) {
    await assert.rejects(collect(() => assert.fail('invalid date reached network'),invalidDate),{code:'invalid_timestamp'})
  }
  await assert.rejects(collect(() => assert.fail('invalid organization reached network'),date,{...credentials,organizationId:'not-an-org-id'}),
    {code:'invalid_credentials'})
})

test('withholds incomplete usage and keeps independently completed balances', async () => {
  const withoutEntity = usage()
  withoutEntity.costs.pop()
  for (const broken of [
    withoutEntity,
    {...usage(),nextCursor:'more'},
    {...usage(),costs:[...usage().costs,usage().costs[0]]},
    usage('2026-11-28'),
    {...usage(),grandTotalCHC:undefined}
  ]) {
    const result = await collect(name => name === 'creditBalances' ? report(balances) :
      report(name === 'usageCost' ? broken : {grandTotalCHC:0,costs:[]}))
    assert.equal(result.error,'invalid_response')
    assert.ok(result.observations.every(point => point.kind === 'balance'))
    assert.ok(!result.refreshMetricIds?.includes('clickhouse_cloud.daily_usage_cost'))
    assert.deepEqual(result.sources,[{id:'usage_cost',status:'unavailable',error:'invalid_response'},
      {id:'inference_usage_cost',status:'no_data'},{id:'credit_balances',status:'available'}])
  }
})

test('preserves an empty usage report without creating a daily zero', async () => {
  const result = await collect(() => report({grandTotalCHC:0,costs:[]}),yesterday)
  assert.deepEqual(result.observations,[])
  assert.deepEqual(result.sources,[{id:'usage_cost',status:'no_data'},{id:'inference_usage_cost',status:'no_data'}])
  assert.ok(result.refreshMetricIds?.includes('clickhouse_cloud.daily_usage_cost'))
})

test('rejects an HTTP partial report even when its JSON envelope claims success', async () => {
  const result = await collect(name => name === 'usageCost' ?
    Response.json({status:200,requestId,result:usage()},{status:206}) : report(name === 'creditBalances' ? balances : inference()))
  assert.deepEqual(result.sources,[{id:'usage_cost',status:'unavailable',error:'invalid_response'},
    {id:'inference_usage_cost',status:'available'},{id:'credit_balances',status:'available'}])
  assert.ok(!result.refreshMetricIds?.includes('clickhouse_cloud.daily_usage_cost'))
  assert.ok(!result.observations.some(point => point.metricId === 'clickhouse_cloud.daily_usage_cost'))
})

test('emits explicit zero only for an applicable, reported usage meter', async () => {
  const result = await collect(name => name === 'inferenceUsageCost' ? report(inference()) : report({grandTotalCHC:0,costs:[{
    date:yesterday,dataWarehouseId:warehouseId,entityType:'datawarehouse',entityId:warehouseId,entityName:'Warehouse',serviceId:null,
    totalCHC:0,locked:true,metrics:{storageCHC:0,computeCHC:0}
  }]}),yesterday)
  assert.deepEqual(result.observations.filter(point => !point.metricId.includes('inference') && !point.metricId.includes('model'))
    .map(point => [point.metricId,point.value]),[
    ['clickhouse_cloud.daily_usage_cost','0'],['clickhouse_cloud.daily_warehouse_usage_cost','0'],['clickhouse_cloud.daily_storage_cost','0']
  ])
})

test('supports new inference meters and distinguishes reported zero from missing price', async () => {
  const base = inference()
  const [model] = base.costs
  const meter = {metric:'new_cache_meter',tokensMillions:0,pricePerMillionTokensCHC:0,totalCHC:0}
  const read = (change: Partial<typeof meter> = {}) => collect(name => name === 'inferenceUsageCost' ?
    report({...base,costs:[{...model,metrics:[...model!.metrics,{...meter,...change}]}]}) : report(usage()),yesterday)
  const complete = await read()
  assert.deepEqual(complete.observations.filter(point => point.resourceId.endsWith('/new_cache_meter')).map(point => [point.metricId,point.value]),[
    ['clickhouse_cloud.daily_inference_meter_cost','0'],['clickhouse_cloud.daily_inference_tokens','0'],
    ['clickhouse_cloud.inference_price_per_million_tokens','0']
  ])
  for (const change of [{pricePerMillionTokensCHC:undefined},{pricePerMillionTokensCHC:0.25}]) {
    const invalid = await read(change)
    assert.deepEqual(invalid.sources,[{id:'usage_cost',status:'available'},
      {id:'inference_usage_cost',status:'unavailable',error:'invalid_response'}])
  }
})

test('timestamps active credit grants at the response time and daily usage at the queued time', async t => {
  // A grant can activate after the job was queued and before ClickHouse answers the request.
  const trial = {id:trialBalanceId,type:'trial',remainingCredits:2,totalAmount:2,amountSpent:0,startDate:'2026-11-30T08:00:01Z',
    expirationDate:'2026-12-01T00:00:00Z'}
  const receivedAt = '2026-11-30T08:00:02.000Z'
  let clock = Date.parse(now)
  t.mock.method(Date,'now',() => clock)
  const result = await collect(name => {
    if (name !== 'creditBalances') return report(name === 'usageCost' ? usage() : inference())
    clock = Date.parse(receivedAt)
    return report({totalRemainingCredits:9,balances:[trial,...balances.balances]})
  })
  assert.equal(result.observations.find(point => point.metricId === 'clickhouse_cloud.current_remaining_credits')?.value,'9')
  assert.equal(result.observations.find(point => point.metricId === 'clickhouse_cloud.credit_balance_spent' &&
    point.resourceId === `credit-balance/${trialBalanceId}`)?.value,'0')
  assert.ok(result.resources?.some(resource => resource.name === `trial / ${trialBalanceId}`))
  assert.deepEqual([...new Set(result.observations.filter(point => point.kind === 'balance').map(point => point.observedAt))],[receivedAt])
  assert.deepEqual([...new Set(result.observations.filter(point => point.kind !== 'balance').map(point => point.observedAt))],[now])
})

test('withholds a credit report containing a malformed active grant', async () => {
  const [grant] = balances.balances
  for (const change of [{expirationDate:grant!.startDate},{remainingCredits:0},{type:'unknown'}]) {
    const row = {...grant!,...change}
    const result = await collect(name => name === 'creditBalances' ? report({totalRemainingCredits:row.remainingCredits,balances:[row]}) :
      report(name === 'usageCost' ? usage() : inference()))
    assert.equal(result.error,'invalid_response')
    assert.deepEqual(result.sources?.at(-1),{id:'credit_balances',status:'unavailable',error:'invalid_response'})
    assert.ok(!result.observations.some(point => point.kind === 'balance'))
    assert.ok(result.observations.some(point => point.metricId === 'clickhouse_cloud.daily_usage_cost'))
  }
})

test('shows an explicit zero active balance and preserves an authorization failure as unavailable', async () => {
  const read = (response: Response) => collect(name => name === 'creditBalances' ? response : report(name === 'usageCost' ? usage() : inference()))
  const zero = await read(report({totalRemainingCredits:0,balances:[]}))
  assert.deepEqual(zero.observations.filter(point => point.kind === 'balance').map(point => [point.metricId,point.value]),
    [['clickhouse_cloud.current_remaining_credits','0']])
  const missing = await read(report({balances:[]}))
  assert.equal(missing.error,'invalid_response')
  assert.ok(!missing.observations.some(point => point.kind === 'balance'))
  const denied = await read(Response.json({status:403,requestId,error:'Forbidden'},{status:403}))
  assert.deepEqual(denied.sources?.at(-1),{id:'credit_balances',status:'unavailable',error:'unauthorized'})
  assert.ok(!denied.refreshMetricIds?.includes('clickhouse_cloud.current_remaining_credits'))
})

test('prioritizes a retryable source failure over an earlier permission denial', async () => {
  for (const [status,expected] of [[429,'rate_limited'],[500,'upstream_error']] as const) {
    const result = await collect(name => name === 'creditBalances' ? report(balances) :
      new Response(null,{status:name === 'usageCost' ? 403 : status}))
    assert.equal(result.error,expected)
    assert.deepEqual(result.sources,[{id:'usage_cost',status:'unavailable',error:'unauthorized'},
      {id:'inference_usage_cost',status:'unavailable',error:expected},{id:'credit_balances',status:'available'}])
  }
  const transportFailure = await collect(name => {
    if (name === 'inferenceUsageCost') throw new TypeError('Network request failed')
    return name === 'creditBalances' ? report(balances) : new Response(null,{status:403})
  })
  assert.equal(transportFailure.error,'upstream_error')
})

test('reports a bad daily request as a durable failure alongside a permission denial', async () => {
  const result = await collect(name => name === 'creditBalances' ? report(balances) :
    new Response(null,{status:name === 'usageCost' ? 403 : 400}))
  assert.equal(result.error,'unauthorized')
  assert.deepEqual(result.sources,[{id:'usage_cost',status:'unavailable',error:'unauthorized'},
    {id:'inference_usage_cost',status:'unavailable',error:'invalid_response'},{id:'credit_balances',status:'available'}])
})

test('does not assign transient priority to a later HTTP 404', async () => {
  const result = await collect(name => name === 'creditBalances' ? report(balances) :
    new Response(null,{status:name === 'usageCost' ? 403 : 404}))
  assert.equal(result.error,'unauthorized')
  assert.equal(result.sources?.[1]?.error,'upstream_error')
})

test('carries source outcomes and the HTTP status when all reports fail', async () => {
  await assert.rejects(collect(name => new Response(null,{status:name === 'inferenceUsageCost' ? 503 : 403})),{
    code:'upstream_error',httpStatus:503,sources:[{id:'usage_cost',status:'unavailable',error:'unauthorized'},
      {id:'inference_usage_cost',status:'unavailable',error:'upstream_error'},
      {id:'credit_balances',status:'unavailable',error:'unauthorized'}]
  })
})

test('retains the latest delta-seconds retry deadline when all reports fail', async t => {
  const requestedAt = Date.parse(now)
  t.mock.method(Date,'now',() => requestedAt)
  await assert.rejects(collect(name => name === 'usageCost' ? new Response(null,{status:403}) : new Response(null,{
    status:429,headers:{'retry-after':name === 'creditBalances' ? '60' : '15'}
  })),{code:'rate_limited',retryAt:requestedAt + 60_000})
})
