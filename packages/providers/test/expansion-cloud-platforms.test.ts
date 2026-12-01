import assert from 'node:assert/strict'
import test from 'node:test'
import { collectProviderHistory, collectProviderPage } from '../src/index.ts'

const asOf = '2026-11-19T12:00:00.000Z'
const credentials = {apiKey:'fixture-key'}
const account = 'da27223a-18ca-41b9-8844-988226fb65f5'
const periodStart = '2026-11-18T00:00:00.000Z'
const periodEnd = '2026-11-19T00:00:00.000Z'

function read(origin: string, responses: Readonly<Record<string,unknown>>, accept = 'application/json'): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,origin)
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('authorization'),'Bearer fixture-key')
    assert.equal(headers.get('accept'),accept)
    const route = url.pathname + url.search
    assert.ok(Object.hasOwn(responses,route),route)
    return Response.json(responses[route])
  }
}

test('Heroku uses USD for personal invoices, including connections saved with a legacy currency', async () => {
  const token = {...credentials,billingCurrency:'CAD'}
  const fetcher = read('https://api.heroku.com',{
    '/account/invoices':[{
      id:'1cd65244-6f0d-4ec1-8af4-a253a127ce92',period_start:'10/01/2026',period_end:'10/31/2026',
      charges_total:100.12,credits_total:-33.02,total:67.1,updated_at:'2026-11-05T12:00:00Z'
    }],'/account/credits':[]
  },'application/vnd.heroku+json; version=3')
  const page = await collectProviderPage('heroku',token,asOf,undefined,fetcher)
  assert.deepEqual(page.observations.map(row=>[row.metricId,row.value,row.currency]),[
    ['heroku.invoice_total','67.1','USD'],['heroku.invoice_charges','100.12','USD'],['heroku.invoice_credits','-33.02','USD']
  ])
  assert.equal(page.observations[0]?.periodEnd,'2026-11-01T00:00:00.000Z')
  await assert.rejects(collectProviderPage('heroku',{...credentials,billingCurrency:'invalid'},asOf,undefined,fetcher),{code:'invalid_credentials'})
})

test('Northflank keeps credit and finalized invoice amounts separate from complete account daily usage', async () => {
  const start = Date.parse(periodStart) / 1000
  const end = Date.parse(periodEnd) / 1000
  const fetcher = (scope?:unknown) => read('https://api.northflank.com',{
    '/v1/billing/credit-balance':{data:{currency:'usd',total:{available:25,pending:0},customerBalance:{amount:-5},
      lastSyncedAt:'2026-11-19T08:00:00Z'}},
    '/v1/billing/invoices?perPage=50&removeLegacyFields=true':{data:{invoices:[{id:'1',currency:'usd',status:'paid',total:12.123,
      period:{start:Date.parse('2026-10-01T00:00:00Z')/1000,end:Date.parse('2026-11-01T00:00:00Z')/1000}}]},pagination:{count:1,hasNextPage:false}},
    ['/v1/billing/usage?granularity=day&removeLegacyFields=true&startTime=' + start + '&endTime=' + end]:{
      data:{granularity:'day',scope,window:{start,end},usage:[{timestamp:start,currency:'nzd',total:3.46}]},
      pagination:{hasNextPage:false,count:1,unit:'days'}
    }
  })
  const page = await collectProviderPage('northflank',credentials,asOf,undefined,fetcher())
  assert.deepEqual(page.observations.map(row=>[row.metricId,row.value,row.currency]),[
    ['northflank.daily_cost','3.46','NZD'],['northflank.available_credit','25','USD'],
    ['northflank.pending_credit','0','USD'],['northflank.customer_balance_adjustment','-5','USD'],
    ['northflank.invoice_total','12.123','USD']
  ])
  assert.equal((await collectProviderHistory('northflank',credentials,'2026-11-18',asOf,fetcher())).observations.length,1)
  assert.equal((await collectProviderPage('northflank',credentials,asOf,undefined,fetcher({type:'team'}))).error,'invalid_response')
})

test('MatMul Cloud converts exact USD cents and retains rolling spend and limits', async () => {
  const fetcher = read('https://api.matmul.cloud',{'/v1/billing/':{
    balance_cents:1840,frozen:false,verified:false,limits:{daily_spend_limit_cents:5000,max_instances:1,max_jobs:1,
      min_topup_cents:1000,max_topup_cents:10000,daily_topup_limit_cents:10000},window_24h:{spent_24h_cents:160,purchased_24h_cents:0}
  }})
  const page = await collectProviderPage('matmul_cloud',credentials,asOf,undefined,fetcher)
  assert.deepEqual(page.observations.map(row=>[row.metricId,row.value,row.currency]),[
    ['matmul_cloud.credit_balance','18.4','USD'],['matmul_cloud.spent_last_24h','1.6','USD'],
    ['matmul_cloud.purchased_last_24h','0','USD'],['matmul_cloud.daily_spend_limit','50','USD'],
    ['matmul_cloud.instance_limit','1',undefined],['matmul_cloud.min_topup','10','USD'],['matmul_cloud.max_topup','100','USD'],
    ['matmul_cloud.rolling_topup_limit','100','USD'],['matmul_cloud.job_limit','1',undefined],
    ['matmul_cloud.account_frozen','0',undefined],['matmul_cloud.account_verified','0',undefined]
  ])
})

test('GetBlock uses compute unit counts and USD credits without filling a missing balance', async () => {
  const fetcher = (response:unknown):typeof fetch => async(input,init)=>{
    const url=new URL(String(input))
    assert.equal(url.origin,'https://public-api.getblock.io')
    assert.equal(init?.method,'GET')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture-key')
    if(url.pathname==='/api/v1/balance')return Response.json(response)
    assert.ok(['/api/v1/subscription','/api/v1/webhooks/limits','/api/v1/tokens','/api/v1/dedicated',
      '/api/v1/limitless','/api/v1/subscriptions'].includes(url.pathname))
    return new Response(null,{status:403})
  }
  const page = await collectProviderPage('getblock',credentials,asOf,undefined,fetcher({
    cu:{total_balance:845000000,main_balance:745000000,extra_balance:100000000},credits:{balance_cents:0}
  }))
  assert.deepEqual(page.observations.map(row=>[row.metricId,row.value,row.currency]),[
    ['getblock.prepaid_balance','0','USD'],['getblock.compute_units_remaining','845000000',undefined],
    ['getblock.plan_compute_units_remaining','745000000',undefined],['getblock.extra_compute_units_remaining','100000000',undefined]
  ])
  const onlyPrepaid=await collectProviderPage('getblock',credentials,asOf,undefined,fetcher({credits:{balance_cents:0}}))
  assert.deepEqual(onlyPrepaid.observations.map(row=>[row.metricId,row.value]),[['getblock.prepaid_balance','0']])
  assert.ok(onlyPrepaid.sources?.some(source=>source.id==='getblock-cu'&&source.status==='no_data'))
})

test('Hanzo reports the caller wallet spendable balance and native USD components as cents', async () => {
  const fetcher = read('https://api.hanzo.ai',{'/v1/billing/balance':{account:'fixture-account',available:1234,balance:1234,cash:1000,credit:234,due:0}})
  const page = await collectProviderPage('hanzo',credentials,asOf,undefined,fetcher)
  assert.deepEqual(page.observations.map(row=>[row.metricId,row.value,row.currency]),[
    ['hanzo.available_balance','12.34','USD'],['hanzo.ledger_balance','12.34','USD'],
    ['hanzo.cash_balance','10','USD'],['hanzo.promotional_credit','2.34','USD'],['hanzo.amount_due','0','USD']
  ])
})
