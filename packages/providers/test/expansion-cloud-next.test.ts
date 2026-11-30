import assert from 'node:assert/strict'
import test from 'node:test'
import { collectProviderHistory, collectProviderPage, providerHistoryCadence } from '../src/index.ts'

const asOf = '2026-11-19T12:00:00.000Z'
const credentials = {apiKey:'fixture-token'}
function read(origin: string, responses: Readonly<Record<string,unknown>>, header = 'authorization', value = 'Bearer fixture-token'): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,origin)
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get(header),value)
    const route = url.pathname + url.search
    assert.ok(Object.hasOwn(responses,route),route)
    return Response.json(responses[route])
  }
}

test('Vast.ai preserves a signed prepaid balance in USD', async () => {
  const fetcher = (response: unknown) => read('https://console.vast.ai',{'/api/v0/users/current/':response})
  const current = await collectProviderPage('vast_ai',credentials,asOf,undefined,fetcher({id:802,balance:-3.125,ssh_key:'fixture'}))
  assert.deepEqual(current.observations.map(row=>[row.metricId,row.value,row.unit,row.currency]),[['vast_ai.credit_balance','-3.125','money','USD']])
  assert.ok(!JSON.stringify(current).includes('ssh_key'))
  const zero = await collectProviderPage('vast_ai',credentials,asOf,undefined,fetcher({id:802,balance:0}))
  assert.equal(zero.observations[0]?.value,'0')
  for (const missing of [{id:802},{id:802,balance:null},{id:802,balance:'unknown'}]) {
    await assert.rejects(collectProviderPage('vast_ai',credentials,asOf,undefined,fetcher(missing)),{code:'invalid_response'})
  }
  for (const [status,code] of [[401,'unauthorized'],[403,'unauthorized'],[429,'rate_limited'],[500,'upstream_error']] as const) {
    await assert.rejects(collectProviderPage('vast_ai',credentials,asOf,undefined,async () => new Response('test-only',{status})),{code})
  }
  await assert.rejects(collectProviderPage('vast_ai',credentials,asOf,'1',async () => assert.fail('unexpected continuation')),{code:'unsupported_cursor'})
})

test('Runpod uses the V2 account balance and complete UTC billing bucket', async () => {
  const range = {startTime:'2026-11-18T00:00:00Z',endTime:'2026-11-19T00:00:00Z'}
  const path = '/v2/billing?bucketSize=day&startTime=2026-11-18T00%3A00%3A00.000Z&endTime=2026-11-19T00%3A00%3A00.000Z'
  const fetcher = (count:number) => read('https://api.runpod.io',{
    '/v2/billing/balance':{balanceAmount:0,billingMode:'PREPAID'},
    [path]:{records:[{...range,totalAmount:42.34,podGpuAmount:18.2,serverlessFeeAmount:0}],
      metadata:{query:{...range,bucketSize:'day'},recordCount:count,totals:{totalAmount:42.34}}}
  })
  const current = await collectProviderPage('runpod',credentials,asOf,undefined,fetcher(1))
  assert.deepEqual(current.observations.map(row=>[row.metricId,row.value,row.kind]),[
    ['runpod.account_balance','0','balance'],['runpod.daily_cost','42.34','cost'],
    ['runpod.daily_pod_gpu_cost','18.2','gauge'],['runpod.daily_serverless_fee','0','gauge']
  ])
  assert.equal(current.observations[1]?.periodStart,'2026-11-18T00:00:00.000Z')
  assert.equal(providerHistoryCadence('runpod'),'day')
  const history = await collectProviderHistory('runpod',credentials,'2026-11-18',asOf,fetcher(1))
  assert.equal(history.observations.length,3)
  const partial = await collectProviderPage('runpod',credentials,asOf,undefined,fetcher(2))
  assert.equal(partial.error,'invalid_response')
  assert.equal(partial.observations.length,1)
})

test('Hyperstack exposes account costs and does not infer an unpublished date boundary', async () => {
  const fetcher = read('https://infrahub-api.nexgencloud.com',{
    '/v1/billing/billing/last-day-cost':{status:true,data:{instances_cost:10.22,volumes_cost:0,clusters_cost:4.11,total_cost:14.33}}
  },'api_key','fixture-token')
  const page = await collectProviderPage('hyperstack',credentials,asOf,undefined,fetcher)
  assert.deepEqual(page.observations.map(row=>[row.metricId,row.value]),[
    ['hyperstack.previous_day_cost','14.33'],['hyperstack.previous_day_vm_cost','10.22'],
    ['hyperstack.previous_day_volume_cost','0'],['hyperstack.previous_day_cluster_cost','4.11']
  ])
  assert.equal(page.observations[0]?.reportedDate,undefined)
})

