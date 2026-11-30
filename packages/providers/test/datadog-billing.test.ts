import assert from 'node:assert/strict'
import {test} from 'node:test'
import {collectDatadogBilling} from '../datadog/adapter.ts'
import {findProvider} from '../src/catalog.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'
import {discoverConnectionCapabilities,findPlugin,providerHistoryCadence} from '../src/index.ts'
import {parseLosslessJson} from '../../plugin-sdk/src/index.ts'

const now = '2026-11-30T12:00:00Z'
const credentials = {apiKey:'fixture',site:'datadoghq.eu',billingCurrency:'EUR'}
const manifest = findProvider('datadog')!
const dates = {current:'2026-11-01T00:00:00Z',previous:'2026-10-01T00:00:00Z'}
function row(date:string, extra:Record<string,unknown> = {}, projected = false) {
  return {type:projected ? 'projected_cost' : 'cost_by_org',attributes:{date,public_id:'parent',...extra}}
}
function run(handler:(url:URL) => unknown, date?:string, asOf=now, fields=credentials) {
  return collectDatadogBilling(manifest,fields,asOf,async (input,init) => {
    const req = new Request(input,init)
    const url = new URL(req.url)
    assert.equal(url.origin,'https://api.' + fields.site)
    assert.equal(req.redirect,'manual')
    assert.equal(req.method,'GET')
    assert.equal(req.headers.get('authorization'),'Bearer fixture')
    const response = handler(url)
    return response instanceof Response ? response : Response.json(response)
  },date)
}

test('Datadog reads exact monthly parent, sub-organization, product charge and forecast amounts independently',async () => {
  const requests: string[] = []
  const page = await run(url => {
    requests.push(url.pathname)
    assert.equal(url.searchParams.has('include_connected_accounts'),false)
    const route = url.pathname.split('/').at(-1)
    if (route === 'projected_cost') {
      assert.deepEqual([...url.searchParams],[['view','summary']])
      return {data:[row(dates.current,{projected_total_cost:100,total_cost:999},true)]}
    }
    const month = route === 'historical_cost' ? '2026-10' : '2026-11'
    assert.equal(url.searchParams.get('start_month'),month)
    assert.equal(url.searchParams.get('end_month'),month)
    if (route === 'estimated_cost') return {data:[row(dates.current,{total_cost:25})]}
    if (url.searchParams.get('view') === 'sub-org') return {data:[row(dates.previous,{public_id:'org1',org_name:'QA',total_cost:8})]}
    // Keep the SDK's original JSON numeric tokens even past JS floating-point precision.
    return new Response('{"data":[{"type":"cost_by_org","attributes":{"public_id":"parent","date":"2026-10-15T12:00:00Z","total_cost":11.123456789012345678,"charges":[{"product_name":"hosts","charge_type":"committed","cost":1.000000000000000001},{"product_name":"hosts","charge_type":"committed","cost":-0.000000000000000002},{"product_name":"hosts","charge_type":"on_demand","cost":0}]}}]}',{headers:{'content-type':'application/json'}})
  })
  assert.equal(requests.length,4)
  assert.equal(page.error,undefined)
  assert.deepEqual(page.observations.map(p => [p.metricId.slice(8),p.value,p.quality,p.coverage]),[
    ['historical_cost','11.123456789012345678','actual','account'],
    ['historical_product_cost','0.999999999999999999','actual','resource'],
    ['historical_product_cost','0','actual','resource'],['historical_org_cost','8','actual','resource'],
    ['estimated_cost','25','estimated','account'],['projected_cost','100','estimated','account']
  ])
  assert.ok(page.observations.every(p => p.currency === 'EUR' && p.costEvidence?.billingAccountId === 'datadoghq.eu/parent'))
  assert.ok(page.resources?.some(r => r.id === 'sub-org/org1' && r.name === 'QA'))
  const records = await mapCostRecords('datadog','test',page.observations)
  assert.deepEqual(records.map(r => [r.metricId,r.reportedCost,r.estimatedCost,r.billedCost,r.effectiveCost]),[
    ['datadog.historical_cost','11.123456789012345678',null,null,null],['datadog.estimated_cost',null,'25',null,null]
  ])
})

