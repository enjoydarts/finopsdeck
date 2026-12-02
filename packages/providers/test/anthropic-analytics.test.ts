import assert from 'node:assert/strict'
import { test } from 'node:test'
import { collectProviderHistory, findPlugin, providerHistoryFloor } from '../src/index.ts'

const asOf = '2026-11-30T12:00:00.000Z'
const starting_at = '2026-11-29T00:00:00.000Z'
const ending_at = '2026-11-30T00:00:00.000Z'
const terminal = {has_more:false, next_page:null, data_refreshed_at:ending_at}
const period = {starting_at, ending_at, group:{}}
const credentials = {apiKey:'synthetic-analytics-key'}

function collect(cost: unknown, usage: unknown, receivedAt?: () => string) {
  return collectProviderHistory('anthropic',credentials,'2026-11-29',asOf,async input => {
    const url = new URL(String(input))
    assert.equal(url.origin,'https://api.anthropic.com')
    assert.deepEqual(Object.fromEntries(url.searchParams),{limit:'1',starting_at,ending_at})
    if (url.pathname === '/v1/organizations/analytics/cost') return Response.json(cost)
    assert.equal(url.pathname,'/v1/organizations/analytics/usage')
    return Response.json(usage)
  },undefined,receivedAt)
}

test('Anthropic keeps empty exports and incomplete days out of observations', async () => {
  const unavailable = {observations:[],sources:[
    {id:'/v1/organizations/analytics/cost',status:'no_data'},
    {id:'/v1/organizations/analytics/usage',status:'no_data'}
  ]}
  for (const data_refreshed_at of [null,starting_at,ending_at]) {
    const empty = {...terminal,data_refreshed_at,data:[]}
    assert.deepEqual(await collect(empty,empty),unavailable)
  }
  const stale = {...terminal,data_refreshed_at:'2026-11-29T23:59:59.999Z'}
  const cost = {...stale,data:[{...period,cost:{amount:'100',currency:'USD',requests:1}}]}
  const usage = {...stale,data:[{...period,usage:{total_tokens:12}}]}
  assert.deepEqual(await collect(cost,usage),unavailable)
  const plugin = findPlugin('anthropic')!
  assert.deepEqual(await plugin.validate({now:asOf,resourceId:'account',http:{get:async()=>cost}}),{ok:true})
})

test('Anthropic restricts imports to whole documented UTC days', () => {
  assert.equal(providerHistoryFloor('anthropic',Date.parse(asOf)),'2026-01-01')
  assert.equal(providerHistoryFloor('anthropic',Date.UTC(2027,1,2)),'2026-02-02')
  assert.equal(providerHistoryFloor('anthropic',Date.UTC(2027,1,2,12)),'2026-02-03')
})

test('Anthropic history dates the requested day at report receipt and excludes an unrefreshed source', async () => {
  const watermark = '2026-12-01T00:00:00.500Z'
  const receipt = '2026-12-01T00:00:01.000Z'
  const cost = {...terminal,data_refreshed_at:watermark,data:[{...period,cost:{amount:'125',currency:'USD'}}]}
  const usage = {...terminal,data_refreshed_at:'2026-11-29T23:59:59.999Z',data:[{...period,usage:{output_tokens:12}}]}
  const page = await collect(cost,usage,()=>receipt)
  assert.deepEqual(page.observations.map(p=>[p.metricId,p.value,p.observedAt,p.periodStart,p.periodEnd,p.providerUpdatedAt]),[
    ['anthropic.daily_cost','1.25',receipt,starting_at,ending_at,watermark]
  ])
  assert.deepEqual(page.sources?.map(source=>source.status),['available','no_data'])
})

test('Anthropic retains fractional USD and reported zero with distinct request and token counts', async () => {
  const cost = {...terminal,data:[{...period,cost:{amount:'0.000001',list_amount:'4.000000',currency:'USD',requests:0}}]}
  const usage = {...terminal,data:[{...period,usage:{uncached_input_tokens:7,cache_creation:{ephemeral_5m_input_tokens:0},
    server_tool_use:{web_search_requests:0},requests:3,total_tokens:10}}]}
  const page = await collect(cost,usage)
  assert.equal(page.error,undefined)
  assert.deepEqual(Object.fromEntries(page.observations.map(row => [row.metricId,row.value])),{
    'anthropic.daily_cost':'0.00000001','anthropic.daily_requests':'0','anthropic.daily_uncached_input_tokens':'7',
    'anthropic.daily_ephemeral_5m_input_tokens':'0','anthropic.daily_web_search_requests':'0',
    'anthropic.daily_usage_requests':'3','anthropic.daily_total_tokens':'10'
  })
  assert.ok(page.observations.every(row => row.periodStart === starting_at && row.periodEnd === ending_at && row.providerUpdatedAt === ending_at))
  assert.equal(page.observations[0]?.currency,'USD')
  const empty = {...terminal,data:[],data_refreshed_at:null}
  const explicitZero = {...terminal,data:[{...period,cost:{amount:'0.000000',currency:'USD',requests:0}}]}
  const mixed = await collect(explicitZero,empty)
  assert.deepEqual(mixed.observations.map(row => row.value),['0','0'])
  assert.equal(mixed.error,undefined)
})

test('Anthropic rejects malformed or contradictory export metadata', async () => {
  for (const bad of [
    {...terminal,data:[],next_page:'unexpected'}, {...terminal,data:[],has_more:true},
    {...terminal,data:[],data_refreshed_at:'yesterday'}, {...terminal,data:[],data_refreshed_at:undefined},
    {...terminal,data:undefined,data_refreshed_at:null}, {...terminal,data:[period],data_refreshed_at:null}
  ]) await assert.rejects(collect(bad,bad),{code:'invalid_response'})
})

test('Anthropic propagates denied reads, rate limits and upstream failures', async () => {
  for (const [status,code] of [[401,'unauthorized'],[403,'unauthorized'],[429,'rate_limited'],[500,'upstream_error']] as const) {
    const deadline = Date.UTC(2027,0,1)
    await assert.rejects(collectProviderHistory('anthropic',credentials,'2026-11-29',asOf,async () =>
      new Response(null,{status,headers:{'retry-after':new Date(deadline).toUTCString()}})),
    status === 429 ? {code,retryAt:deadline} : {code})
  }
})

test('an organization total rejects grouped rows and retains reported cost when its request count is null',async()=>{
  const cost = {amount:'0.50',currency:'USD',requests:null}
  const empty = {...terminal,data:[]}
  const eligible = await collect({...terminal,data:[{...period,cost}]},empty)
  assert.deepEqual(eligible.observations.map(p=>[p.metricId,p.value]),[['anthropic.daily_cost','0.005']])
  const grouped = {...period,group:{model:'model-a'}}
  await assert.rejects(collect({...terminal,data:[{...grouped,cost}]},
    {...terminal,data:[{...grouped,usage:{output_tokens:10}}]}),{code:'invalid_response'})
})
