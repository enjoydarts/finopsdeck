import assert from 'node:assert/strict'
import test from 'node:test'
import { collectProviderHistory, collectProviderPage, ProviderError } from '../src/index.ts'

const credentials = {apiKey:'upcloud-fixture-token'}
const asOf = '2026-11-01T00:00:00.000Z'
const origin = 'https://api.upcloud.com'
const current = '/1.3/account/billing/summary/2026-11'
const closed = '/1.3/account/billing/summary/2026-10'
const network = '/1.3/account/current_network_usage'
const resource = '001c2caa-00dc-4eff-9321-000000000000'

function vendor(routes: Readonly<Record<string, unknown>>, requests: string[] = []): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,origin)
    assert.equal(url.search,'')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer ' + credentials.apiKey)
    assert.equal(new Headers(init?.headers).get('accept'),'application/json')
    requests.push(url.pathname)
    assert.ok(Object.hasOwn(routes,url.pathname),url.pathname)
    const payload = routes[url.pathname]
    return payload instanceof Response ? payload : Response.json(payload)
  }
}

function usage(fields: Record<string, unknown>) {
  return {stats:{current_network_usage:fields}}
}

test('UpCloud keeps the account total independent of current and closed resource breakdowns', async () => {
  const report = {currency:'EUR',total_amount:15.12345,
    servers:{total_amount:9, server:{total_amount:9,resources:[
      {resource_id:resource,amount:9,details:[
        {amount:4,hours:10,plan:'2xCPU-4GB',zone:'fi-hel2',labels:[{key:'hidden',value:'fixture'}]},
        {amount:5,hours:45,plan:'4xCPU-8GB',zone:'de-fra1'}
      ]}
    ]}},
    managed_databases:{managed_database:{resources:[
      {resource_id:resource,amount:0},
      {resource_id:'09001a4d-b525-4ab8-835d-000000000000',details:[{amount:8}]}
    ]}},
    networks:{bandwidth:{total_amount:6.12345}}
  }
  const page = await collectProviderPage('upcloud',credentials,asOf,undefined,vendor({
    [current]:{...report,currency:'USD',total_amount:0},
    [closed]:report,
    [network]:usage({updated:'2026-10-31T23:00:00Z',total_sent_bytes:1})
  }))
  const amounts = page.observations.filter(point => point.kind === 'cost')
  assert.deepEqual(amounts.map(point => [point.metricId,point.value,point.currency,point.quality,point.coverage]),[
    ['upcloud.current_month_usage_cost','0','USD','estimated','account'],
    ['upcloud.monthly_resource_usage_cost','9','USD','estimated','resource'],
    ['upcloud.monthly_resource_usage_cost','0','USD','estimated','resource'],
    ['upcloud.monthly_usage_cost','15.12345','EUR','actual','account'],
    ['upcloud.monthly_resource_usage_cost','9','EUR','actual','resource'],
    ['upcloud.monthly_resource_usage_cost','0','EUR','actual','resource']
  ])
  assert.deepEqual(amounts.slice(4).map(point => [point.resourceId,point.costEvidence]),[
    ['resource/servers/server/' + resource,{serviceName:'server'}],
    ['resource/managed_databases/managed_database/' + resource,{serviceName:'managed_database'}]
  ])
  assert.equal(amounts[0]?.periodStart,'2026-11-01T00:00:00.000Z')
  assert.equal(amounts[0]?.periodEnd,'2026-12-01T00:00:00.000Z')
  assert.equal(amounts[1]?.periodStart,'2026-11-01T00:00:00.000Z')
  assert.equal(amounts[4]?.periodStart,'2026-10-01T00:00:00.000Z')
  assert.equal(amounts[4]?.periodEnd,'2026-11-01T00:00:00.000Z')
  assert.doesNotMatch(JSON.stringify(amounts),/hidden|fi-hel2|2xCPU-4GB/)
})

