import assert from 'node:assert/strict'
import test from 'node:test'
import { collectProviderPage, collectProviderHistory } from '../src/index.ts'

const now = '2026-11-24T12:00:00.000Z'
const credentials = {apiKey:'sample-test-key'}
function reads(origin:string, routes:Record<string,unknown>,key=credentials.apiKey):typeof fetch {
  return async (input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,origin)
    const balancePost = url.origin === 'https://api.nano-gpt.com' && url.pathname === '/api/check-balance'
    assert.equal(init?.method,balancePost ? 'POST' : 'GET')
    assert.equal(init?.body,undefined)
    const headers = new Headers(init?.headers)
    assert.equal(headers.get(balancePost ? 'x-api-key' : 'authorization'),balancePost ? key : 'Bearer ' + key)
    assert.equal(init?.redirect,'manual')
    const path = url.pathname + url.search
    assert.ok(Object.hasOwn(routes,path),path)
    return Response.json(routes[path])
  }
}

test('AI/ML API preserves the credit unit and explicit zero threshold',async () => {
  const legacy=reads('https://api.aimlapi.com',{
    '/v1/billing/balance':{balance:'10000000.000012',lowBalance:false,lowBalanceThreshold:0,lastUpdated:'2026-11-24T11:50:00Z'}
  })
  const page=await collectProviderPage('aimlapi',credentials,now,undefined,async(input,init)=>{
    const url=new URL(String(input));assert.equal(url.origin,'https://api.aimlapi.com')
    return url.pathname==='/v1/billing/balance'?legacy(input,init):new Response(null,{status:403})
  })
  assert.ok(page.observations.every(p=>p.coverage==='resource'&&/^key\/[0-9a-f]{64}$/.test(p.resourceId)))
  assert.deepEqual(page.observations.map(p => [p.value,p.unit,p.providerUpdatedAt,p.currency]),[
    ['10000000.000012','credits','2026-11-24T11:50:00.000Z',undefined],['0','credits','2026-11-24T11:50:00.000Z',undefined],
    ['0','count','2026-11-24T11:50:00.000Z',undefined]
  ])
})

test('Tavily retains account counters when paid logs are forbidden and keeps the supplied key separate',async () => {
  const usage=reads('https://api.tavily.com',{
    '/usage':{key:{usage:55,limit:60},account:{plan_usage:70,plan_limit:800,paygo_usage:0,paygo_limit:null,search_usage:15}}
  })
  const page = await collectProviderPage('tavily',credentials,now,undefined,async(input,init)=>{
    if(String(input)==='https://api.tavily.com/usage')return usage(input,init)
    assert.equal(String(input),'https://api.tavily.com/logs')
    assert.equal(init?.method,'POST')
    assert.deepEqual(JSON.parse(String(init?.body)),{start_date:'2026-11-23',end_date:'2026-11-23',limit:1000,filter_by_api_key:false})
    return new Response(null,{status:403})
  })
  assert.deepEqual(page.observations.filter(p=>p.coverage==='account').map(p => [p.metricId,p.value,p.resourceId]),[
    ['tavily.plan_used','70','account'],['tavily.plan_limit','800','account'],['tavily.paygo_used','0','account'],
    ['tavily.search_credits','15','account']
  ])
  assert.deepEqual(page.observations.filter(p=>p.coverage==='resource').map(p=>[p.metricId,p.value]),
    [['tavily.key_used','55'],['tavily.key_limit','60']])
  assert.ok(page.observations.filter(p=>p.coverage==='resource').every(p=>/^key\/[a-f0-9]{64}$/.test(p.resourceId)))
  assert.ok(page.sources?.some(source=>source.id==='tavily-logs'&&source.status==='unavailable'))
})

