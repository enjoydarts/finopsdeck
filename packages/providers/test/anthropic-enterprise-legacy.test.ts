import assert from 'node:assert/strict'
import {test} from 'node:test'
import {object, parseLosslessJson} from '../../plugin-sdk/src/index.ts'
import {anthropicEnterpriseLegacyCost,anthropicEnterpriseLegacyUsage} from '../src/anthropic-enterprise-legacy.ts'
import {findProvider} from '../src/catalog.ts'
import {observations} from '../src/collectors.ts'
import {collectProviderHistory} from '../src/index.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'

const starting_at = '2026-11-29T00:00:00.000Z'
const ending_at = '2026-11-30T00:00:00.000Z'
const ctx = {asOf:'2026-11-30T12:00:00.000Z',resourceId:'account',manifest:findProvider('anthropic')!}
function page(results:unknown[], data_refreshed_at:string|null=ending_at) {
  return {organization_id:'test-organization',data:[{starting_at,ending_at,results}],has_more:false,next_page:null,data_refreshed_at}
}
function values(adapter:typeof anthropicEnterpriseLegacyUsage, payload:unknown) {
  const raw = adapter.decode(object(parseLosslessJson(JSON.stringify(payload))),ctx)
  return raw.length ? observations(ctx,raw) : []
}
test('Enterprise legacy uses measured cost, token components and nullable request counts', async () => {
  const cost = values(anthropicEnterpriseLegacyCost,page([{currency:'USD',amount:'0.000001',requests:0,list_amount:'100'}]))
  assert.deepEqual(cost.map(row=>[row.metricId,row.value,row.providerUpdatedAt]),[
    ['anthropic.daily_cost','0.00000001',ending_at],['anthropic.daily_requests','0',ending_at]
  ])
  const [record] = await mapCostRecords('anthropic','test',cost)
  assert.equal(record?.sourceRef,'https://platform.claude.com/docs/en/api/beta/organization/analytics/cost_report/list')
  const usage = values(anthropicEnterpriseLegacyUsage,page([{
    output_tokens:0,uncached_input_tokens:2,cache_creation:{ephemeral_5m_input_tokens:4},server_tool_use:{web_search_requests:1},requests:17
  }]))
  assert.deepEqual(Object.fromEntries(usage.map(row=>[row.metricId,row.value])),{
    'anthropic.daily_output_tokens':'0','anthropic.daily_uncached_input_tokens':'2','anthropic.daily_ephemeral_5m_input_tokens':'4',
    'anthropic.daily_web_search_requests':'1','anthropic.daily_usage_requests':'17'
  })
  assert.ok(usage.every(row=>row.providerUpdatedAt === ending_at))
  assert.deepEqual(values(anthropicEnterpriseLegacyCost,page([{amount:'0',currency:'USD',requests:null}])).map(row=>row.value),['0'])
})
test('Enterprise legacy only admits a complete terminal ungrouped UTC day',() => {
  for (const adapter of [anthropicEnterpriseLegacyCost,anthropicEnterpriseLegacyUsage]) {
    const row = {amount:'125',currency:'USD',output_tokens:3}
    assert.deepEqual(values(adapter,page([],null)),[])
    assert.deepEqual(values(adapter,page([])),[])
    assert.deepEqual(values(adapter,page([row],starting_at)),[])
    for (const payload of [page([row],null),page([{...row,product:'claude_code'}]),page([row,row]),{...page([]),data:[]},
      {...page([]),data_refreshed_at:undefined},{...page([]),data:[{starting_at:ending_at,ending_at,results:[]}]},
      {...page([]),has_more:true,next_page:'cursor'}]) {
      assert.throws(()=>values(adapter,payload),{code:'invalid_response'})
    }
  }
  assert.throws(()=>values(anthropicEnterpriseLegacyCost,page([{amount:'12',currency:'EUR'}])),{code:'invalid_response'})
})
const primary = ['/v1/organizations/analytics/cost','/v1/organizations/analytics/usage'] as const
const enterprise = ['/v1/organizations/analytics/cost_report','/v1/organizations/analytics/usage_report'] as const
const admin = ['/v1/organizations/cost_report','/v1/organizations/usage_report/messages'] as const