test('Datadog backfills at month end only, respects calendar retention and uses publication timing across years',async () => {
  const noRequest = () => assert.fail('unexpected request')
  for (const day of ['2026-10-15','2025-08-31']) assert.deepEqual((await run(noRequest,day)).observations,[])
  await assert.rejects(run(noRequest,'2026-11-30'),{code:'invalid_timestamp'})
  const calls: string[] = []
  for (const [date,asOf,month] of [['2025-09-30',now,'2025-09'],[undefined,'2027-01-15T23:59:59Z','2026-11'],
    [undefined,'2027-01-16T00:00:00Z','2026-12']] as const) {
    await run(url => {
      if (url.pathname.endsWith('historical_cost')) {
        assert.equal(url.searchParams.get('start_month'),month)
        calls.push(month)
      } else assert.equal(date,undefined)
      return {data:[]}
    },date,asOf)
  }
  assert.equal(calls.length,6)
})

test('Datadog preserves zero and skips unknown amounts without publishing incomplete charge groups',async () => {
  const page = await run(url => url.searchParams.get('view') === 'sub-org' ? {data:[]} : {data:[row(dates.previous,{
    total_cost:0,charges:[{product_name:'hosts',charge_type:'committed',cost:1},{product_name:'hosts',charge_type:'committed',cost:null}]
  })]},'2026-10-31')
  assert.deepEqual(page.observations.map(p => p.value),['0'])
  assert.equal(page.sources?.find(s => s.id === 'historical_product_cost')?.status,'no_data')
  assert.equal(page.sources?.find(s => s.id === 'historical_org_cost')?.status,'no_data')
})

test('Datadog rejects duplicate summary and suborg rows, wrong dates, and mixed parent accounts',async () => {
  for (const invalid of ['duplicate','foreign','date']) {
    const page = await run(url => {
      const org = row(dates.previous,{public_id:'child',account_public_id:'account1',total_cost:2})
      if (url.searchParams.get('view') === 'summary') return {data:[row(dates.previous,{account_public_id:'account1',total_cost:4})]}
      if (invalid === 'duplicate') return {data:[org,org]}
      if (invalid === 'date') return {data:[row(dates.current,{total_cost:3})]}
      return {data:[row(dates.previous,{public_id:'child',account_public_id:'another',total_cost:2})]}
    },'2026-10-31')
    assert.equal(page.error,'invalid_response')
    assert.deepEqual(page.observations.map(p => p.metricId),['datadog.historical_cost'])
  }
  const item = row(dates.previous,{total_cost:1})
  const repeated = await run(url => url.searchParams.get('view') === 'summary' ? {data:[item,item]} : {data:[]},'2026-10-31')
  assert.equal(repeated.error,'invalid_response')
  assert.equal(repeated.observations.length,0)
})

test('Datadog preserves independent estimates and retry hints when historical reads fail',async () => {
  const page = await run(url => {
    if (url.pathname.endsWith('historical_cost')) return new Response('',{status:429,headers:{'retry-after':'60'}})
    if (url.pathname.endsWith('projected_cost')) return {data:[]}
    return {data:[row(dates.current,{total_cost:0})]}
  })
  assert.equal(page.error,'rate_limited')
  assert.ok(page.retryAt)
  assert.deepEqual(page.observations.map(p => p.value),['0'])
  assert.deepEqual(page.refreshMetricIds,['datadog.estimated_cost','datadog.projected_cost'])
  await assert.rejects(run(() => new Response('',{status:403})),{code:'unauthorized'})
  await assert.rejects(run(() => new Response('',{status:503})),{code:'upstream_error'})
})

test('Datadog requires a real source currency and an exact provider site before any requests',async () => {
  for (const fields of [{...credentials,billingCurrency:''},{...credentials,billingCurrency:'AAA'},
    {...credentials,site:'api.datadoghq.eu'},{...credentials,site:'datadoghq.eu.example.org'}]) {
    await assert.rejects(run(() => assert.fail('unexpected request'),undefined,now,fields),{code:'invalid_credentials'})
  }
})

test('Datadog registered SDK projection requires a source currency and preserves estimated quality',async () => {
  assert.equal(providerHistoryCadence('datadog'),'month')
  const plugin = findPlugin('datadog')!
  const ctx = {now,resourceId:'account',http:{get:async () => parseLosslessJson(JSON.stringify({data:[
    row(dates.current,{projected_total_cost:23.5},true)
  ]}))}}
  await assert.rejects(plugin.collect(ctx,'snapshot'),{code:'invalid_credentials'})
  const page = await plugin.collect({...ctx,billingCurrency:'JPY'},'snapshot')
  assert.deepEqual(page.observations.map(p => [p.kind,p.value,p.currency,p.quality]),[['gauge','23.5','JPY','estimated']])
})

