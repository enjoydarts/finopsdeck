import assert from 'node:assert/strict'
import {test} from 'node:test'
import {collectProviderHistory, collectProviderPage, providerHistoryCadence} from '../src/index.ts'

const organizationId = 'a0000000-1111-4111-8111-000000000001'
const warehouseId = 'a0000000-1111-4111-8111-000000000002'
const serviceId = 'a0000000-1111-4111-8111-000000000003'
const clickPipeId = 'a0000000-1111-4111-8111-000000000004'
const balanceId = 'a0000000-1111-4111-8111-000000000005'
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

const report = (result: unknown) => Response.json({status:200,result})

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
