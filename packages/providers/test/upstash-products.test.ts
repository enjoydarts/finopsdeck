import assert from 'node:assert/strict'
import { test } from 'node:test'
import { collectProviderHistory, collectProviderPage } from '../src/index.ts'
import { mapCostRecords } from '../src/cost-mapping.ts'

const asOf = '2026-12-03T12:00:00.000Z'
const credentials = {email:'fixture@example.com',apiKey:'fixture-read-only-key'}
const vector = '/v2/vector/index/stats', search = '/v2/search/stats', redis = '/v2/redis/databases'
const qstash = '/v2/qstash/users'
const emptyInventories = [{id:'redis_inventory',status:'no_data'},{id:'qstash_inventory',status:'no_data'}]

function upstream(reports: Record<string,Response>, calls: string[]):typeof fetch {
  return async (input,init) => {
    const url = new URL(String(input))
    calls.push(url.pathname + url.search)
    assert.equal(url.origin,'https://api.upstash.com')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Basic '+btoa(credentials.email+':'+credentials.apiKey))
    if (url.pathname === redis || url.pathname === qstash) return reports[url.pathname] ?? Response.json([])
    assert.ok(reports[url.pathname],url.pathname)
    return reports[url.pathname]!
  }
}

test('Upstash reads account-wide Vector and Search without inventing a billing period or an invoice amount', async () => {
  const calls:string[] = []
  const page = await collectProviderPage('upstash',credentials,asOf,undefined,upstream({
    [vector]:new Response('{"record_count":9007199254740993,"request":4,"bandwidth":0,"storage":1024,"billing":0.1234567890123456789,"rerank_count":1}',
      {headers:{'content-type':'application/json'}}),
    [search]:Response.json({record_count:0,request:2,bandwidth:256,storage:0,billing:0,rerank_count:0})
  },calls))
  assert.deepEqual(calls.sort(),[qstash,redis,search,vector].sort())
  assert.equal(page.observations.length,12)
  const vectorPoints = page.observations.filter(point=>point.resourceId==='vector/account')
  assert.deepEqual(vectorPoints.map(({metricId,value,unit})=>[metricId,value,unit]),[
    ['upstash.vector_records','9007199254740993','count'],['upstash.vector_requests','4','requests'],
    ['upstash.vector_bandwidth_bytes','0','bytes'],['upstash.vector_storage_bytes','1024','bytes'],
    ['upstash.vector_reported_cost','0.1234567890123456789','money'],['upstash.vector_reranks','1','requests']
  ])
  assert.ok(page.observations.every(point=>point.coverage==='account' && point.periodStart === undefined && point.periodEnd === undefined))
  assert.deepEqual(page.observations.filter(point=>point.kind==='cost').map(point=>[point.currency,point.value]),[
    ['USD','0.1234567890123456789'],['USD','0']
  ])
  assert.deepEqual(await mapCostRecords('upstash','fixture',page.observations),[])
})

test('Upstash preserves successful products and omits missing billing when another product is rate limited', async () => {
  const page = await collectProviderPage('upstash',credentials,asOf,undefined,upstream({
    [vector]:Response.json({record_count:0}),[search]:new Response(null,{status:429,headers:{'retry-after':'60'}})
  },[]))
  assert.deepEqual(page.observations.map(point=>[point.metricId,point.value]),[['upstash.vector_records','0']])
  assert.equal(page.error,'rate_limited')
  assert.ok(page.retryAt)
  assert.deepEqual(page.sources?.map(({id,status})=>[id,status]),[
    ['vector_account','available'],['search_account','unavailable'],['redis_inventory','no_data'],['qstash_inventory','no_data']
  ])
})

test('Upstash product reports reject ambiguous JSON, wrong shapes, unsigned count violations and incomplete responses', async () => {
  const headers = {'content-type':'application/json'}
  const invalid = [
    new Response('{"billing":0,"billing":1}',{headers}),
    Response.json({record_count:-1}),
    Response.json({storage:1.25}),
    Response.json({billing:'1.25'}),
    Response.json({billing:0},{status:206}),
    Response.json({billing:0},{headers:{'x-next-cursor':'another-page'}})
  ]
  for (const payload of invalid) {
    const page = await collectProviderPage('upstash',credentials,asOf,undefined,upstream({
      [vector]:payload,[search]:Response.json({})
    },[]))
    assert.deepEqual(page.observations,[])
    assert.deepEqual(page.sources,[
      {id:'vector_account',status:'unavailable',error:'invalid_response'},
      {id:'search_account',status:'no_data'},...emptyInventories
    ])
  }
})

test('Upstash keeps account product readings when Redis inventory is unavailable', async () => {
  const page = await collectProviderPage('upstash',credentials,asOf,undefined,upstream({
    [redis]:new Response(null,{status:403}),
    [vector]:new Response(null,{status:403}),
    [search]:Response.json({request:2})
  },[]))
  assert.deepEqual(page.observations.map(({metricId,value})=>[metricId,value]),[['upstash.search_requests','2']])
  assert.deepEqual(page.sources?.map(({id,status})=>[id,status]),[
    ['vector_account','unavailable'],['search_account','available'],['redis_inventory','unavailable'],['qstash_inventory','no_data']
  ])
  assert.equal(page.error,'unauthorized')
})

test('Redis history requests never substitute current Vector or Search readings', async () => {
  const calls:string[] = []
  const page = await collectProviderHistory('upstash',credentials,'2026-12-02',asOf,upstream({},calls))
  assert.deepEqual(calls.sort(),[qstash,redis].sort())
  assert.deepEqual(page.observations,[])
})
