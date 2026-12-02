import assert from 'node:assert/strict'
import {test} from 'node:test'
import {collectProviderPage} from '../src/index.ts'

const asOf = '2026-12-01T08:00:00.000Z'
const start = Date.UTC(2026,9,31)
const day = 86_400_000
const at = (offset:number) => new Date(start + offset * day).toISOString()
const period = (offset:number) => ({starting_at:at(offset),ending_at:at(offset + 1)})
const terminal = {has_more:false,next_page:null}
const cost = (offset:number,amount:string) => ({...period(offset),group:{model:null},cost:{amount,currency:'USD',requests:0}})
const usage = (offset:number,output_tokens:number) => ({...period(offset),group:{},usage:{output_tokens}})
const analytics = (data:unknown[],refreshed:string|null = at(31)) => ({...terminal,data_refreshed_at:refreshed,data})
const buckets = (result:(offset:number)=>unknown[]) => Array.from({length:31},(_,i)=>({...period(i),results:result(i)}))

function collect(respond:(url:URL)=>unknown, observedAt = asOf, receivedAt?: () => string) {
  return collectProviderPage('anthropic',{apiKey:'synthetic-identity'},observedAt,undefined,async (input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,'https://api.anthropic.com')
    assert.equal(new Headers(init?.headers).get('x-api-key'),'synthetic-identity')
    const result = respond(url)
    return typeof result === 'number' ? new Response(null,{status:result}) : Response.json(result)
  },receivedAt)
}

test('Anthropic snapshot requests 31 completed UTC days, keeps sparse days and ignores unrefreshed buckets',async()=>{
  const reads:string[] = []
  const result = await collect(url=>{
    reads.push(url.pathname)
    assert.deepEqual(Object.fromEntries(url.searchParams),{time_bucket_width:'1d',limit:'31',starting_at:at(0),ending_at:at(31)})
    return url.pathname.endsWith('/cost') ? analytics([cost(29,'0'),cost(0,'0.000001'),cost(30,'900')],at(30)) : analytics([usage(20,0),usage(30,7)])
  })
  assert.equal(reads.length,2)
  const costs = [...result.observations,...result.historicalObservations ?? []].filter(p=>p.metricId==='anthropic.daily_cost')
  assert.deepEqual(costs.map(p=>[p.periodStart,p.value,p.currency,p.providerUpdatedAt]),[
    [at(29),'0','USD',at(30)],[at(0),'0.00000001','USD',at(30)]])
  assert.ok(costs.every(p=>p.observedAt===asOf))
  assert.deepEqual(result.observations.filter(p=>p.metricId==='anthropic.daily_output_tokens').map(p=>[p.periodStart,p.value]),[[at(30),'7']])
  assert.deepEqual(result.historicalObservations?.filter(p=>p.metricId==='anthropic.daily_output_tokens').map(p=>p.value),['0'])
})

test('Anthropic snapshot dates current and historical buckets at receipt without moving the requested UTC range',async()=>{
  const requestedAt = '2026-12-01T23:59:59.000Z'
  const watermark = '2026-12-02T00:00:00.500Z'
  const receipt = '2026-12-02T00:00:01.000Z'
  const result = await collect(url=>{
    assert.deepEqual(Object.fromEntries(url.searchParams),{time_bucket_width:'1d',limit:'31',starting_at:at(0),ending_at:at(31)})
    return url.pathname.endsWith('/cost') ? analytics([cost(29,'0'),cost(30,'150')],watermark) : analytics([],null)
  },requestedAt,()=>receipt)
  const costs = [...result.observations,...result.historicalObservations ?? []].filter(p=>p.metricId==='anthropic.daily_cost')
  assert.deepEqual(costs.map(p=>[p.periodStart,p.periodEnd,p.value,p.observedAt,p.providerUpdatedAt]),[
    [at(30),at(31),'1.5',receipt,watermark],
    [at(29),at(30),'0',receipt,watermark]
  ])
})

test('the full-range Enterprise and Console compatibility reads preserve separate watermarks, provenance and missing days',async()=>{
  const paths:string[] = []
  const result = await collect(url=>{
    paths.push(url.pathname)
    if (url.pathname.endsWith('/cost') || url.pathname.endsWith('/usage')) return 404
    assert.deepEqual(Object.fromEntries(url.searchParams),{bucket_width:'1d',limit:'31',starting_at:at(0),ending_at:at(31)})
    if (url.pathname.endsWith('/analytics/cost_report')) return 401
    if (url.pathname.endsWith('/cost_report')) return {...terminal,data:buckets(i=>i%30===0 ? [{amount:String(i),currency:'USD'}] : [])}
    return {...terminal,data_refreshed_at:at(30),data:buckets(i=>i>=29 ? [{requests:5,output_tokens:0}] : [])}
  })
  assert.equal(paths.length,5)
  assert.deepEqual(result.sources?.map(s=>s.id),['/v1/organizations/cost_report','/v1/organizations/analytics/usage_report'])
  const costs = [...result.observations,...result.historicalObservations ?? []].filter(p=>p.kind==='cost')
  assert.deepEqual(costs.map(p=>[p.value,p.costEvidence?.reportSource,p.providerUpdatedAt]),[
    ['0.3','anthropic-console-cost-report',undefined],['0','anthropic-console-cost-report',undefined]])
  assert.ok(result.observations.filter(p=>p.kind!=='cost').every(p=>p.periodStart===at(29) && p.providerUpdatedAt===at(30)))
})

test('rejects malformed, grouped or duplicate rows and impossible continuations without committing partial reports',async()=>{
  for (const bad of [analytics([cost(1,'12'),cost(1,'5')]),analytics([cost(-1,'8')]),analytics([cost(31,'8')]),
    analytics([{...cost(3,'3'),ending_at:at(5)}]),analytics([{...cost(2,'5'),starting_at:at(2).replace('.000Z','.000001Z')}]),
    analytics([{...cost(2,'9'),group:{workspace_id:'workspace'}}]),{...analytics([cost(1,'1')]),has_more:true,next_page:'more'}]) {
    await assert.rejects(collect(()=>bad),{code:'invalid_response'})
  }
  const incomplete = {...terminal,data:buckets(()=>[]).slice(1)}
  await assert.rejects(collect(url=>url.pathname.endsWith('/cost')||url.pathname.endsWith('/usage') ? 404 : incomplete),{code:'invalid_response'})
})

test('clamps the first rolling snapshot to the provider history floor',async()=>{
  let calls=0
  await collect(url=>{
    calls++
    assert.equal(url.searchParams.get('starting_at'),'2026-01-01T00:00:00.000Z')
    assert.equal(url.searchParams.get('ending_at'),'2026-01-04T00:00:00.000Z')
    return analytics([],null)
  },'2026-01-04T01:00:00.000Z')
  assert.equal(calls,2)
})

test('an unavailable export preserves previously collected current metrics and creates no synthetic zero',async()=>{
  const result = await collect(()=>analytics([],null))
  assert.deepEqual(result.refreshMetricIds,[])
  assert.deepEqual(result.observations,[])
  assert.deepEqual(result.historicalObservations ?? [],[])
  assert.ok(result.sources?.every(source=>source.status==='no_data'))
})

test('explicit access denials and throttling stop at the primary route and propagate the status',async()=>{
  for (const [status,code] of [[403,'unauthorized'],[429,'rate_limited'],[500,'upstream_error']] as const) {
    const urls:string[] = []
    await assert.rejects(collect(url=>{urls.push(url.pathname);return status}),{code})
    assert.deepEqual(urls.sort(),['/v1/organizations/analytics/cost','/v1/organizations/analytics/usage'])
  }
})
