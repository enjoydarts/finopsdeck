import assert from 'node:assert/strict'
import { test } from 'node:test'
import { collectProviderHistory, collectProviderPage } from '../src/index.ts'
import { mapProviderQuotaWindows } from '../src/quota-mapping.ts'

const credentials = {apiKey:'fixture-management-key'}
const observedAt = '2026-11-30T21:15:00.000Z'
const date = '2026-11-29'
const creditsUrl = 'https://openrouter.ai/api/v1/credits'
const activityUrl = 'https://openrouter.ai/api/v1/activity?date='
const credits = {data:{total_credits:0,total_usage:0}}
const activityRow = {
  date, model:'fixture/model', model_permaslug:'fixture/model-1', endpoint_id:'fixture-endpoint',
  provider_name:'Fixture', usage:0, byok_usage_inference:0,
  requests:2, prompt_tokens:45, completion_tokens:14, reasoning_tokens:3, cached_tokens:5
}

function activityResponse(payload: unknown, status = 200, headers: Record<string,string> = {}) {
  return async (input: RequestInfo | URL) => String(input) === creditsUrl
    ? Response.json(credits)
    : Response.json(payload,{status,headers})
}

test('OpenRouter proves account scope through Credits before requesting previous-day Activity', async () => {
  const calls: string[] = []
  const page = await collectProviderPage('openrouter',credentials,observedAt,undefined,async (input,init) => {
    const url = String(input)
    assert.equal(new Headers(init?.headers).get('Authorization'),'Bearer fixture-management-key')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    calls.push(url)
    if (url === creditsUrl) return Response.json({data:{total_credits:5.75,total_usage:4.25}})
    const rows = [
      '{"date":"2026-11-29","model":"fixture/model","model_permaslug":"fixture/model-1","endpoint_id":"first","provider_name":"Fixture","usage":0.01,"byok_usage_inference":0.125,"requests":9007199254740993,"prompt_tokens":3,"completion_tokens":2,"reasoning_tokens":1,"cached_tokens":0}',
      '{"date":"2026-11-29","model":"fixture/model","model_permaslug":"fixture/model-1","endpoint_id":"second","provider_name":"Fixture","usage":2.3e-3,"byok_usage_inference":0.015,"requests":1,"prompt_tokens":5,"completion_tokens":3,"reasoning_tokens":0,"cached_tokens":2}'
    ]
    return new Response('{"data":[' + rows.join(',') + ']}',{headers:{'Content-Type':'application/json'}})
  })
  assert.deepEqual(calls,[creditsUrl,activityUrl + date])
  assert.equal(page.error,undefined)
  assert.deepEqual(page.sources,[{id:'credits',status:'available'},{id:'activity',status:'available'}])
  assert.deepEqual(Object.fromEntries(page.observations.map(({metricId,value}) => [metricId,value])),{
    'openrouter.credits_purchased':'5.75', 'openrouter.credits_used':'4.25', 'openrouter.remaining_credits':'1.5',
    'openrouter.daily_inference_cost':'0.0123', 'openrouter.daily_byok_inference_cost':'0.14',
    'openrouter.daily_requests':'9007199254740994','openrouter.daily_prompt_tokens':'8',
    'openrouter.daily_completion_tokens':'5','openrouter.daily_reasoning_tokens':'1','openrouter.daily_cached_tokens':'2'
  })
  const usage = page.observations.find(point => point.metricId === 'openrouter.daily_inference_cost')
  assert.equal(usage?.currency,'USD')
  assert.equal(usage?.periodStart,'2026-11-29T00:00:00.000Z')
  assert.equal(usage?.periodEnd,'2026-11-30T00:00:00.000Z')
  assert.equal(usage?.resourceId,'account')
  assert.equal(usage?.coverage,'account')
  assert.deepEqual(mapProviderQuotaWindows('openrouter','fixture',page.observations),[])
})

test('OpenRouter refuses snapshot and history for a workspace key that cannot read account credits', async () => {
  for (const operation of [
    (fetcher: typeof fetch) => collectProviderPage('openrouter',credentials,observedAt,undefined,fetcher),
    (fetcher: typeof fetch) => collectProviderHistory('openrouter',credentials,date,observedAt,fetcher)
  ]) {
    const calls: string[] = []
    await assert.rejects(operation(async input => {
      const url = String(input)
      calls.push(url)
      return url === creditsUrl ? Response.json({error:{code:403,message:'Fixture workspace scope'}},{status:403})
        : Response.json({data:[activityRow]})
    }),{code:'unauthorized',sources:[
      {id:'credits',status:'unavailable',error:'unauthorized'},
      {id:'activity',status:'unavailable',error:'unauthorized'}
    ]})
    assert.deepEqual(calls,[creditsUrl])
  }
})