test('Datadog identifies the MTD estimate and its exact API source in the cost record',async () => {
  const page = await run(url => url.pathname.endsWith('/estimated_cost') ?
    {data:[row(dates.current,{total_cost:25})]} : {data:[]})
  const [cost] = await mapCostRecords('datadog','test',page.observations)
  assert.equal(cost?.grain,'month_to_date')
  assert.equal(cost.sourceRef,'https://docs.datadoghq.com/api/latest/usage-metering/get-estimated-cost-across-your-account/')
  assert.equal(cost.estimatedCost,'25')
  assert.equal(cost.billedCost,null)
  assert.equal(cost.effectiveCost,null)
})

test('Datadog defers retry until its rate limit reset measured in seconds',async () => {
  const before = Date.now()
  const page = await run(url => url.pathname.endsWith('/projected_cost') ?
    new Response('',{status:429,headers:{'X-RateLimit-Reset':'120'}}) : {data:[]})
  assert.equal(page.error,'rate_limited')
  assert.ok(page.retryAt && page.retryAt >= before + 120_000 && page.retryAt <= Date.now() + 120_000)
})

test('Datadog uses one confirmed summary organization across a collection when the historical summary omits its optional organization ID',async () => {
  const page = await run(url => {
    if (url.searchParams.get('view') === 'sub-org') {
      return {data:[row(dates.previous,{public_id:'child',account_public_id:'account1',total_cost:5})]}
    }
    if (url.pathname.endsWith('/historical_cost')) {
      return {data:[row(dates.previous,{public_id:undefined,account_public_id:'account1',total_cost:5})]}
    }
    if (url.pathname.endsWith('/estimated_cost')) return {data:[row(dates.current,{account_public_id:'account1',total_cost:7})]}
    return {data:[]}
  })
  assert.deepEqual(page.observations.map(p => p.costEvidence?.billingAccountId),
    ['datadoghq.eu/parent','datadoghq.eu/parent','datadoghq.eu/parent'])
})

test('Datadog keeps an unavailable allocation report from constraining an independent estimate',async () => {
  const page = await run(url => {
    if (url.searchParams.get('view') === 'sub-org') {
      const child = row(dates.previous,{public_id:'child',account_public_id:'foreign',total_cost:3})
      return {data:[child,child]}
    }
    if (url.pathname.endsWith('/estimated_cost')) return {data:[row(dates.current,{account_public_id:'ours',total_cost:7})]}
    return {data:[]}
  })
  assert.equal(page.error,'invalid_response')
  assert.deepEqual(page.observations.map(p => [p.metricId,p.value]),[['datadog.estimated_cost','7']])
})

test('Datadog leaves cross-connection identity unknown when every summary omits its parent organization ID',async () => {
  const page = await run(url => url.searchParams.get('view') === 'summary' ?
    {data:[row(dates.previous,{public_id:undefined,account_public_id:'account1',total_cost:5})]} : {data:[]},'2026-10-31')
  const [cost] = await mapCostRecords('datadog','test',page.observations)
  assert.equal(cost?.reportedCost,'5')
  assert.equal(cost.billingAccountKey,null)
})

test('Datadog treats a projected cost as billing evidence in both discovery entry points',async () => {
  const response = {data:[row(dates.current,{projected_total_cost:3},true)]}
  const page = await run(url => url.pathname.endsWith('/projected_cost') ? response : {data:[]})
  const capabilities = discoverConnectionCapabilities('datadog',page)
  assert.equal(capabilities.billing,'supported')
  assert.equal(capabilities.usage,'unknown')
  const plugin = findPlugin('datadog')!
  const discovered = await plugin.discover({now,resourceId:'account',billingCurrency:'EUR',
    http:{get:async () => parseLosslessJson(JSON.stringify(response))}})
  assert.deepEqual(discovered.capabilities,['cost'])
})

test('Datadog distinguishes accessible empty billing reports from explicit access denial',async () => {
  const empty = await run(() => ({data:[]}))
  assert.equal(discoverConnectionCapabilities('datadog',empty).billing,'supported')
  const denied = discoverConnectionCapabilities('datadog',{
    observations:[],sources:[{id:'historical_cost',status:'unavailable',error:'unauthorized'}]})
  assert.equal(denied.billing,'permission_required')
  assert.equal(denied.usage,'unknown')
})
