import assert from 'node:assert/strict'
import {test} from 'node:test'
import {object, parseLosslessJson} from '../../plugin-sdk/src/index.ts'
import {anthropicEnterpriseLegacyCost,anthropicEnterpriseLegacyUsage} from '../src/anthropic-enterprise-legacy.ts'
import {findProvider} from '../src/catalog.ts'
import {observations} from '../src/collectors.ts'
import {collectProviderPage} from '../src/index.ts'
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
test('Enterprise legacy compatibility lets the provider decide scope after an Analytics 404',async () => {
  const key = 'sk-ant-api01-test-only'
  for (const hasAccess of [true,false]) {
    const calls:string[] = []
    const result = collectProviderPage('anthropic',{apiKey:key},ctx.asOf,undefined,async (input,init) => {
      const url = new URL(String(input))
      calls.push(url.pathname)
      assert.equal(url.origin,'https://api.anthropic.com')
      if (!url.pathname.endsWith('_report')) return new Response(null,{status:404})
      assert.equal(init?.method,'GET')
      assert.equal(init?.redirect,'manual')
      assert.deepEqual(Object.fromEntries(url.searchParams),{bucket_width:'1d',limit:'1',starting_at,ending_at})
      const headers = new Headers(init?.headers)
      assert.equal(headers.get('x-api-key'),key)
      assert.equal(headers.get('anthropic-version'),'2023-06-01')
      assert.equal(headers.get('anthropic-beta'),null)
      if (!hasAccess) return new Response(null,{status:401})
      return Response.json(page(url.pathname.endsWith('/cost_report') ? [{amount:'10',currency:'USD',requests:3}] : []))
    })
    if (hasAccess) {
      const collected = await result
      assert.equal(collected.error,undefined)
      assert.deepEqual(collected.observations.map(row=>row.value),['0.1','3'])
    } else await assert.rejects(result,{code:'unauthorized'})
    assert.deepEqual(calls.sort(),['cost','cost_report','usage','usage_report'].map(route=>'/v1/organizations/analytics/'+route))
  }
})