test('IONOS Cloud sums only final invoices for the selected posting month per native currency', async () => {
  const final = (id: string, value: number, unit: string, finallyPosted = true) => ({
    metadata:{invoiceId:id,contractId:'318002123',postingPeriod:'2026-10',finallyPosted},
    total:{quantity:value,unit}
  })
  const fetcher = (records:unknown[]) => read('https://api.ionos.com',{'/billing/invoices/2026-10':records})
  const rows = [final('GY12345',31.09,'EUR'),final('GY12346',5.67,'EUR'),final('GY12347',0,'USD'),final('GY12348',90,'EUR',false)]
  const page = await collectProviderPage('ionos_cloud',credentials,asOf,undefined,fetcher(rows))
  assert.deepEqual(page.observations.filter(row=>row.metricId === 'ionos_cloud.monthly_invoice_total')
    .map(row=>[row.currency,row.value,row.costEvidence]),[['EUR','36.76',undefined],['USD','0',undefined]])
  assert.equal(page.observations[0]?.periodStart,'2026-10-01T00:00:00.000Z')
  assert.equal((await collectProviderHistory('ionos_cloud',credentials,'2026-10-31',asOf,fetcher(rows))).observations.length,5)
  assert.deepEqual((await collectProviderPage('ionos_cloud',credentials,asOf,undefined,fetcher([]))).observations,[])
  await assert.rejects(collectProviderPage('ionos_cloud',credentials,asOf,undefined,fetcher([...rows,rows[0]!])),{code:'invalid_response'})
})

test('Compute Network preserves the reported USD value and cumulative credits separately', async () => {
  const fetcher = read('https://api.compute.tech',{'/v1/balance':{object:'balance',credits:12500,usd:12.50,total_deposited:20000,total_spent:7500}})
  const page = await collectProviderPage('compute_network',credentials,asOf,undefined,fetcher)
  assert.deepEqual(page.observations.map(row=>[row.metricId,row.value,row.unit]),[
    ['compute_network.usd_balance','12.5','money'],
    ['compute_network.remaining_credits','12500','credits'],
    ['compute_network.deposited_credits','20000','credits'],
    ['compute_network.spent_credits','7500','credits']
  ])
})

test('Wasabi preserves account storage, ingress and egress and validates reporting time and count', async () => {
  const path = '/v1/standalone/utilizations?pageNum=0&pageSize=100&from=2026-11-18&to=2026-11-19'
  const stats = {StartTime:'2026-11-18T00:00:00Z',EndTime:'2026-11-19T00:00:00Z',
    CreateTime:'2026-11-19T02:21:09Z',RawStorageSizeBytes:19932281837,
    DownloadBytes:0,UploadBytes:36784,NumAPICalls:22}
  const fetcher = (count: number) => read('https://stats.wasabisys.com',{
    [path]:{PageInfo:{RecordCount:count,PageCount:1,PageSize:100,PageNum:0},Records:[stats]}
  },'authorization','fixture-access:fixture-secret')
  const values = {accessKeyId:'fixture-access',secretAccessKey:'fixture-secret'}
  const page = await collectProviderPage('wasabi',values,asOf,undefined,fetcher(1))
  assert.deepEqual(page.observations.map(row=>[row.metricId,row.value,row.unit]),[
    ['wasabi.daily_stored_bytes','19932281837','bytes'],['wasabi.daily_upload_bytes','36784','bytes'],
    ['wasabi.daily_download_bytes','0','bytes'],['wasabi.daily_api_requests','22','requests']
  ])
  assert.equal(page.observations[0]?.providerUpdatedAt,'2026-11-19T02:21:09.000Z')
  await assert.rejects(collectProviderPage('wasabi',values,asOf,undefined,fetcher(2)),{code:'invalid_response'})
})

test('Atlas Cloud binds billing reads to account scope and preserves balance components and daily cost', async () => {
  const route = '/public/v1/model-costs?scope=account&start_date=2026-11-18&end_date=2026-11-19'
  const amount = (value:string) => ({value,currency:'usd'})
  const fetcher = (scope: string) => read('https://api.atlascloud.ai',{
    '/public/v1/balance':{object:'balance',scope:'account',available:amount('125.123456'),cash:amount('100.000000'),
      bonus:amount('25.123456'),subscription_bonus:amount('0.000000'),frozen:amount('0.000000')},
    [route]:{object:'list',scope,has_more:false,next_page:null,data:[{
      object:'model_cost.bucket',date:'2026-11-18',start_at:'2026-11-18T00:00:00Z',
      end_at:'2026-11-19T00:00:00Z',covered_until:'2026-11-19T00:00:00Z',partial:false,
      results:[{object:'model_cost.result',amount:amount('14.122000')}]
    }]}
  })
  const page = await collectProviderPage('atlas_cloud',credentials,asOf,undefined,fetcher('account'))
  assert.deepEqual(page.observations.map(row=>[row.metricId,row.value,row.currency]),[
    ['atlas_cloud.available_balance','125.123456','USD'],['atlas_cloud.cash_balance','100','USD'],
    ['atlas_cloud.bonus_balance','25.123456','USD'],['atlas_cloud.subscription_bonus_balance','0','USD'],
    ['atlas_cloud.frozen_balance','0','USD'],['atlas_cloud.daily_model_cost','14.122','USD']
  ])
  assert.equal((await collectProviderHistory('atlas_cloud',credentials,'2026-11-18',asOf,fetcher('account'))).observations.length,1)
  const partial = await collectProviderPage('atlas_cloud',credentials,asOf,undefined,fetcher('self'))
  assert.equal(partial.error,'invalid_response')
  assert.equal(partial.observations.length,5)
})
