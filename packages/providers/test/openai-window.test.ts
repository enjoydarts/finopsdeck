import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findProvider } from '../src/catalog.ts'
import { collectOpenAISnapshot } from '../openai/collection.ts'

const observedAt = '2026-12-01T13:43:00.000Z'
const first = Date.parse('2026-10-31T00:00:00Z') / 1000
const end = Date.parse('2026-12-01T00:00:00Z') / 1000
const day = 86400
const credentials = {apiKey:'synthetic-window-fixture'}
const costs = '/v1/organization/costs'
const embeddings = '/v1/organization/usage/embeddings'
const counter = (n:number) => ({object:'organization.usage.embeddings.result',input_tokens:n,num_model_requests:0})
const cost = (value:string,currency = 'usd') => ({object:'organization.costs.result',amount:{currency,value}})
const bucket = (start:number,results:unknown[]) => ({object:'bucket',start_time:start,end_time:start+day,results})
const page = (data:unknown[],next_page:string | null = null) => ({object:'page',data,has_more:next_page !== null,next_page})

function collect(reply:(url:URL) => Response | undefined) {
  const calls:URL[] = []
  const result = collectOpenAISnapshot(findProvider('openai')!,credentials,observedAt,async (input,init) => {
    const url = new URL(String(input))
    calls.push(url)
    assert.equal(url.origin,'https://api.openai.com')
    assert.equal(init?.method,'GET')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer ' + credentials.apiKey)
    const custom = reply(url)
    if (custom) return custom
    if (url.pathname.endsWith('/spend_alerts')) return Response.json({object:'list',data:[],has_more:false})
    if (url.pathname.endsWith('/spend_limit')) return Response.json({object:'organization.spend_limit',interval:'month',currency:'USD',enforcement:{status:'inactive'}})
    return Response.json(page([]))
  })
  return {result,calls}
}

test('OpenAI snapshot requests 31 completed UTC days across a month boundary and keeps prior measurements',async () => {
  const opaque = 'ey+9/=\\?&p=other#fragment'
  const {result,calls} = collect(url => {
    if (url.pathname === costs) return Response.json(url.searchParams.has('page')
      ? page([bucket(end-day,[cost('0')])])
      : page([bucket(first,[cost('0.000000000000000123')]),bucket(first+day,[]),bucket(first+2*day,[cost('2.01','eur')])],opaque))
    if (url.pathname === embeddings) return Response.json(page([bucket(first,[counter(12)]),bucket(end-2*day,[counter(25)])]))
    if (url.pathname.endsWith('/spend_alerts')) return Response.json({object:'list',has_more:false,data:[
      {object:'organization.spend_alert',interval:'month',currency:'USD',id:'alert-test',threshold_amount:51}]})
  })
  const collected = await result
  assert.equal(calls.length,15)
  for (const url of calls.filter(url => !url.pathname.includes('/spend_'))) {
    assert.equal(url.searchParams.get('start_time'),String(first))
    assert.equal(url.searchParams.get('end_time'),String(end))
    assert.equal(url.searchParams.get('bucket_width'),'1d')
    assert.equal(url.searchParams.get('limit'),'31')
  }
  assert.deepEqual(calls.filter(url => url.searchParams.has('page')).map(url => [url.pathname,url.searchParams.get('page')]),[[costs,opaque]])
  assert.equal(collected.error,undefined)
  assert.deepEqual(collected.completedDailyCostWindow,{start:'2026-10-31',end:'2026-12-01'})
  const current = collected.observations
  assert.deepEqual(current.filter(p=>p.metricId==='openai.daily_cost').map(p=>[p.currency,p.value,p.periodStart]).sort(),[
    ['EUR','2.01','2026-11-02T00:00:00.000Z'],['USD','0','2026-11-30T00:00:00.000Z']])
  assert.deepEqual(current.filter(p=>p.metricId.startsWith('openai.daily_embedding')).map(p=>[p.value,p.periodStart]),
    [['25','2026-11-29T00:00:00.000Z'],['0','2026-11-29T00:00:00.000Z']])
  assert.equal(current.find(p=>p.metricId==='openai.monthly_spend_alert')?.value,'0.51')
  const history = collected.historicalObservations ?? []
  assert.deepEqual(history.map(p=>[p.metricId,p.value]).sort(),[
    ['openai.daily_cost','0.000000000000000123'],['openai.daily_embedding_input_tokens','12'],['openai.daily_embedding_requests','0']])
  assert.ok(history.every(p=>p.periodStart==='2026-10-31T00:00:00.000Z' && p.observedAt===observedAt))
  assert.equal(collected.sources?.find(s=>s.id.endsWith('/audio_transcriptions'))?.status,'no_data')
})

test('a late invalid OpenAI page discards that entire source while preserving completed reports',async () => {
  for (const invalid of [
    page([bucket(first,[cost('4')])]), page([bucket(first-1,[cost('4')])]), page([bucket(end,[cost('4')])]),
    page([{...bucket(first+day,[cost('4')]),end_time:first+day+6}]),
    page([bucket(first+day,[{...cost('1'),line_item:'only one SKU'}])]),
    {...page([]),has_more:false,next_page:'other'}, page([], 'same'), page([bucket(first+day,[])],'same')
  ]) {
    const {result} = collect(url => {
      if (url.pathname === costs) return Response.json(url.searchParams.has('page') ? invalid : page([bucket(first,[cost('2')])],'same'))
      if (url.pathname === embeddings) return Response.json(page([bucket(end-day,[counter(1)])]))
    })
    const collected = await result
    assert.equal(collected.error,'invalid_response')
    assert.equal(collected.completedDailyCostWindow,undefined)
    assert.ok(collected.observations.some(p=>p.metricId.includes('embedding')))
    assert.ok(![...collected.observations,...(collected.historicalObservations ?? [])].some(p=>p.metricId==='openai.daily_cost'))
    assert.ok(!collected.refreshMetricIds?.includes('openai.daily_cost'))
  }
})