test('UpCloud preserves resource report duration independently of money and nested detail hours', async () => {
  const unused = '09001a4d-b525-4ab8-835d-000000000000'
  const onlyBreakdown = '127ee42a-8304-477c-84e1-000000000000'
  const page = await collectProviderPage('upcloud',credentials,asOf,undefined,vendor({
    [current]:{servers:{server:{resources:[
      {resource_id:resource,hours:1.125,amount:4,details:[{hours:42}]},
      {resource_id:onlyBreakdown,details:[{hours:2}]}
    ]}}},
    [closed]:{servers:{server:{resources:[{resource_id:unused,hours:0}]}}},
    [network]:usage({updated:'2026-10-31T23:00:00Z'})
  }))
  assert.deepEqual(page.observations.map(point => [
    point.metricId,point.unit,point.value,point.currency,point.quality,point.coverage,point.resourceId
  ]),[
    ['upcloud.monthly_resource_usage_seconds','seconds','4050',undefined,'actual','resource','resource/servers/server/' + resource],
    ['upcloud.monthly_resource_usage_seconds','seconds','0',undefined,'actual','resource','resource/servers/server/' + unused]
  ])
})

test('UpCloud imports exact completed months and omits absent amounts without substituting child totals', async () => {
  const requests: string[] = []
  const history = await collectProviderHistory('upcloud',credentials,'2026-10-31',asOf,vendor({
    [closed]:{currency:'EUR',servers:{total_amount:71,server:{resources:[{resource_id:resource,amount:0}]}}}
  },requests))
  assert.deepEqual(requests,[closed])
  assert.deepEqual(history.observations.map(point => [point.metricId,point.value,point.observedAt]),[
    ['upcloud.monthly_resource_usage_cost','0',asOf]
  ])
  const midMonth = await collectProviderHistory('upcloud',credentials,'2026-10-15',asOf,vendor({}))
  assert.deepEqual(midMonth.observations,[])
  const empty = await collectProviderHistory('upcloud',credentials,'2026-10-31',asOf,vendor({
    [closed]:{total_amount:0}
  }))
  assert.deepEqual(empty.observations,[])
})

test('UpCloud skips unsupported historical year labels and requests the first valid month label', async () => {
  const requests: string[] = []
  const fetcher = vendor({'/1.3/account/billing/summary/2000-01':{currency:'EUR',total_amount:0}},requests)
  assert.deepEqual((await collectProviderHistory('upcloud',credentials,'1999-12-31',asOf,fetcher)).observations,[])
  assert.equal((await collectProviderHistory('upcloud',credentials,'2000-01-31',asOf,fetcher)).observations[0]?.value,'0')
  assert.deepEqual(requests,['/1.3/account/billing/summary/2000-01'])
})

test('UpCloud preserves exact network bytes and uses the report timestamp across UTC month rollover', async () => {
  const report = new Response(
    '{"stats":{"current_network_usage":{"updated":"2026-10-31T23:00:00Z","total_sent_bytes":9007199254740993,"projected_monthly_quota_bytes":12,"hourly_quota_increase_bytes":0}}}',
    {headers:{'content-type':'application/json'}}
  )
  const page = await collectProviderPage('upcloud',credentials,asOf,undefined,vendor({
    [current]:{},[closed]:{},[network]:report
  }))
  const monthly = {start:'2026-10-01T00:00:00.000Z',end:asOf}
  assert.deepEqual(page.observations.map(point => [
    point.metricId,point.value,point.periodStart,point.periodEnd,point.quality,point.providerUpdatedAt
  ]),[
    ['upcloud.current_month_network_usage_bytes','9007199254740993',monthly.start,monthly.end,'actual','2026-10-31T23:00:00.000Z'],
    ['upcloud.projected_monthly_network_quota_bytes','12',monthly.start,monthly.end,'estimated','2026-10-31T23:00:00.000Z'],
    ['upcloud.network_quota_hourly_increase_bytes','0',undefined,undefined,'actual','2026-10-31T23:00:00.000Z']
  ])
})

