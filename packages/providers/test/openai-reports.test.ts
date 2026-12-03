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
  assert.deepEqual(page.completedDailyCostWindow,{start:'2026-11-29',end:'2026-11-30'})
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

test('OpenAI manual history accepts a terminal Costs page with no day bucket and rejects an incomplete page',async () => {
  for (const complete of [true,false]) {
    const collected = await collectProviderHistory('openai',{apiKey:'fixture'},day,asOf,async input => {
      const path = new URL(String(input)).pathname
      if (path.endsWith('/costs')) return Response.json({...emptyReport,data:[],has_more:!complete,next_page:complete ? null : 'missing-page'})
      return Response.json(emptyReport)
    })
    const source = collected.sources?.find(source => source.id.endsWith('/costs'))
    assert.equal(source?.status,complete ? 'no_data' : 'unavailable')
    assert.equal(collected.error,complete ? undefined : 'invalid_response')
    assert.deepEqual(collected.observations,[])
    assert.deepEqual(collected.completedDailyCostWindow,complete ? {start:'2026-11-29',end:'2026-11-30'} : undefined)
  }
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

test('OpenAI manual history stops at the first throttled source and resumes the same dated request',async () => {
  const retryAfter='Sat, 01 Dec 2029 08:00:00 GMT'
  const calls:string[]=[]
  const page=await collectProviderHistory('openai',{apiKey:'fixture'},day,asOf,async input=>{
    const path=new URL(String(input)).pathname
    calls.push(path)
    if(path.endsWith('/embeddings'))return new Response(null,{status:429,headers:{'Retry-After':retryAfter}})
    if(path.endsWith('/completions'))return Response.json({...emptyReport,data:[{...bucket,results:[{object:'organization.usage.completions.result',input_tokens:3}]}]})
    return Response.json(emptyReport)
  })
  assert.equal(page.error,'rate_limited');assert.equal(page.retryAt,Date.parse(retryAfter));assert.ok(page.nextCursor)
  assert.equal(calls.at(-1),'/v1/organization/usage/embeddings')
  assert.deepEqual(page.observations.map(r=>[r.metricId,r.value]),[['openai.daily_completion_input_tokens','3']])
  const resumed=await collectProviderHistory('openai',{apiKey:'fixture'},day,asOf,async input=>{
    const url=new URL(String(input))
    assert.equal(url.searchParams.get('start_time'),String(bucket.start_time))
    assert.ok(!url.pathname.endsWith('/completions'))
    return url.pathname.endsWith('/costs')?Response.json({...emptyReport,data:[{...bucket,results:[
      {object:'organization.costs.result',amount:{currency:'usd',value:'0.01234567890123456789'}}
    ]}]}):Response.json(emptyReport)
  },page.nextCursor)
  assert.equal(resumed.error,undefined);assert.equal(resumed.nextCursor,undefined)
  assert.deepEqual(resumed.observations.map(r=>[r.metricId,r.value]),[['openai.daily_cost','0.01234567890123456789']])
})
