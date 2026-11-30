import assert from 'node:assert/strict'
import test from 'node:test'
import { collectProviderPage, collectProviderHistory } from '../src/index.ts'

const now = '2026-11-24T12:00:00.000Z'
const credentials = {apiKey:'sample-test-key'}
function reads(origin:string, routes:Record<string,unknown>):typeof fetch {
  return async (input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,origin)
    const balancePost = url.origin === 'https://api.nano-gpt.com' && url.pathname === '/api/check-balance'
    assert.equal(init?.method,balancePost ? 'POST' : 'GET')
    assert.equal(init?.body,undefined)
    const headers = new Headers(init?.headers)
    assert.equal(headers.get(balancePost ? 'x-api-key' : 'authorization'),balancePost ? credentials.apiKey : 'Bearer ' + credentials.apiKey)
    assert.equal(init?.redirect,'manual')
    const path = url.pathname + url.search
    assert.ok(Object.hasOwn(routes,path),path)
    return Response.json(routes[path])
  }
}

test('AI/ML API preserves the credit unit and explicit zero threshold',async () => {
  const page = await collectProviderPage('aimlapi',credentials,now,undefined,reads('https://api.aimlapi.com',{
    '/v1/billing/balance':{balance:'10000000.000012',lowBalance:false,lowBalanceThreshold:0,lastUpdated:'2026-11-24T11:50:00Z'}
  }))
  assert.deepEqual(page.observations.map(p => [p.value,p.unit,p.providerUpdatedAt,p.currency]),[
    ['10000000.000012','credits','2026-11-24T11:50:00.000Z',undefined],['0','credits','2026-11-24T11:50:00.000Z',undefined]
  ])
})

test('Venice reads admin balances in their own units and daily spend in USD',async () => {
  const page = await collectProviderPage('venice',credentials,now,undefined,reads('https://api.venice.ai',{
    '/api/v1/billing/balance':{balances:{diem:3.25,usd:0,bundledCredits:2,earnedCredits:1},diemEpochAllocation:10},
    '/api/v1/billing/usage-analytics?startDate=2026-11-23&endDate=2026-11-23':{byDate:[{date:'2026-11-23',USD:0.05,DIEM:1.25}]}
  }))
  assert.equal(page.error,undefined)
  assert.deepEqual(page.observations.map(p => [p.value,p.currency]),[
    ['0','USD'],['3.25',undefined],['10',undefined],['2',undefined],['1',undefined],['0.05','USD'],['1.25',undefined]
  ])
  const route = '/api/v1/billing/usage-analytics?startDate=2026-10-03&endDate=2026-10-03'
  const history = (byDate:unknown[]) => collectProviderHistory('venice',credentials,'2026-10-03',now,
    reads('https://api.venice.ai',{[route]:{byDate}}))
  assert.deepEqual((await history([])).observations,[])
  assert.equal((await history([{date:'2026-10-03T00:00:00.000Z',USD:0}])).observations[0]?.value,'0')
  await assert.rejects(history([{date:'2026-10-01',USD:0}]),{code:'invalid_response'})
})

test('Tavily reads only the account counters and omits unconfigured limits',async () => {
  const page = await collectProviderPage('tavily',credentials,now,undefined,reads('https://api.tavily.com',{
    '/usage':{key:{usage:55,limit:60},account:{plan_usage:70,plan_limit:800,paygo_usage:0,paygo_limit:null,search_usage:15}}
  }))
  assert.deepEqual(page.observations.map(p => [p.metricId,p.value,p.resourceId]),[
    ['tavily.plan_used','70','account'],['tavily.plan_limit','800','account'],['tavily.paygo_used','0','account'],
    ['tavily.search_credits','15','account']
  ])
})

