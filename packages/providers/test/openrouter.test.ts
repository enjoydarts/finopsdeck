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

test('OpenRouter rejects incomplete or ambiguous Activity even when the response would decode to an empty day', async () => {
  for (const [raw,headers] of [
    ['{"data":[{}],"data":[]}',{}],['{"data":[]}',{'content-range':'items 0-0/5'}],
    ['{"data":[],"has_more":true}',{}],['{"data":[],"next_cursor":"continuation"}',{}],
    ['{"data":[],"total":5}',{}],['{"data":[],"error":{"message":"unavailable"}}',{}]
  ] as const) {
    const fetcher = async (input:RequestInfo|URL) => String(input) === creditsUrl ? Response.json(credits) :
      new Response(raw,{headers:{'content-type':'application/json',...headers}})
    const snapshot = await collectProviderPage('openrouter',credentials,observedAt,undefined,fetcher)
    assert.equal(snapshot.error,'invalid_response')
    assert.equal(snapshot.openRouterActivityDate,undefined)
    await assert.rejects(collectProviderHistory('openrouter',credentials,date,observedAt,fetcher),{code:'invalid_response'})
  }
})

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
  assert.equal(page.openRouterActivityDate,date)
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
  assert.deepEqual(usage?.costEvidence?.openRouterActivityBreakdown,{
    providers:[{label:'Fixture',amount:'0.0123'}],
    models:[{label:'fixture/model-1',amount:'0.0123'}]
  })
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
  assert.equal(page.openRouterActivityDate,oldest)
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
  const zero = explicit.observations.find(point => point.metricId === 'openrouter.daily_inference_cost')
  assert.equal(zero?.value,'0')
  assert.deepEqual(zero?.costEvidence?.openRouterActivityBreakdown,{
    providers:[{label:'Fixture',amount:'0'}],models:[{label:'fixture/model-1',amount:'0'}]
  })
  const empty = await read([])
  assert.equal(empty.error,undefined)
  assert.equal(empty.openRouterActivityDate,date)
  assert.deepEqual(empty.sources,[{id:'credits',status:'available'},{id:'activity',status:'no_data'}])
  assert.equal(empty.observations.length,3)
  assert.equal(empty.observations.find(point => point.metricId === 'openrouter.remaining_credits')?.value,'0')
  const historicalEmpty = await collectProviderHistory('openrouter',credentials,'2026-11-01',observedAt,activityResponse({data:[]}))
  assert.equal(historicalEmpty.openRouterActivityDate,'2026-11-01')
  assert.deepEqual(historicalEmpty.observations,[])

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
    assert.equal(invalid.openRouterActivityDate,undefined)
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
  assert.equal(rateLimited.openRouterActivityDate,undefined)
  assert.equal(rateLimited.retryAt,Date.parse('2026-11-30T22:00:00Z'))
  assert.equal(rateLimited.observations.length,3)
  assert.deepEqual(rateLimited.sources,[
    {id:'credits',status:'available'},{id:'activity',status:'unavailable',error:'rate_limited'}
  ])
  for (const [status,error] of [[206,'invalid_response'],[401,'unauthorized'],[403,'unauthorized'],[500,'upstream_error']] as const) {
    const result = await call({data:[activityRow]},status)
    assert.equal(result.error,error)
    assert.equal(result.openRouterActivityDate,undefined)
    assert.deepEqual(result.observations,rateLimited.observations)
  }
  await assert.rejects(collectProviderHistory('openrouter',credentials,date,observedAt,
    activityResponse(errorBody,429,{'Retry-After':'Mon, 30 Nov 2026 22:00:00 GMT'})),
  {code:'rate_limited',retryAt:Date.parse('2026-11-30T22:00:00Z'),sources:rateLimited.sources})
  await assert.rejects(collectProviderHistory('openrouter',credentials,date,observedAt,
    activityResponse({error:{code:500,message:'Fixture service error'}},500)),
  {code:'upstream_error',httpStatus:500})
})

test('OpenRouter groups signed credit spend by exact provider name and model version', async () => {
  const rows = [
    {...activityRow,provider_name:'Fixture',model_permaslug:'fixture/model-2',usage:-0.003,byok_usage_inference:8},
    {...activityRow,provider_name:'fixture',endpoint_id:'second',usage:0.01,byok_usage_inference:6},
    {...activityRow,provider_name:'Fixture',endpoint_id:'third',usage:0.003,byok_usage_inference:4}
  ]
  for (const order of [rows,[...rows].reverse()]) {
    const page = await collectProviderPage('openrouter',credentials,observedAt,undefined,activityResponse({data:order}))
    const total = page.observations.find(point => point.metricId === 'openrouter.daily_inference_cost')
    const external = page.observations.find(point => point.metricId === 'openrouter.daily_byok_inference_cost')
    assert.equal(total?.value,'0.01')
    assert.deepEqual(total?.costEvidence?.openRouterActivityBreakdown,{
      providers:[{label:'Fixture',amount:'0'},{label:'fixture',amount:'0.01'}],
      models:[{label:'fixture/model-1',amount:'0.013'},{label:'fixture/model-2',amount:'-0.003'}]
    })
    assert.equal(external?.value,'18')
    assert.equal(external?.costEvidence?.openRouterActivityBreakdown,undefined)
  }
})

test('OpenRouter retains the verified daily amount when a detail label is unusable', async () => {
  const invalid = ['', ' Provider', 'Provider\nName', 'Provider\u202eName', '\ud800', 'a'.repeat(257)]
  for (const label of invalid) {
    for (const field of ['provider_name','model_permaslug']) {
      const page = await collectProviderPage('openrouter',credentials,observedAt,undefined,
        activityResponse({data:[activityRow,{...activityRow,endpoint_id:'second',usage:0.02,[field]:label}]}))
      const total = page.observations.find(point => point.metricId === 'openrouter.daily_inference_cost')
      assert.equal(page.error,undefined)
      assert.equal(page.openRouterActivityDate,date)
      assert.equal(total?.value,'0.02')
      assert.equal(total?.costEvidence?.openRouterActivityBreakdown,undefined)
    }
  }
})

test('OpenRouter caps detail independently of the daily credit total', async () => {
  const collect = (rows: readonly unknown[]) => collectProviderPage('openrouter',credentials,observedAt,undefined,activityResponse({data:rows}))
  const groups = Array.from({length:129},(_,index) => ({...activityRow,endpoint_id:'group-' + index,
    provider_name:'Provider ' + index,model_permaslug:'fixture/version-' + index,usage:0.01}))
  const bounded = await collect(groups.slice(0,128))
  const boundedDetail = bounded.observations.find(point => point.metricId === 'openrouter.daily_inference_cost')?.costEvidence?.openRouterActivityBreakdown
  assert.equal(boundedDetail?.providers.length,128)
  assert.equal(boundedDetail?.models.length,128)

  for (const [rows,amount] of [
    [groups.map(row => ({...row,model_permaslug:activityRow.model_permaslug})),'1.29'],
    [groups.map(row => ({...row,provider_name:activityRow.provider_name})),'1.29'],
    [groups.slice(0,45).map(row => ({...row,provider_name:row.provider_name+'界'.repeat(130)})),'0.45']
  ] as const) {
    const page = await collect(rows)
    const total = page.observations.find(point => point.metricId === 'openrouter.daily_inference_cost')
    assert.equal(page.error,undefined)
    assert.equal(page.openRouterActivityDate,date)
    assert.equal(total?.value,amount)
    assert.equal(total?.costEvidence?.openRouterActivityBreakdown,undefined)
  }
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