test('UpCloud rejects malformed or duplicate resource charges', async () => {
  for (const report of [
    {currency:'???',total_amount:0},
    {currency:'EUR',total_amount:false},
    {currency:'EUR',total_amount:4,servers:{server:{resources:{}}}},
    {currency:'EUR',total_amount:4,servers:{server:{resources:[{resource_id:resource,amount:4},{resource_id:resource,amount:4}]}}}
  ]) {
    await assert.rejects(collectProviderHistory('upcloud',credentials,'2026-10-31',asOf,vendor({[closed]:report})),
      {code:'invalid_response'})
  }
})

test('UpCloud rejects a negative, fractional, or future network measurement', async () => {
  for (const fields of [
    {updated:'2026-10-31T23:00:00Z',total_sent_bytes:-1},
    {updated:'2026-10-31T23:00:00Z',accumulated_quota_bytes:0.5},
    {updated:'2026-11-01T00:00:01Z',total_sent_bytes:0}
  ]) {
    await assert.rejects(collectProviderPage('upcloud',credentials,asOf,undefined,vendor({
      [current]:{},[closed]:{},[network]:usage(fields)
    })),{code:'invalid_response'})
  }
})

test('UpCloud uses the receipt clock only for validating the latest network snapshot', async () => {
  const received = '2026-12-01T00:15:00.000Z'
  const page = await collectProviderPage('upcloud',credentials,'2026-11-30T23:59:00.000Z',undefined,vendor({
    [current]:{currency:'EUR',total_amount:4},[closed]:{currency:'EUR',total_amount:8},
    [network]:usage({updated:'2026-12-01T00:00:00Z',total_sent_bytes:0})
  }),() => received)
  assert.deepEqual(page.observations.map(point => [point.metricId,point.periodStart]),[
    ['upcloud.current_month_usage_cost','2026-11-01T00:00:00.000Z'],
    ['upcloud.monthly_usage_cost','2026-10-01T00:00:00.000Z'],
    ['upcloud.current_month_network_usage_bytes','2026-12-01T00:00:00.000Z']
  ])
  assert.equal(page.observations[2]?.observedAt,received)
})

test('UpCloud reports a missing month and optional network permission separately', async () => {
  const forbidden = Response.json({error:{error_code:'FORBIDDEN',error_message:'Network report denied'}},{status:403})
  const page = await collectProviderPage('upcloud',credentials,asOf,undefined,vendor({
    [current]:{currency:'EUR',total_amount:0},[closed]:{},[network]:forbidden
  }))
  assert.deepEqual(page.observations.map(point => [point.metricId,point.value]),[
    ['upcloud.current_month_usage_cost','0']
  ])
  assert.equal(page.error,undefined)
  assert.deepEqual(page.sources,[
    {id:'upcloud-current-month-summary',status:'available'},
    {id:'upcloud-previous-month-summary',status:'no_data'},
    {id:'upcloud-current-network-usage',status:'unavailable',error:'unauthorized'}
  ])
})

test('UpCloud rejects a partial response and surfaces rate-limit retry timing', async () => {
  await assert.rejects(collectProviderHistory('upcloud',credentials,'2026-10-31',asOf,vendor({
    [closed]:Response.json({currency:'EUR',total_amount:0},{status:206})
  })),{code:'invalid_response'})
  const before = Date.now()
  await assert.rejects(collectProviderHistory('upcloud',credentials,'2026-10-31',asOf,vendor({
    [closed]:Response.json({error:{error_code:'RATE_LIMIT',error_message:'try again'}},
      {status:429,headers:{'Retry-After':'60'}})
  })),(cause: unknown) => {
    assert.ok(cause instanceof ProviderError)
    assert.equal(cause.code,'rate_limited')
    assert.ok(cause.retryAt && cause.retryAt >= before + 60_000 && cause.retryAt <= Date.now() + 60_000)
    return true
  })
})
