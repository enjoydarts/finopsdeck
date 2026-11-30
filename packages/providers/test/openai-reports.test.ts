import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseLosslessJson } from '../../plugin-sdk/src/index.ts'
import { collectProviderHistory, findPlugin } from '../src/index.ts'
import { findProviderContract } from '../src/provider-contract.ts'

const day = '2026-11-29'
const asOf = '2026-11-30T12:00:00.000Z'
const bucket = {object:'bucket',start_time:1795910400,end_time:1795996800,results:[]}
const emptyReport = {object:'page',has_more:false,next_page:null,data:[bucket]}
const contextFor = (payload: unknown) => ({
  now:asOf,resourceId:'account',http:{get:async () => parseLosslessJson(JSON.stringify(payload))}
})

test('OpenAI treats a complete empty cost bucket as no data during validation and history collection',async () => {
  const plugin = findPlugin('openai')!
  assert.deepEqual(await plugin.validate(contextFor(emptyReport)),{ok:true})
  const page = await collectProviderHistory('openai',{apiKey:'fixture'},day,asOf,async () => Response.json(emptyReport))
  assert.deepEqual(page.observations,[])
  assert.equal(page.error,undefined)
})

test('OpenAI preserves a reported zero cost and rejects ambiguous, incomplete and wrong-day responses',async () => {
  const plugin = findPlugin('openai')!
  const cost = {object:'organization.costs.result',amount:{currency:'usd',value:0}}
  const collect = (payload: unknown) => plugin.collect(contextFor(payload),'snapshot')
  const page = await collect({...emptyReport,data:[{...bucket,results:[cost]}]})
  assert.deepEqual(page.observations.map(row => [row.metricId,row.value,row.currency,row.periodStart,row.periodEnd]),[
    ['openai.daily_cost','0','USD','2026-11-29T00:00:00.000Z','2026-11-30T00:00:00.000Z']
  ])
  for (const payload of [
    {...emptyReport,data:[]},
    {...emptyReport,data:[{...bucket,end_time:1795996799}]},
    {...emptyReport,has_more:true,next_page:'page-2'},
    {...emptyReport,data:[{...bucket,results:[cost,cost]}]},
    {...emptyReport,data:[{...bucket,results:[{...cost,amount:{currency:'usd'}}]}]}
  ]) await assert.rejects(collect(payload),{code:'invalid_response'})
})

test('OpenAI dashboard definitions distinguish daily flows, daily storage and current spend settings',() => {
  const definitions = findProviderContract('openai')!.metrics
  for (const [key,grain,scope,aggregation,history] of [
    ['daily_cost','daily','account','sum',true],
    ['daily_completion_input_tokens','daily','account','sum',true],
    ['daily_web_search_requests','daily','account','sum',true],
    ['daily_vector_store_bytes','daily','account','last',true],
    ['monthly_spend_limit','instant','account','last',false],
    ['monthly_spend_alert','instant','resource','last',false]
  ] as const) {
    const metric = definitions.find(metric => metric.key === 'openai.' + key)!
    assert.deepEqual([metric.grain,metric.scope,metric.aggregation,metric.capabilities.history],[grain,scope,aggregation,history],key)
    assert.ok(metric.sourceDocsUrl)
  }
})

test('OpenAI retains the exact day cost and retry deadline when a usage report is throttled',async () => {
  const retryAfter = 'Sat, 01 Dec 2029 08:00:00 GMT'
  const page = await collectProviderHistory('openai',{apiKey:'fixture'},day,asOf,async input => {
    const path = new URL(String(input)).pathname
    if (path.endsWith('/completions')) return new Response(null,{status:429,headers:{'Retry-After':retryAfter}})
    return path.endsWith('/costs') ? Response.json({...emptyReport,data:[{...bucket,results:[
      {object:'organization.costs.result',amount:{currency:'usd',value:'0.01234567890123456789'}}
    ]}]}) : Response.json(emptyReport)
  })
  assert.equal(page.error,'rate_limited')
  assert.equal(page.retryAt,Date.parse(retryAfter))
  assert.deepEqual(page.sources?.find(source => source.id.endsWith('/completions')),
    {id:'/v1/organization/usage/completions',status:'unavailable',error:'rate_limited'})
  assert.deepEqual(page.sources?.find(source => source.id.endsWith('/embeddings')),
    {id:'/v1/organization/usage/embeddings',status:'no_data'})
  assert.deepEqual(page.observations.map(row => [row.metricId,row.value]),[['openai.daily_cost','0.01234567890123456789']])
})
