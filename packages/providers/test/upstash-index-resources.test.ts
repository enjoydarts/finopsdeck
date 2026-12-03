import assert from 'node:assert/strict'
import {test} from 'node:test'
import {collectProviderHistory,collectProviderPage} from '../src/index.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'
import {mapProviderQuotaWindows} from '../src/quota-mapping.ts'

const now = '2026-12-03T12:00:00.000Z'
const date = '2026-12-02'
const ids = [
  '12000000-0000-4000-8000-000000000001','12000000-0000-4000-8000-000000000002',
  '12000000-0000-4000-8000-000000000003','12000000-0000-4000-8000-000000000004'
]
const credentials = {email:'fixture@example.com',apiKey:'synthetic-read-only-key'}
const timestamp = date+' 15:12:52.799480932 +0000 UTC'
const accounts = ['/v2/redis/databases','/v2/qstash/users','/v2/vector/index','/v2/search']

function fixture(calls:string[],overrides:Record<string,()=>Response>={}):typeof fetch {
  return async (input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,'https://api.upstash.com')
    assert.equal(init?.method,'GET')
    assert.equal(new Headers(init?.headers).get('authorization'),'Basic '+btoa(credentials.email+':'+credentials.apiKey))
    calls.push(url.pathname+url.search)
    if (overrides[url.pathname]) return overrides[url.pathname]!()
    if (accounts.slice(0,2).includes(url.pathname)) return Response.json([])
    if (url.pathname === '/v2/vector/index/stats' || url.pathname === '/v2/search/stats') return Response.json({})
    const product = url.pathname.startsWith('/v2/vector/') ? 'vector' : 'search'
    const list = product === 'vector' ? ids.slice(0,2) : ids.slice(2)
    if (accounts.includes(url.pathname)) return Response.json(list.map(id=>({
      id,name:product+' fixture '+id.slice(-1),token:'synthetic-secret'
    })))
    const stats = url.pathname.endsWith('/stats')
    const id = url.pathname.split('/').at(stats?-2:-1)!
    assert.ok(list.includes(id))
    if (!stats) {
      assert.equal(url.search,'')
      return Response.json({id,max_vector_count:500,max_daily_queries:product==='search'?-1:10,
        max_daily_updates:15,max_monthly_bandwidth:-1,max_query_per_second:1000,
        max_writes_per_request:0,token:'synthetic-secret',...(product==='search'?{max_monthly_reranks:12}:{})})
    }
    assert.ok(['?period=1h','?period=7d'].includes(url.search))
    return Response.json({storage_usage:1024,current_vector_count:0,monthly_cost:id === ids[3] ? 0 : 1.25,
      daily_query_count:2,monthly_bandwidth_usage:1024,monthly_rerank_count:1,
      daily_query_requests:[{x:timestamp,y:2}],daily_rerank_requests:[{x:timestamp,y:0}]})
  }
}

test('Upstash discovers all Vector indexes and Search databases and keeps their reported costs separate', async () => {
  const calls:string[]=[]
  const page=await collectProviderPage('upstash',credentials,now,undefined,fixture(calls))
  assert.ok(accounts.every(path=>calls.filter(call=>call===path).length===1))
  assert.equal(calls.filter(path=>path.endsWith('/stats?period=1h')).length,4)
  const resources = ['search/database/'+ids[2],'search/database/'+ids[3],'vector/index/'+ids[0],'vector/index/'+ids[1]]
  assert.deepEqual(page.resources?.map(row=>row.id),resources)
  assert.doesNotMatch(JSON.stringify(page),/synthetic-secret/)
  const cost = page.observations.filter(point=>point.kind==='cost')
  assert.deepEqual(cost.map(({resourceId,value,currency,coverage})=>[resourceId,value,currency,coverage]),resources.map((id,i)=>[
    id,i===1?'0':'1.25','USD','resource'
  ]))
  assert.ok(cost.every(point=>point.periodStart===undefined && point.periodEnd===undefined))
  assert.deepEqual(await mapCostRecords('upstash','fixture',page.observations),[])
})

test('Vector and Search history use only the selected day and keep other resources on a failed response',async()=>{
  const calls:string[]=[]
  const failedPath = '/v2/search/'+ids[3]+'/stats'
  const page=await collectProviderHistory('upstash',credentials,date,now,fixture(calls,{
    [failedPath]:()=>new Response(null,{status:429,headers:{'retry-after':'60'}})
  }))
  assert.equal(calls.filter(path=>path.endsWith('/stats?period=7d')).length,4)
  assert.equal(page.error,'rate_limited')
  assert.ok(page.retryAt)
  assert.equal(page.observations.length,6)
  assert.ok(page.observations.every(point=>point.periodStart===date+'T00:00:00.000Z' && point.kind==='period_total'))
  assert.equal(page.observations.filter(point=>point.value==='0').length,3)
})

