import assert from 'node:assert/strict'
import test from 'node:test'
import { collectProviderHistory, collectProviderPage } from '../src/index.ts'

const key = {apiKey:'fixture-runpod'}
const now = '2028-03-01T00:00:00.000Z'
const range = {startTime:'2028-02-29T00:00:00Z',endTime:'2028-03-01T00:00:00Z'}
const balance = '/v2/billing/balance'
const limits = '/v2/account/limits'
const billing = '/v2/billing'
const prepaid = {balanceAmount:0,billingMode:'PREPAID'}
const quota = {spendRate:{current:0.125,limit:0},serverlessWorkers:{limit:0}}

function report(values:Record<string,unknown>, totals = values) {
  return {records:[{...range,...values}],metadata:{query:{...range,bucketSize:'day'},recordCount:1,totals}}
}

const details = [
  ['pods','podId','uniquePodCount','daily_pod_resource_cost','pod'],
  ['serverless','serverlessId','uniqueServerlessCount','daily_serverless_resource_cost','serverless'],
  ['network-volumes','networkVolumeId','uniqueNetworkVolumeCount','daily_network_volume_resource_cost','network-volume'],
  ['clusters','clusterId','uniqueClusterCount','daily_cluster_resource_cost','cluster']
] as const
function resourceReport(countKey:string, records:Record<string,unknown>[], total:number) {
  return {records:records.map(row => ({...range,...row})),metadata:{query:{...range,bucketSize:'day'},
    recordCount:records.length,[countKey]:records.length,totals:{totalAmount:total}}}
}

function vendor(routes:Record<string,unknown>, calls:string[] = []):typeof fetch {
  return async (input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,'https://api.runpod.io')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('authorization'),'Bearer fixture-runpod')
    assert.equal(headers.get('x-team-id'),null)
    assert.equal(headers.get('accept'),'application/json')
    if (url.pathname !== balance && url.pathname !== limits) {
      assert.deepEqual(Object.fromEntries(url.searchParams),{bucketSize:'day',startTime:'2028-02-29T00:00:00.000Z',endTime:now})
    } else assert.equal(url.search,'')
    calls.push(url.pathname)
    const family = details.find(([suffix]) => url.pathname === billing + '/' + suffix)
    if (family && !Object.hasOwn(routes,url.pathname)) return Response.json(resourceReport(family[2],[],0))
    assert.ok(Object.hasOwn(routes,url.pathname),url.pathname)
    const payload = routes[url.pathname]
    return payload instanceof Response ? payload : Response.json(payload)
  }
}
const history = (payload:unknown) => collectProviderHistory('runpod',key,'2028-02-29',now,vendor({[billing]:payload}))

test('Runpod distinguishes prepaid funds, daily spend, and native hourly rate and capacity limits', async () => {
  const calls:string[] = []
  const page = await collectProviderPage('runpod',key,now,undefined,vendor({
    [balance]:prepaid,[billing]:report({totalAmount:2.125,podGpuAmount:-0.125,serverlessGpuAmount:3,serverlessFeeAmount:0}),[limits]:quota
  },calls))
  assert.deepEqual(calls.sort(),[balance,billing,limits,...details.map(([suffix]) => billing + '/' + suffix)].sort())
  assert.equal(page.error,undefined)
  const amounts = Object.fromEntries(page.observations.map(point => [point.metricId,[point.value,point.kind,point.unit,point.currency]]))
  assert.deepEqual(amounts,{
    'runpod.daily_cost':['2.125','cost','money','USD'],
    'runpod.daily_pod_gpu_cost':['-0.125','gauge','money','USD'],
    'runpod.daily_serverless_gpu_cost':['3','gauge','money','USD'],
    'runpod.account_balance':['0','balance','money','USD'],
    'runpod.current_spend_rate':['0.125','gauge','money_per_hour','USD'],
    'runpod.spend_rate_limit':['0','limit','money_per_hour','USD'],
    'runpod.serverless_worker_limit':['0','limit','count',undefined]
  })
  assert.ok(page.observations.every(row => row.resourceId === 'account' && row.coverage === 'account'))
})

test('Runpod suppresses postpaid balances and unlimited caps, preserves a signed reported cost and explicit zero', async () => {
  const page = await collectProviderPage('runpod',key,now,undefined,vendor({
    [balance]:{billingMode:'POSTPAID',balanceAmount:0},[billing]:report({totalAmount:-2,podDiskAmount:0}),
    [limits]:{spendRate:{current:0,limit:null},serverlessWorkers:{limit:null}}
  }))
  assert.equal(page.error,undefined)
  assert.deepEqual(page.observations.map(row => [row.metricId,row.value]),[
    ['runpod.daily_cost','-2'],['runpod.daily_pod_disk_cost','0'],['runpod.current_spend_rate','0']
  ])
})