function collectKey(reports:Record<string,number|object>) {
  const key = 'sk-ant-api03-test-only'
  const calls:string[] = []
  const result = collectProviderHistory('anthropic',{apiKey:key},'2026-11-29',ctx.asOf,async (input,init) => {
    const url = new URL(String(input))
    calls.push(url.pathname)
    assert.equal(url.origin,'https://api.anthropic.com')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('x-api-key'),key)
    if (primary.some(path=>url.pathname===path)) return new Response(null,{status:404})
    assert.deepEqual(Object.fromEntries(url.searchParams),{bucket_width:'1d',limit:'1',starting_at,ending_at})
    assert.equal(headers.get('anthropic-version'),'2023-06-01')
    assert.equal(headers.get('anthropic-beta'),null)
    const response = reports[url.pathname]
    assert.ok(response,'unexpected path ' + url.pathname)
    return typeof response === 'number' ? new Response(null,{status:response}) : Response.json(response)
  })
  return {result,calls}
}

test('each Anthropic report reads only routes needed to establish access to the requested day',async () => {
  const enterpriseCost = page([{amount:'10',currency:'USD',requests:3}])
  const messages = {data:[{starting_at,ending_at,results:[{output_tokens:0}]}],has_more:false,next_page:null}
  const {result,calls} = collectKey({[enterprise[0]]:enterpriseCost,[enterprise[1]]:403,[admin[1]]:messages})
  const collected = await result
  assert.equal(collected.error,undefined)
  assert.deepEqual(calls.sort(),[...primary,...enterprise,admin[1]].sort())
  assert.deepEqual(collected.sources,[{id:enterprise[0],status:'available'},{id:admin[1],status:'available'}])
  assert.deepEqual(collected.observations.map(row=>[row.metricId,row.value]),[
    ['anthropic.daily_cost','0.1'],['anthropic.daily_requests','3'],['anthropic.daily_output_tokens','0']
  ])
})

test('a Console identity key can report cost after Enterprise rejects it, retaining the actual source and no spend inference',async () => {
  const empty = {data:[{starting_at,ending_at,results:[]}],has_more:false,next_page:null}
  const cost = {...empty,data:[{starting_at,ending_at,results:[{amount:'0',currency:'USD'}]}]}
  const {result,calls} = collectKey({[enterprise[0]]:401,[enterprise[1]]:401,[admin[0]]:cost,[admin[1]]:empty})
  const collected = await result
  assert.equal(collected.error,undefined)
  assert.deepEqual(calls.sort(),[...primary,...enterprise,...admin].sort())
  assert.deepEqual(collected.observations.map(row=>[row.metricId,row.value]),[['anthropic.daily_cost','0']])
  assert.deepEqual(collected.sources,[{id:admin[0],status:'available'},{id:admin[1],status:'no_data'}])
  const [record] = await mapCostRecords('anthropic','test',collected.observations)
  assert.equal(record?.billedCost,null)
  assert.equal(record?.sourceRef,'https://platform.claude.com/docs/en/api/beta/organization/cost_report/retrieve')
})

test('provider denial remains a denial after the final Admin report, and transient errors stop immediately',async () => {
  for (const [enterpriseStatus,error] of [[401,'unauthorized'],[403,'unauthorized'],[404,'unauthorized'],[429,'rate_limited'],[500,'upstream_error']] as const) {
    const {result,calls} = collectKey({[enterprise[0]]:enterpriseStatus,[enterprise[1]]:enterpriseStatus,[admin[0]]:403,[admin[1]]:401})
    await assert.rejects(result,{code:error})
    const triedConsole = [401,403,404].includes(enterpriseStatus)
    assert.deepEqual(calls.sort(),[...primary,...enterprise,...(triedConsole ? admin : [])].sort())
  }
})

test('a retryable Anthropic report error keeps independent source failures eligible for retry',async () => {
  for (const [status,error] of [[429,'rate_limited'],[500,'upstream_error']] as const) {
    const {result,calls} = collectKey({[enterprise[0]]:401,[admin[0]]:403,[enterprise[1]]:status})
    await assert.rejects(result,{code:error})
    assert.deepEqual(calls.sort(),[...primary,...enterprise,admin[0]].sort())
  }
})

test('Anthropic returns distinct source evidence when both organization reports reject the credential',async () => {
  const {result} = collectKey({[enterprise[0]]:401,[enterprise[1]]:401,[admin[0]]:403,[admin[1]]:403})
  await assert.rejects(result,{
    code:'unauthorized',httpStatus:403,
    sources:admin.map(id=>({id,status:'unavailable',error:'unauthorized'}))
  })
})