test('OpenAI Costs rejects conflicting organizations and grouped amounts across pages',async () => {
  const variants = [
    {row:{...cost('3'),organization_id:'org-a'},valid:true},
    {row:cost('3'),valid:true},
    {row:{...cost('3'),organization_id:'org-b'},valid:false},
    {row:{...cost('3'),organization_id:['org-a']},valid:false},
    {row:{...cost('3'),token_type:'input'},valid:false},
    {row:{...cost('3'),completion_window:'2h'},valid:false}
  ]
  for (const {row,valid} of variants) {
    const {result} = collect(url => {
      if (url.pathname === costs) return Response.json(url.searchParams.has('page')
        ? page([bucket(first+day,[row])]) : page([bucket(first,[{...cost('2'),organization_id:'org-a'}])],'next'))
      if (url.pathname === embeddings) return Response.json(page([bucket(end-day,[counter(1)])]))
    })
    const collected=await result
    const data=[...collected.observations,...(collected.historicalObservations??[])]
    assert.equal(collected.sources?.find(source=>source.id===costs)?.status,valid?'available':'unavailable')
    assert.equal(Boolean(collected.completedDailyCostWindow),valid)
    assert.equal(data.filter(point=>point.metricId==='openai.daily_cost').length,valid?2:0)
    assert.ok(data.some(point=>point.metricId==='openai.daily_embedding_input_tokens'))
  }
})

test('OpenAI bounds continuation requests and propagates a later-page 429 without retrying completed sources',async () => {
  const retryAfter = 'Sat, 01 Dec 2029 08:00:00 GMT'
  for (const throttled of [false,true]) {
    let pages = 0
    const {result,calls} = collect(url => {
      if (url.pathname === costs) {
        pages++
        if (throttled && pages === 2) return new Response(null,{status:429,headers:{'Retry-After':retryAfter}})
        return Response.json(page([bucket(first+(pages-1)*day,[cost('3')])],String(pages)))
      }
      if (url.pathname === embeddings) return Response.json(page([bucket(first,[counter(0)])]))
      if (url.pathname.endsWith('/spend_limit')) return new Response(null,{status:404})
    })
    const collected = await result
    assert.equal(pages,throttled ? 2 : 3)
    assert.equal(calls.filter(url=>url.pathname===embeddings).length,1)
    assert.deepEqual(collected.observations.map(p=>p.value),['0','0'])
    assert.equal(collected.sources?.find(s=>s.id===costs)?.error,throttled ? 'rate_limited' : 'response_too_large')
    assert.equal(collected.completedDailyCostWindow,undefined)
    assert.equal(collected.sources?.find(s=>s.id.endsWith('spend_limit'))?.status,'unavailable')
    assert.equal(collected.retryAt,throttled ? Date.parse(retryAfter) : undefined)
  }
})

test('OpenAI defers the unfinished source when paginated reports reach the per-pass budget',async () => {
  const paged = [costs,embeddings,'/v1/organization/usage/completions']
  const {result,calls} = collect(url => {
    if (paged.includes(url.pathname)) return Response.json(url.searchParams.has('page')
      ? page([bucket(first+day,[])]) : page([bucket(first,[])],'next'))
  })
  const collected = await result
  assert.equal(calls.length,16)
  assert.equal(new Set(calls.map(call => call.pathname)).size,14)
  assert.equal(collected.sources?.filter(source=>source.status==='unavailable').length,0)
  assert.equal(collected.sources?.filter(source=>source.status==='no_data').length,13)
  assert.equal(collected.error,undefined)
  assert.equal(collected.nextCursor,'oa1:snapshot:2026-11-30:13')
  assert.equal(collected.completedDailyCostWindow,undefined)
  assert.ok(!collected.refreshMetricIds?.includes('openai.daily_cost'))
})

test('an empty completed OpenAI Costs report covers the entire requested snapshot',async () => {
  const {result} = collect(() => undefined)
  const collected = await result
  assert.equal(collected.sources?.find(source => source.id === costs)?.status,'no_data')
  assert.deepEqual(collected.completedDailyCostWindow,{start:'2026-10-31',end:'2026-12-01'})
})

test('OpenAI rejects a partial HTTP cost report even when the payload looks complete',async () => {
  for (const init of [{status:206},{headers:{'content-range':'bytes 0-99/200'}}]) {
    const {result} = collect(url => url.pathname === costs ? Response.json(page([bucket(first,[cost('7')])]),init) : undefined)
    const collected = await result
    assert.equal(collected.completedDailyCostWindow,undefined)
    assert.deepEqual(collected.sources?.find(source => source.id === costs),{id:costs,status:'unavailable',error:'invalid_response'})
    assert.ok(!collected.observations.some(point => point.metricId === 'openai.daily_cost'))
  }
})

test('a full 31-bucket cost response needs one GET and keeps thirty distinct historical dates',async () => {
  const {result,calls} = collect(url => {
    if (url.pathname === costs) return Response.json(page(Array.from({length:31},(_,n) =>
      bucket(first+n*day,[cost(String(n))])).reverse()))
  })
  const collected = await result
  assert.equal(calls.length,14)
  assert.deepEqual(collected.observations.map(p=>[p.value,p.periodStart]),[['30','2026-11-30T00:00:00.000Z']])
  const historic = collected.historicalObservations ?? []
  assert.equal(new Set(historic.map(point => point.periodStart)).size,30)
  assert.equal(historic.find(point => point.periodStart === '2026-10-31T00:00:00.000Z')?.value,'0')
})