test('OpenRouter history uses the oldest permitted UTC date and omits credit snapshots', async () => {
  const calls: string[] = []
  const oldest = '2026-10-31'
  const fetcher = async (input: RequestInfo | URL) => {
    const url = String(input)
    calls.push(url)
    return url === creditsUrl ? Response.json(credits) : Response.json({data:[{...activityRow,date:oldest}]})
  }
  const page = await collectProviderHistory('openrouter',credentials,oldest,observedAt,fetcher)
  assert.deepEqual(calls,[creditsUrl,activityUrl + oldest])
  assert.ok(page.observations.length)
  for (const point of page.observations) {
    assert.equal(point.observedAt,observedAt)
    assert.equal(point.periodStart,'2026-10-31T00:00:00.000Z')
    assert.equal(point.periodEnd,'2026-11-01T00:00:00.000Z')
  }
  assert.deepEqual(await collectProviderHistory('openrouter',credentials,'2026-10-30',observedAt,fetcher),{observations:[]})
  await assert.rejects(collectProviderHistory('openrouter',credentials,'2026-11-30',observedAt,fetcher),{code:'invalid_timestamp'})
  assert.equal(calls.length,2)
})

test('OpenRouter distinguishes an explicit zero in Activity from an empty or incomplete report', async () => {
  const read = (data: unknown) => collectProviderPage('openrouter',credentials,observedAt,undefined,activityResponse({data}))
  const explicit = await read([activityRow])
  assert.equal(explicit.observations.find(point => point.metricId === 'openrouter.daily_inference_cost')?.value,'0')
  const empty = await read([])
  assert.equal(empty.error,undefined)
  assert.deepEqual(empty.sources,[{id:'credits',status:'available'},{id:'activity',status:'no_data'}])
  assert.equal(empty.observations.length,3)
  assert.equal(empty.observations.find(point => point.metricId === 'openrouter.remaining_credits')?.value,'0')

  const invalidReports = [
    [{...activityRow,usage:undefined}],
    [{...activityRow,cached_tokens:undefined}],
    [{...activityRow,requests:-1}],
    [{...activityRow,date:'2026-11-28'}],
    [{...activityRow,model_permaslug:undefined}],
    [{...activityRow,workspace_id:'fixture-workspace'}],
    [activityRow,activityRow]
  ]
  for (const rows of invalidReports) {
    const invalid = await read(rows)
    assert.equal(invalid.error,'invalid_response',JSON.stringify(rows))
    assert.deepEqual(invalid.observations,empty.observations)
  }
  await assert.rejects(collectProviderPage('openrouter',credentials,observedAt,undefined,
    async () => Response.json({data:{total_credits:0}})),{code:'invalid_response'})
})

test('OpenRouter keeps known balances on Activity errors and preserves rate-limit retry time', async () => {
  const errorBody = {error:{code:429,message:'Fixture limit'}}
  const call = (payload: unknown,status: number,headers?: Record<string,string>) =>
    collectProviderPage('openrouter',credentials,observedAt,undefined,activityResponse(payload,status,headers))
  const rateLimited = await call(errorBody,429,{'Retry-After':'Mon, 30 Nov 2026 22:00:00 GMT'})
  assert.equal(rateLimited.error,'rate_limited')
  assert.equal(rateLimited.retryAt,Date.parse('2026-11-30T22:00:00Z'))
  assert.equal(rateLimited.observations.length,3)
  assert.deepEqual(rateLimited.sources,[
    {id:'credits',status:'available'},{id:'activity',status:'unavailable',error:'rate_limited'}
  ])
  for (const [status,error] of [[206,'invalid_response'],[401,'unauthorized'],[403,'unauthorized'],[500,'upstream_error']] as const) {
    const result = await call({data:[activityRow]},status)
    assert.equal(result.error,error)
    assert.deepEqual(result.observations,rateLimited.observations)
  }
  await assert.rejects(collectProviderHistory('openrouter',credentials,date,observedAt,
    activityResponse(errorBody,429,{'Retry-After':'Mon, 30 Nov 2026 22:00:00 GMT'})),
  {code:'rate_limited',retryAt:Date.parse('2026-11-30T22:00:00Z'),sources:rateLimited.sources})
  await assert.rejects(collectProviderHistory('openrouter',credentials,date,observedAt,
    activityResponse({error:{code:500,message:'Fixture service error'}},500)),
  {code:'upstream_error',httpStatus:500})
})

test('OpenRouter accepts SQL-style midnight only for the exact requested UTC day', async () => {
  const read = (reportedDate: string) => activityResponse({
    data:[{...activityRow,date:reportedDate,usage:0.0123}]
  })
  const page = await collectProviderPage('openrouter',credentials,observedAt,undefined,read(date+' 00:00:00'))
  assert.equal(page.error,undefined)
  const history = await collectProviderHistory('openrouter',credentials,date,observedAt,read(date+' 00:00:00'))
  for (const collection of [page,history]) {
    const cost = collection.observations.find(row=>row.metricId === 'openrouter.daily_inference_cost')
    assert.deepEqual([cost?.periodStart,cost?.periodEnd,cost?.value,cost?.currency],
      ['2026-11-29T00:00:00.000Z','2026-11-30T00:00:00.000Z','0.0123','USD'])
  }
  for (const reportedDate of ['2026-11-28 00:00:00',date+' 00:00:01',date+' 00:00:00+09:00']) {
    const rejected = await collectProviderPage('openrouter',credentials,observedAt,undefined,read(reportedDate))
    assert.equal(rejected.error,'invalid_response')
    assert.equal(rejected.observations.length,3)
  }
})