test('Runpod returns a single closed day and withholds conflicting daily records', async () => {
  const clean = report({totalAmount:0,podGpuAmount:0})
  const page = await history(clean)
  assert.equal(page.observations[0]?.periodStart,'2028-02-29T00:00:00.000Z')
  assert.equal(page.observations[0]?.periodEnd,now)
  for (const broken of [
    {...clean,metadata:{...clean.metadata,recordCount:2}},
    {...clean,metadata:{...clean.metadata,query:{...range,bucketSize:'month'}}},
    {...clean,records:[{...clean.records[0],startTime:'2028-02-28T00:00:00Z'}]},
    {...clean,records:[{...clean.records[0],endTime:'2028-03-01T00:00:00.000000001Z'}]},
    {...clean,records:[...clean.records,...clean.records]},
    report({totalAmount:3},{totalAmount:4}),report({totalAmount:3,podGpuAmount:2},{totalAmount:3,podGpuAmount:1}),
    {...clean,pagination:{hasNextPage:true,nextCursor:'pending'}},report({totalAmount:'not a number'}),{...clean,records:[],metadata:{...clean.metadata,recordCount:0,totals:{totalAmount:2}}}
  ]) await assert.rejects(history(broken),{code:'invalid_response'})
  const empty = await history({records:[],metadata:{...clean.metadata,recordCount:0,totals:{totalAmount:0}}})
  assert.deepEqual(empty.observations,[])
  await assert.rejects(collectProviderHistory('runpod',key,'2028-03-01',now,async () => assert.fail()),{code:'invalid_timestamp'})
  await assert.rejects(collectProviderHistory('runpod',key,'2028-02-29',now,async () => assert.fail(),'next'),{code:'unsupported_cursor'})
})

test('Runpod retains daily spend with an organization balance 404 or an optional account limits 403', async () => {
  const denied = await collectProviderPage('runpod',key,now,undefined,vendor({
    [billing]:report({totalAmount:0}),[balance]:new Response(null,{status:404}),[limits]:new Response(null,{status:403})
  }))
  assert.equal(denied.error,undefined)
  assert.deepEqual(denied.observations.map(row => row.metricId),['runpod.daily_cost'])
  assert.deepEqual(denied.sources?.map(source => [source.id,source.status]),[
    ['runpod-daily-billing','available'],['runpod-prepaid-balance','no_data'],['runpod-account-limits','unavailable'],
    ...details.map(([suffix]) => ['runpod-daily-' + suffix,'no_data'])
  ])
  for (const status of [401,403,429,500]) {
    await assert.rejects(history(new Response(null,{status,headers:{'retry-after':'60'}})),
      {code:status === 429 ? 'rate_limited' : status === 500 ? 'upstream_error' : 'unauthorized'})
  }
})

test('Runpod distinguishes absent values, zero, malformed account objects, and rate-limit retry deadlines', async () => {
  const noValues = await collectProviderPage('runpod',key,now,undefined,vendor({
    [billing]:report({totalAmount:0}),[balance]:{billingMode:'PREPAID',balanceAmount:null},
    [limits]:{spendRate:{current:null},serverlessWorkers:{}}
  }))
  assert.deepEqual(noValues.observations.map(row => row.metricId),['runpod.daily_cost'])
  for (const bad of [{spendRate:{current:-1,limit:0},serverlessWorkers:{limit:2}},
    {spendRate:{current:0,limit:5},serverlessWorkers:{limit:1.5}}]) {
    const page = await collectProviderPage('runpod',key,now,undefined,vendor({[billing]:report({totalAmount:2}),[balance]:prepaid,[limits]:bad}))
    assert.equal(page.error,'invalid_response')
    assert.deepEqual(page.observations.map(row => row.metricId),['runpod.daily_cost','runpod.account_balance'])
  }
  const partial = await collectProviderPage('runpod',key,now,undefined,vendor({
    [billing]:report({totalAmount:1}),[balance]:{billingMode:'UNKNOWN',balanceAmount:0},
    [limits]:new Response(null,{status:429,headers:{'retry-after':'90'}})
  }))
  assert.equal(partial.error,'rate_limited')
  assert.ok(partial.retryAt)
})

