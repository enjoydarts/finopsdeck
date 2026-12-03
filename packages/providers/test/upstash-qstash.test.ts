import assert from 'node:assert/strict'
import {test} from 'node:test'
import {collectProviderHistory,collectProviderPage} from '../src/index.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'

const now = '2026-12-03T12:00:00.000Z'
const day = '2026-12-02'
const first = '10000000-0000-4000-8000-000000000001'
const second = '10000000-0000-4000-8000-000000000002'
const credentials = {email:'fixture@example.com',apiKey:'fixture-read-only-key'}
const x = day + ' 11:33:05.585757103 +0000 UTC'
const userList = [
  {id:second,region:'eu-central-1',max_message_size:2048,max_requests_per_day:0,
    max_requests_per_day_hard:20,token:'synthetic-secret'},
  {id:first,region:'us-east-1',max_message_size:1024,max_requests_per_day:10,
    max_requests_per_day_hard:1000,read_only_token:'synthetic-secret'}
]
const stats = (amount:number) => Response.json({
  dlq_message_count:0,total_monthly_billing:7.25,
  daily_requests:[{x,y:5,workflow_message:2,workflow_run:1}],
  daily_billings:[{x,y:amount}]
})

function upstream(calls:string[],qstash:()=>Response = () => Response.json(userList),
  report:(id:string)=>Response = id => stats(id === first ? 1.25 : 0)):typeof fetch {
  return async (input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,'https://api.upstash.com')
    assert.equal(init?.method,'GET')
    assert.equal(new Headers(init?.headers).get('authorization'),'Basic '+btoa(credentials.email+':'+credentials.apiKey))
    calls.push(url.pathname+url.search)
    if (url.pathname === '/v2/redis/databases') return Response.json([])
    if (['/v2/vector/index','/v2/search'].includes(url.pathname)) return Response.json([])
    if (['/v2/vector/index/stats','/v2/search/stats'].includes(url.pathname)) return Response.json({})
    if (url.pathname === '/v2/qstash/users') {
      assert.equal(url.search,'')
      return qstash()
    }
    const id = url.pathname.split('/').at(-1)
    assert.ok(id === first || id === second)
    assert.equal(url.pathname,'/v2/qstash/stats/'+id)
    return report(id)
  }
}

test('Upstash discovers every QStash region and keeps USD costs and workflow quantities separate', async () => {
  const calls:string[] = []
  const page = await collectProviderPage('upstash',credentials,now,undefined,upstream(calls))
  assert.deepEqual(calls.filter(call=>call.startsWith('/v2/qstash')).sort(),[
    '/v2/qstash/stats/'+first+'?period=1h','/v2/qstash/stats/'+second+'?period=1h','/v2/qstash/users'
  ])
  assert.deepEqual(page.resources?.map(({id,name})=>[id,name]),[['qstash/'+first,'us-east-1'],['qstash/'+second,'eu-central-1']])
  assert.doesNotMatch(JSON.stringify(page),/synthetic-secret|fixture@example\.com/)
  const amountByResource = page.observations.filter(point=>point.metricId==='upstash.qstash_daily_cost').sort((a,b)=>a.resourceId.localeCompare(b.resourceId))
  assert.deepEqual(amountByResource.map(({resourceId,value,currency,periodStart,periodEnd})=>[resourceId,value,currency,periodStart,periodEnd]),[
    ['qstash/'+first,'1.25','USD',day+'T00:00:00.000Z','2026-12-03T00:00:00.000Z'],
    ['qstash/'+second,'0','USD',day+'T00:00:00.000Z','2026-12-03T00:00:00.000Z']
  ])
  const records = await mapCostRecords('upstash','fixture',page.observations)
  assert.deepEqual(records.filter(row=>row.metricId==='upstash.qstash_daily_cost').map(row=>[
    row.reportedCost,row.billedCost,row.effectiveCost,row.serviceName,row.scope
  ]),[['1.25',null,null,'QStash','resource'],['0',null,null,'QStash','resource']])
  assert.ok(page.observations.some(point=>point.metricId==='upstash.qstash_workflow_runs' && point.value==='1'))
  assert.ok(page.observations.some(point=>point.metricId==='upstash.qstash_dlq_messages' && point.value==='0'))
})

test('Upstash QStash history uses a completed UTC day and keeps its other region on a permission failure', async () => {
  const calls:string[] = []
  const page = await collectProviderHistory('upstash',credentials,day,now,
    upstream(calls,undefined,id=>id===second ? new Response(null,{status:403}) : stats(7)))
  assert.ok(calls.includes('/v2/qstash/stats/'+first+'?period=7d'))
  assert.ok(calls.includes('/v2/qstash/stats/'+second+'?period=7d'))
  assert.equal(calls.some(path=>path.startsWith('/v2/vector/index/stats') || path.startsWith('/v2/search/stats')),false)
  assert.ok(page.observations.length > 0)
  assert.ok(page.observations.every(point=>point.resourceId === 'qstash/'+first && point.periodStart===day+'T00:00:00.000Z'))
  assert.equal(page.error,'unauthorized')
})

test('Upstash QStash rejects a duplicate region resource and ambiguous charge dates', async () => {
  const rejected = await collectProviderPage('upstash',credentials,now,undefined,upstream([],()=>{
    return Response.json([userList[0],userList[0]])
  }))
  assert.equal(rejected.error,'invalid_response')
  assert.equal(rejected.observations.length,0)
  const page = await collectProviderPage('upstash',credentials,now,undefined,upstream([],undefined, id =>
    id===first ? Response.json({daily_billings:[{x,y:9},{x,y:0}],dlq_message_count:1}) : stats(2)
  ))
  assert.ok(page.observations.some(point=>point.resourceId==='qstash/'+second && point.metricId==='upstash.qstash_daily_cost'))
  assert.ok(page.observations.every(point=>point.resourceId!=='qstash/'+first || point.metricId!=='upstash.qstash_daily_cost'))
})

test('QStash preserves observable limits and omits the no-limit budget despite an invalid optional field', async () => {
  const page = await collectProviderPage('upstash',credentials,now,undefined,upstream([],()=>Response.json([
    {id:first,region:'us-east-1',budget:0,max_message_size:1024,max_retries:-10},
    {id:second,region:'eu-central-1',budget:2,max_requests_per_day_hard:0}
  ])))
  const limits = page.observations.filter(point=>point.kind==='limit')
  assert.deepEqual(limits.map(({resourceId,metricId,value})=>[resourceId,metricId,value]),[
    ['qstash/'+first,'upstash.qstash_message_size_limit','1024'],
    ['qstash/'+second,'upstash.qstash_hard_daily_request_limit','0'],
    ['qstash/'+second,'upstash.qstash_configured_budget','2']
  ])
  assert.equal(page.error,'invalid_response')
  assert.equal(page.observations.filter(point=>point.metricId==='upstash.qstash_daily_cost').length,2)
})

test('QStash rejects an inventory beyond its write budget without collecting a truncated subset', async () => {
  const calls:string[] = []
  const page = await collectProviderPage('upstash',credentials,now,undefined,upstream(calls,()=>Response.json(
    Array.from({length:33},(_,i)=>({id:'10000000-0000-4000-8000-'+String(i).padStart(12,'0'),region:'us-east-1'}))
  )))
  assert.equal(page.error,'response_too_large')
  assert.deepEqual(page.resources,[])
  assert.equal(calls.some(path=>path.startsWith('/v2/qstash/stats/')),false)
})