test('Firecrawl preserves monthly series identity and excludes key-scoped rows from team totals',async () => {
  const route='/v2/team/credit-usage/historical'
  const tokenRoute='/v2/team/token-usage/historical'
  const period={startDate:'2026-10-01T00:00:00Z',endDate:'2026-10-31T23:59:59Z',apiKey:null}
  const otherHistory={
    [route+'?bin=day']:{success:true,bin:'day',periods:[]},
    [route+'?bin=day&byEndpoint=true']:{success:true,bin:'day',periods:[]},
    [tokenRoute]:{success:true,periods:[]}
  }
  const history=(periods:unknown[])=>collectProviderHistory('firecrawl',credentials,'2026-10-31',now,
    reads('https://api.firecrawl.dev',{...otherHistory,[route]:{success:true,periods}}))
  for (const field of ['creditsUsed','totalCredits']) {
    const page=await history([{...period,[field]:13},{startDate:'2026-11-01T00:00:00Z',endDate:null,creditsUsed:2}])
    assert.equal(page.error,undefined)
    assert.deepEqual(page.observations.map(p=>[p.metricId,p.resourceId,p.value,p.periodEnd,p.reportedDate]),
      [['firecrawl.period_usage','account','13','2026-10-31T23:59:59.000Z',undefined]])
  }
  const mixed=await history([{...period,creditsUsed:2,apiKey:'key 1'}])
  assert.equal(mixed.error,'invalid_response')
  assert.equal(mixed.observations.length,0)
  const snapshot=await collectProviderPage('firecrawl',credentials,now,undefined,reads('https://api.firecrawl.dev',{
    ...otherHistory,'/v2/team/credit-usage':{success:true,data:{remainingCredits:1600,planCredits:1000,billingPeriodStart:null,billingPeriodEnd:null}},
    '/v2/team/token-usage':{success:true,data:{remainingTokens:24000,planTokens:15000}},
    '/v2/concurrency-check':{success:true,concurrency:0,maxConcurrency:2},
    '/v2/team/queue-status':{success:true,jobsInQueue:0,activeJobsInQueue:0,waitingJobsInQueue:0,maxConcurrency:2,mostRecentSuccess:null},
    '/v2/team/activity?limit=100':{success:true,data:[],cursor:null,has_more:false},[route]:{success:true,periods:[]}
  }))
  assert.equal(snapshot.error,undefined)
  assert.deepEqual(snapshot.observations.filter(p=>p.unit==='credits').map(p=>p.value),['1600','1000'])
  assert.ok(snapshot.observations.every(p=>p.resourceId==='account'&&p.currency===undefined))
})

test('SiliconFlow binds the international USD account and fails closed on error envelopes',async () => {
  const request = (data:unknown) => collectProviderPage('siliconflow',credentials,now,undefined,
    reads('https://api.siliconflow.com',{'/v1/user/info':data,'/v1/models':{object:'list',data:[]}}))
  const p = await request({code:20000,status:true,data:{balance:'0.88',chargeBalance:'88.00',totalBalance:'88.88'}})
  assert.deepEqual(p.observations.filter(v=>v.unit==='money').map(v=>[v.value,v.currency]),[['88.88','USD'],['88','USD'],['0.88','USD']])
  const partial=await request({code:40010,status:false,data:{balance:'0'}})
  assert.equal(partial.error,'invalid_response')
  assert.deepEqual(partial.observations.map(v=>[v.metricId,v.value]),[['siliconflow.visible_model_count','0']])
})

test('NanoGPT uses an empty read-only POST and separates money from native Nano and degraded quotas',async () => {
  const key='12345678-1234-4321-abc0-123456789012',day='2026-11-23'
  const zero={requests:0,costUsd:0,refundedUsd:0,netCostUsd:0,inputTokens:0,outputTokens:0,reasoningTokens:0,totalTokens:0}
  const p = await collectProviderPage('nanogpt',{apiKey:key},now,undefined,reads('https://api.nano-gpt.com',{
    ['/api/v1/usage?from='+day+'&to='+day+'&group_by=day,model']:{object:'usage',scope:'current_key',apiKey:{id:1},from:day,to:day,timezone:'UTC',asOf:now,
      groupBy:'day,model',source:{rollupDays:[day],liveDays:[],missingRollupDays:[]},totals:zero,byDay:[],byModel:[],byDayModel:[]},
    '/api/check-balance':{usd_balance:'129.46956147',nano_balance:'26.71801147'},
    '/api/subscription/v1/usage':{active:true,state:'active',period:{currentPeriodEnd:null},limits:{dailyInputTokens:123,weeklyInputTokens:250,dailyImages:null},
      dailyImages:null,dailyInputTokens:{used:11,remaining:112,resetAt:1795564800000},weeklyInputTokens:{used:null,remaining:null,degraded:true}}
  },key))
  assert.equal(p.error,undefined)
  assert.deepEqual(p.observations.filter(v=>v.resourceId==='account').map(v => [v.metricId,v.value]),[
    ['nanogpt.usd_balance','129.46956147'],['nanogpt.nano_balance','26.71801147'],['nanogpt.subscription_active','1'],['nanogpt.daily_input_tokens_limit','123'],
    ['nanogpt.daily_input_tokens_used','11'],['nanogpt.daily_input_tokens_remaining','112'],['nanogpt.weekly_input_tokens_limit','250']
  ])
  assert.equal(p.observations[1]?.unit,'xno')
  assert.equal(p.observations[1]?.currency,undefined)
  assert.equal(p.observations[4]?.resetAt,'2026-11-25T00:00:00.000Z')
})