test('Firecrawl supports both documented historical fields and excludes key or open rows',async () => {
  const route = '/v2/team/credit-usage/historical'
  const period = {startDate:'2026-10-01T00:00:00Z',endDate:'2026-10-31T23:59:59Z',apiKey:null}
  const history = (periods:unknown[]) => collectProviderHistory('firecrawl',credentials,'2026-10-31',now,
    reads('https://api.firecrawl.dev',{[route]:{success:true,periods}}))
  for (const field of ['creditsUsed','totalCredits']) {
    const page = await history([{...period,[field]:13},{startDate:'2026-11-01T00:00:00Z',endDate:null,creditsUsed:2}])
    assert.equal(page.observations[0]?.metricId,'firecrawl.period_usage')
    assert.equal(page.observations[0]?.value,'13')
  }
  await assert.rejects(history([{...period,creditsUsed:2,apiKey:'key 1'}]),{code:'invalid_response'})
  const snapshot = await collectProviderPage('firecrawl',credentials,now,undefined,reads('https://api.firecrawl.dev',{
    '/v2/team/credit-usage':{success:true,data:{remainingCredits:1600,planCredits:1000,billingPeriodStart:null,billingPeriodEnd:null}},
    [route]:{success:true,periods:[]}
  }))
  assert.deepEqual(snapshot.observations.map(p => p.value),['1600','1000'])
})

test('Novita scales balance integers, preserves invoice decimal precision and honors legacy cents',async () => {
  const route = '/openapi/v1/billing/monthly/bill?startMonth=2026-10&page=1&pageSize=100'
  const invoice = {billingMonth:'2026-10',status:'paid',startTime:'1790812800',endTime:'1793491199',
    totalAmountDecimal:'100.000000000019',totalAmount:'1000000',cashPayAmount:'700500',taxAmount:'23',grossAmount:'10023'}
  const page = await collectProviderPage('novita',credentials,now,undefined,reads('https://api.novita.ai',{
    '/openapi/v1/billing/balance/detail':{availableBalance:'-1500',cashBalance:'0',creditLimit:'10000',pendingCharges:'2',outstandingInvoices:'35'},
    [route]:{data:[invoice,{...invoice,billingMonth:'2026-11',status:'pending'}]}
  }))
  assert.equal(page.error,undefined)
  assert.deepEqual(page.observations.map(p => p.value),['-0.15','0','1','0.0002','0.0035','100.000000000019','70.05','0.23','100.23'])
  const payable = page.observations.find(p => p.metricId === 'novita.invoice_payable')
  assert.equal(payable?.costEvidence?.billedCost,'100.000000000019')
  assert.equal(payable?.periodEnd,'2026-11-01T00:00:00.000Z')
  const history = await collectProviderHistory('novita',credentials,'2026-10-31',now,
    reads('https://api.novita.ai',{[route]:{data:[{...invoice,status:'voided'}]}}))
  assert.deepEqual(history.observations,[])
})

test('SiliconFlow binds the international USD account and fails closed on error envelopes',async () => {
  const request = (data:unknown) => collectProviderPage('siliconflow',credentials,now,undefined,
    reads('https://api.siliconflow.com',{'/v1/user/info':data}))
  const p = await request({code:20000,status:true,data:{balance:'0.88',chargeBalance:'88.00',totalBalance:'88.88'}})
  assert.deepEqual(p.observations.map(v => [v.value,v.currency]),[['88.88','USD'],['88','USD'],['0.88','USD']])
  await assert.rejects(request({code:40010,status:false,data:{balance:'0'}}),{code:'invalid_response'})
})

test('NanoGPT uses an empty read-only POST and separates money from native Nano and degraded quotas',async () => {
  const p = await collectProviderPage('nanogpt',credentials,now,undefined,reads('https://api.nano-gpt.com',{
    '/api/check-balance':{usd_balance:'129.46956147',nano_balance:'26.71801147'},
    '/api/subscription/v1/usage':{active:true,limits:{dailyInputTokens:123,weeklyInputTokens:250,dailyImages:null},
      dailyInputTokens:{used:11,remaining:112,resetAt:1795564800000},weeklyInputTokens:{used:null,remaining:null,degraded:true}}
  }))
  assert.equal(p.error,undefined)
  assert.deepEqual(p.observations.map(v => [v.metricId,v.value]),[
    ['nanogpt.usd_balance','129.46956147'],['nanogpt.nano_balance','26.71801147'],['nanogpt.daily_input_tokens_limit','123'],
    ['nanogpt.daily_input_tokens_used','11'],['nanogpt.daily_input_tokens_remaining','112'],['nanogpt.weekly_input_tokens_limit','250']
  ])
  assert.equal(p.observations[1]?.currency,undefined)
  assert.equal(p.observations[3]?.resetAt,'2026-11-25T00:00:00.000Z')
})