test('Runpod collects one unfiltered report per resource family and checks resource identity and coverage', async () => {
  const calls:string[] = []
  const routes = Object.fromEntries(details.map(([suffix,id,countKey]) => [billing + '/' + suffix,
    resourceReport(countKey,[{[id]:'shared/id',totalAmount:2.01},{[id]:'other',totalAmount:-0.01}],2)]))
  const page = await collectProviderHistory('runpod',key,'2028-02-29',now,vendor({...routes,[billing]:report({totalAmount:8})},calls))
  assert.equal(page.error,undefined)
  assert.equal(calls.length,5)
  assert.equal(page.observations.filter(row => row.kind === 'cost').length,1)
  for (const [, , ,metric,prefix] of details) {
    const rows = page.observations.filter(row => row.metricId === 'runpod.' + metric)
    assert.deepEqual(rows.map(row => [row.resourceId,row.value]),[[prefix + '/shared%2Fid','2.01'],[prefix + '/other','-0.01']])
    assert.ok(rows.every(row => row.currency === 'USD' && row.kind === 'gauge' && row.coverage === 'resource' && row.periodEnd === now))
  }
})

test('Runpod discards an entire malformed or oversized resource report independently of other spend', async () => {
  const good = resourceReport('uniquePodCount',[{podId:'p',totalAmount:2}],2)
  for (const bad of [
    {...good,metadata:{...good.metadata,query:{...good.metadata.query,podId:'p'}}},
    {...good,metadata:{...good.metadata,uniquePodCount:2}},
    {...good,metadata:{...good.metadata,totals:{totalAmount:3}}},
    {...good,records:[{...good.records[0],startTime:'2028-02-28T00:00:00Z'}]},
    {...good,pagination:{hasNextPage:true,nextCursor:'p2'}},
    resourceReport('uniquePodCount',[{podId:'duplicate',totalAmount:0},{podId:'duplicate',totalAmount:1}],1),
    resourceReport('uniquePodCount',[{podId:'valid',totalAmount:0},{totalAmount:1}],1),
    new Response('a'.repeat(262145),{headers:{'content-type':'application/json'}})
  ]) {
    const page = await collectProviderHistory('runpod',key,'2028-02-29',now,vendor({
      [billing]:report({totalAmount:5}),[billing + '/pods']:bad,[billing + '/clusters']:resourceReport('uniqueClusterCount',[{clusterId:'c',totalAmount:0}],0)
    }))
    assert.equal(page.error,bad instanceof Response ? 'response_too_large' : 'invalid_response')
    assert.deepEqual(page.observations.map(row => row.metricId),['runpod.daily_cost','runpod.daily_cluster_resource_cost'])
  }
})

test('Runpod refreshes only successful report families when a cap becomes unlimited or a resource disappears', async () => {
  const page = await collectProviderPage('runpod',key,now,undefined,vendor({
    [billing]:report({totalAmount:0}),[balance]:new Response(null,{status:404}),
    [limits]:{spendRate:{current:0,limit:null},serverlessWorkers:{limit:null}},
    [billing + '/pods']:new Response(null,{status:500})
  }))
  const refreshed = new Set(page.refreshMetricIds)
  for (const metric of ['account_balance','daily_cost','daily_serverless_fee','current_spend_rate',
    'spend_rate_limit','serverless_worker_limit','daily_cluster_resource_cost']) {
    assert.ok(refreshed.has('runpod.' + metric),metric)
  }
  assert.equal(refreshed.has('runpod.daily_pod_resource_cost'),false)
  assert.ok(page.observations.every(row => row.kind !== 'limit' && row.kind !== 'balance'))
})

test('Runpod resource rows cannot replace an unavailable account total and retain exact native decimals', async () => {
  const payload = JSON.stringify(resourceReport('uniquePodCount',[{podId:'p',totalAmount:1}],1))
    .replaceAll('"totalAmount":1','"totalAmount":9007199254740993.123456789')
  const page = await collectProviderHistory('runpod',key,'2028-02-29',now,vendor({
    [billing]:new Response(null,{status:403}),[billing + '/pods']:new Response(payload,{headers:{'content-type':'application/json'}})
  }))
  assert.equal(page.error,'unauthorized')
  assert.deepEqual(page.observations.map(row => [row.metricId,row.value,row.kind]),[
    ['runpod.daily_pod_resource_cost','9007199254740993.123456789','gauge']
  ])
})