test('A failed Vector inventory does not suppress Search or expose duplicate UUIDs',async()=>{
  const calls:string[]=[]
  const page=await collectProviderPage('upstash',credentials,now,undefined,fixture(calls,{
    '/v2/vector/index':()=>Response.json([{id:ids[0],name:'one'},{id:ids[0],name:'two'}])
  }))
  assert.equal(page.error,'invalid_response')
  assert.deepEqual(page.resources?.map(row=>row.id),ids.slice(2).map(id=>'search/database/'+id))
  assert.equal(calls.some(path=>path.startsWith('/v2/vector/index/'+ids[0])),false)
  assert.equal(page.observations.filter(point=>point.metricId==='upstash.search_resource_monthly_reported_cost').length,2)
})

test('An ambiguous daily count and missing period cost do not remove other index measurements',async()=>{
  const path='/v2/vector/index/'+ids[0]+'/stats'
  const page=await collectProviderPage('upstash',credentials,now,undefined,fixture([],{
    [path]:()=>Response.json({monthly_cost:null,storage_usage:1024,
      daily_query_requests:[{x:timestamp,y:7},{x:timestamp,y:0}],daily_update_requests:[{x:timestamp,y:0}]})
  }))
  assert.equal(page.error,'invalid_response')
  assert.deepEqual(page.observations.filter(point=>point.resourceId==='vector/index/'+ids[0]&&point.kind!=='limit')
    .map(({metricId,value})=>[metricId,value]),[
    ['upstash.vector_resource_storage','1024'],['upstash.vector_resource_daily_updates','0']
  ])
})

test('Upstash matches source-confirmed limits without converting unlimited into a zero allowance',async()=>{
  const calls:string[]=[]
  const page=await collectProviderPage('upstash',credentials,now,undefined,fixture(calls))
  const windows=mapProviderQuotaWindows('upstash','fixture',page.observations)
  const search=windows.filter(row=>row.scopeId==='search/database/'+ids[2])
  assert.ok(calls.includes('/v2/search/'+ids[2]) && calls.includes('/v2/vector/index/'+ids[0]))
  assert.doesNotMatch(JSON.stringify(page),/synthetic-secret/)
  assert.deepEqual(search.find(row=>row.metricKey==='upstash.search_resource_queries_today'),
    {connectionId:'fixture',metricKey:'upstash.search_resource_queries_today',scopeId:'search/database/'+ids[2],
      scope:'resource',used:'2',limit:null,limitKind:'unlimited',unit:'requests',currency:null,
      kind:'hard_limit',windowType:'calendar',windowCadence:'day',windowStart:null,windowEnd:null,resetAt:null,
      timezone:null,observedAt:now,sourceRef:'upstash.search.daily-queries',quality:'actual',coverage:'complete'})
  assert.equal(search.find(row=>row.metricKey==='upstash.search_resource_stored_vectors')?.used,'0')
  assert.equal(search.find(row=>row.metricKey==='upstash.search_resource_stored_vectors')?.limit,'500')
  assert.equal(search.find(row=>row.metricKey==='upstash.search_resource_reranks_this_month')?.limit,'12')
  assert.ok(page.observations.some(point=>point.metricId==='upstash.search_resource_writes_per_request_limit' && point.value==='0'))

  const historyCalls:string[]=[]
  await collectProviderHistory('upstash',credentials,date,now,fixture(historyCalls))
  assert.equal(historyCalls.some(path=>ids.some(id=>path.endsWith('/'+id))),false)
})

test('An unrelated details response cannot assign its index limits even when all stats succeed',async()=>{
  const page=await collectProviderPage('upstash',credentials,now,undefined,fixture([],{
    ['/v2/vector/index/'+ids[0]]:()=>Response.json({id:ids[1],max_vector_count:1000})
  }))
  const first=page.observations.filter(point=>point.resourceId==='vector/index/'+ids[0])
  assert.equal(page.error,'invalid_response')
  assert.ok(first.some(point=>point.metricId==='upstash.vector_resource_monthly_reported_cost'))
  assert.ok(first.every(point=>point.kind!=='limit'))
})

test('A quota details rate limit preserves statistics and a missing counter preserves the documented limit',async()=>{
  const page=await collectProviderPage('upstash',credentials,now,undefined,fixture([],{
    ['/v2/vector/index/'+ids[0]]:()=>new Response(null,{status:429,headers:{'retry-after':'60'}}),
    ['/v2/search/'+ids[2]+'/stats']:()=>Response.json({storage_usage:1024})
  }))
  assert.equal(page.error,'rate_limited')
  assert.ok(page.retryAt)
  assert.ok(page.observations.some(point=>point.resourceId==='vector/index/'+ids[0]&&point.kind==='cost'))
  const window=mapProviderQuotaWindows('upstash','fixture',page.observations)
    .find(row=>row.scopeId==='search/database/'+ids[2]&&row.metricKey==='upstash.search_resource_queries_today')
  assert.equal(window?.used,null)
  assert.equal(window?.limit,null)
  assert.equal(window?.limitKind,'unlimited')
  assert.ok(page.refreshResourceMetrics?.some(row=>row.resourceId==='search/database/'+ids[2]&&
    row.metricIds.includes('upstash.search_resource_daily_query_limit')))
})
