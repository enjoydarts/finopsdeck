import assert from 'node:assert/strict'
import {test} from 'node:test'
import {object, parseLosslessJson} from '../../plugin-sdk/src/index.ts'
import {anthropicLegacyCost, anthropicLegacyUsage} from '../src/anthropic-legacy.ts'
import {findProvider} from '../src/catalog.ts'
import {observations} from '../src/collectors.ts'
import {collectProviderPage} from '../src/index.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'

const starting_at = '2026-11-29T00:00:00Z'
const ending_at = '2026-11-30T00:00:00Z'
const ctx = {manifest:findProvider('anthropic')!,asOf:'2026-11-30T12:00:00.000Z',resourceId:'account'}
const bucket = (results:unknown[]) => ({starting_at,ending_at,results})
const page = (results:unknown[]) => ({data:[bucket(results)],has_more:false,next_page:null})

function collect(adapter:typeof anthropicLegacyUsage, payload:unknown) {
  const raw = adapter.decode(object(parseLosslessJson(JSON.stringify(payload))),ctx)
  return raw.length ? observations(ctx,raw) : []
}

test('legacy Admin cost reads only the report amount and preserves fractional cents and zero',() => {
  assert.equal(anthropicLegacyCost.path,'/v1/organizations/cost_report?bucket_width=1d&limit=1')
  for (const [amount,expected] of [['-123.78912','-1.2378912'],['0','0']]) {
    const [row,...extra] = collect(anthropicLegacyCost,page([{amount,currency:'USD',workspace_id:null}]))
    assert.deepEqual(extra,[])
    assert.deepEqual([row?.metricId,row?.value,row?.currency,row?.periodStart,row?.periodEnd],[
      'anthropic.daily_cost',expected,'USD','2026-11-29T00:00:00.000Z','2026-11-30T00:00:00.000Z'
    ])
    assert.equal(row?.providerUpdatedAt,undefined)
    assert.deepEqual(row?.costEvidence,{reportSource:'anthropic-console-cost-report'})
  }
})

test('legacy Admin usage retains measured counters and omits unsupported beta-only fields',() => {
  assert.equal(anthropicLegacyUsage.path,'/v1/organizations/usage_report/messages?bucket_width=1d&limit=1')
  const counters = {uncached_input_tokens:123,output_tokens:2,cache_read_input_tokens:0,
    cache_creation:{ephemeral_5m_input_tokens:14,ephemeral_1h_input_tokens:1},server_tool_use:{web_search_requests:3}}
  const rows = collect(anthropicLegacyUsage,page([counters]))
  assert.deepEqual(Object.fromEntries(rows.map(row => [row.metricId,row.value])),{
    'anthropic.daily_uncached_input_tokens':'123','anthropic.daily_output_tokens':'2','anthropic.daily_cache_read_input_tokens':'0',
    'anthropic.daily_ephemeral_5m_input_tokens':'14','anthropic.daily_ephemeral_1h_input_tokens':'1','anthropic.daily_web_search_requests':'3'
  })
  assert.deepEqual(collect(anthropicLegacyUsage,page([{output_tokens:0,cache_creation:null,server_tool_use:{}}]))
    .map(row => [row.metricId,row.value]),[['anthropic.daily_output_tokens','0']])
  assert.ok(rows.every(row => row.providerUpdatedAt === undefined))
})

test('legacy Admin reports require a terminal ungrouped bucket for the requested day',() => {
  for (const adapter of [anthropicLegacyUsage,anthropicLegacyCost]) {
    assert.deepEqual(collect(adapter,page([])),[])
    for (const malformed of [
      {data:[],has_more:false,next_page:null}, {...page([]),has_more:true,next_page:'another'}, {...page([]),next_page:'another'},
      {...page([]),data:[{...bucket([]),starting_at:ending_at}]},
      {...page([]),data:[{...bucket([]),ending_at:starting_at}]},
      {...page([]),data:[{...bucket([]),results:null}]}, {...page([]),data:[bucket([]),bucket([])]},
      page([{},{}])
    ]) assert.throws(()=>collect(adapter,malformed),{code:'invalid_response'})
  }
  for (const row of [{amount:'1',currency:'EUR'},{amount:'x',currency:'USD'},{currency:'USD'}]) {
    assert.throws(()=>collect(anthropicLegacyCost,page([row])),{code:'invalid_response'})
  }
  assert.throws(()=>collect(anthropicLegacyUsage,page([{output_tokens:-1}])),{code:'invalid_response'})
})

test('legacy Admin rejects a single grouped item presented as an organization total',() => {
  const common = ['context_window','inference_geo','model','service_tier','speed','workspace_id']
  for (const field of [...common,'cost_type','description','token_type']) {
    assert.throws(()=>collect(anthropicLegacyCost,page([{amount:'123.45',currency:'USD',workspace_id:null,[field]:'group'}])),
      {code:'invalid_response'})
  }
  for (const field of [...common,'account_id','api_key_id','service_account_id']) {
    assert.throws(()=>collect(anthropicLegacyUsage,page([{output_tokens:12,workspace_id:null,[field]:'group'}])),
      {code:'invalid_response'})
  }
})

const prefix = '/v1/organizations/'
const betaCost = prefix + 'analytics/cost'
const betaUsage = prefix + 'analytics/usage'
const oldCost = prefix + 'cost_report'
const oldUsage = prefix + 'usage_report/messages'
const testKey = 'sk-ant-admin01-synthetic'

function runReports(key:string, routes:Record<string,number | object>) {
  const calls:string[] = []
  const result = collectProviderPage('anthropic',{apiKey:key},ctx.asOf,undefined,async (input,init) => {
    const url = new URL(String(input))
    calls.push(url.pathname)
    const beta = url.pathname === betaCost || url.pathname === betaUsage
    assert.equal(url.origin,'https://api.anthropic.com')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('x-api-key'),key)
    assert.equal(headers.get('authorization'),null)
    assert.equal(headers.get('anthropic-version'),beta ? '2026-10-21' : '2023-06-01')
    assert.equal(headers.get('anthropic-beta'),beta ? 'analytics-usage-cost-2026-08-24' : null)
    assert.deepEqual(Object.fromEntries(url.searchParams),{
      limit:'1',starting_at:'2026-11-29T00:00:00.000Z',ending_at:'2026-11-30T00:00:00.000Z',...(!beta ? {bucket_width:'1d'} : {})
    })
    const body = routes[url.pathname]
    assert.ok(body)
    return typeof body === 'number' ? new Response(null,{status:body}) : Response.json(body)
  })
  return {result,calls}
}

test('a Console Admin key reads each legacy report once only after its analytics route returns 404',async () => {
  for (const amount of ['0.000001','0',null]) {
    const {result,calls} = runReports(testKey,{
      [betaCost]:404,[betaUsage]:404,
      [oldCost]:page(amount === null ? [] : [{amount,currency:'USD'}]),
      [oldUsage]:page(amount === null ? [] : [{uncached_input_tokens:0}])
    })
    const collected = await result
    assert.equal(collected.error,undefined)
    assert.deepEqual(collected.sources,[oldCost,oldUsage].map(id=>({id,status:amount === null ? 'no_data' : 'available'})))
    assert.deepEqual(calls.sort(),[betaCost,betaUsage,oldCost,oldUsage].sort())
    assert.deepEqual(collected.observations.map(row => [row.metricId,row.value]),amount === null ? [] : [
      ['anthropic.daily_cost',amount === '0' ? '0' : '0.00000001'],['anthropic.daily_uncached_input_tokens','0']
    ])
    const records = await mapCostRecords('anthropic','test',collected.observations)
    if (amount === null) assert.deepEqual(records,[])
    else assert.equal(records[0]?.sourceRef,'https://platform.claude.com/docs/en/api/beta/organization/cost_report/retrieve')
  }
})

test('successful analytics responses stay independent of a fallback on the other report',async () => {
  const complete = {has_more:false,next_page:null,data_refreshed_at:ending_at}
  const cost = {...complete,data:[{starting_at,ending_at,group:{},cost:{amount:'100',currency:'USD',requests:4}}]}
  const usage = {...complete,data:[{starting_at,ending_at,group:{},usage:{total_tokens:10,requests:5}}]}
  for (const [routes,expected,valueIds] of [
    [{[betaCost]:404,[oldCost]:page([{amount:'12',currency:'USD'}]),[betaUsage]:usage},
      [betaCost,betaUsage,oldCost],['daily_cost','daily_total_tokens','daily_usage_requests']],
    [{[betaCost]:cost,[betaUsage]:404,[oldUsage]:page([{output_tokens:2}])},
      [betaCost,betaUsage,oldUsage],['daily_cost','daily_requests','daily_output_tokens']],
    [{[betaCost]:cost,[betaUsage]:usage},[betaCost,betaUsage],['daily_cost','daily_requests','daily_total_tokens','daily_usage_requests']]
  ] as const) {
    const {result,calls} = runReports(testKey,routes)
    const collected = await result
    assert.equal(collected.error,undefined)
    assert.deepEqual(calls.sort(),[...expected].sort())
    assert.deepEqual(collected.observations.map(row => row.metricId),valueIds.map(id=>'anthropic.' + id))
  }
})

test('compatibility reads require a Console Admin key and status 404 and never recurse',async () => {
  for (const [key,status,error] of [
    ['sk-ant-api01-synthetic',404,'upstream_error'],['sk-ant-admin-synthetic',404,'upstream_error'],
    [testKey,400,'upstream_error'],[testKey,401,'unauthorized'],[testKey,403,'unauthorized'],
    [testKey,429,'rate_limited'],[testKey,500,'upstream_error'],
  ] as const) {
    const {result,calls} = runReports(key,{[betaCost]:status,[betaUsage]:status})
    await assert.rejects(result,{code:error})
    assert.deepEqual(calls.sort(),[betaCost,betaUsage])
  }
  const {result,calls} = runReports(testKey,{[betaCost]:404,[betaUsage]:404,[oldCost]:404,[oldUsage]:404})
  await assert.rejects(result,{code:'upstream_error'})
  assert.deepEqual(calls.sort(),[betaCost,betaUsage,oldCost,oldUsage].sort())
})
