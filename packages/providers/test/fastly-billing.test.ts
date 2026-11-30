import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderHistory,collectProviderPage,discoverConnectionCapabilities,providerHistoryCadence,syncProviderPage} from '../src/index.ts'

const invoices = 'https://api.fastly.com/billing/v3/invoices'
const latest = invoices + '?limit=1'
const october = invoices + '?limit=100&billing_start_date=2026-10-01&billing_end_date=2026-10-31'
const now = '2026-11-12T06:00:00.000Z'
const credentials = {apiKey:'example'}
const invoice = {
  invoice_id:'24',customer_id:'customerA',currency_code:'EUR',monthly_transaction_amount:123.45,
  billing_start_date:'2026-10-01T00:00:00Z',billing_end_date:'2026-10-31T06:30:00Z',
  invoice_posted_on:'2026-11-02T12:00:00Z',transaction_line_items:[{amount:12,units:10,usage_type:'requests'}]
}

function upstream(responses: readonly (readonly [string,Response])[]) {
  let calls = 0
  const inputs: string[] = []
  const fetcher: typeof fetch = async (input,init) => {
    inputs.push(String(input))
    const [url,response] = responses[calls++] ?? []
    assert.equal(String(input),url)
    assert.equal(init?.method,'GET')
    assert.equal(init?.body,undefined)
    assert.equal(init?.redirect,'manual')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('fastly-key'),credentials.apiKey)
    assert.equal(headers.get('authorization'),null)
    assert.equal(headers.get('accept'),'application/json')
    return response!
  }
  return {fetcher,inputs}
}

test('Fastly snapshot keeps the exact billed amount, customer, invoice ID and source timestamps',async () => {
  const {fetcher,inputs} = upstream([[latest,Response.json({data:[invoice],meta:{next_cursor:'older'}})]])
  const page = await collectProviderPage('fastly',credentials,now,undefined,fetcher)
  assert.deepEqual(inputs,[latest])
  assert.deepEqual(page.observations,[{
    metricId:'fastly.invoiced_amount',kind:'cost',unit:'money',value:'123.45',currency:'EUR',
    resourceId:'invoice/24',coverage:'account',completeness:'complete',source:'api',quality:'actual',observedAt:now,
    periodStart:'2026-10-01T00:00:00.000Z',periodEnd:'2026-10-31T06:30:00.000Z',
    providerUpdatedAt:'2026-11-02T12:00:00.000Z',costEvidence:{billedCost:'123.45',billingAccountId:'customerA'}
  }])
  assert.equal(page.nextCursor,undefined)
})

test('Fastly history follows opaque cursors and preserves earlier partial periods and signed native-currency totals',async () => {
  const second = october + '&cursor=a%2B%2F%3D%26%3F%23'
  const remaining = [
    {...invoice,invoice_id:'25',currency_code:'JPY',monthly_transaction_amount:0,billing_end_date:'2026-10-15T12:00:00+02:00'},
    {...invoice,invoice_id:'26',monthly_transaction_amount:-4.25,billing_start_date:'2026-10-02T00:00:00Z'}
  ]
  const {fetcher,inputs} = upstream([
    [october,Response.json({data:[invoice],meta:{next_cursor:'a+/=&?#'}})],
    [second,Response.json({data:remaining,meta:{next_cursor:null}})]
  ])
  assert.equal(providerHistoryCadence('fastly'),'month')
  const page = await collectProviderHistory('fastly',credentials,'2026-10-31',now,fetcher)
  assert.deepEqual(inputs,[october,second])
  assert.deepEqual(page.observations.map(row => [row.resourceId,row.value,row.currency,row.periodStart,row.periodEnd]),[
    ['invoice/24','123.45','EUR','2026-10-01T00:00:00.000Z','2026-10-31T06:30:00.000Z'],
    ['invoice/25','0','JPY','2026-10-01T00:00:00.000Z','2026-10-15T10:00:00.000Z'],
    ['invoice/26','-4.25','EUR','2026-10-02T00:00:00.000Z','2026-10-31T06:30:00.000Z']
  ])
  assert.ok(page.observations.every(row => row.observedAt === now && row.coverage === 'account' &&
    row.costEvidence?.billingAccountId === 'customerA' && row.costEvidence.billedCost === row.value))
})

test('Fastly handles empty invoice lists, closed UTC boundaries and missing amounts without inventing zero',async () => {
  const leap = invoices + '?limit=100&billing_start_date=2024-02-01&billing_end_date=2024-02-29'
  const {fetcher,inputs} = upstream([
    [latest,Response.json({data:[]})],
    [leap,Response.json({data:[],meta:{next_cursor:''}})],
    [latest,Response.json({data:[{...invoice,monthly_transaction_amount:undefined}]})],
    [latest,Response.json({meta:{total:0}})]
  ])
  const snapshot = await collectProviderPage('fastly',credentials,now,undefined,fetcher)
  assert.deepEqual(snapshot.observations,[])
  assert.deepEqual(snapshot.refreshMetricIds,['fastly.invoiced_amount','fastly.invoiced_product_region_amount'])
  assert.deepEqual(snapshot.sources,[{id:'/billing/v3/invoices',status:'no_data'}])
  const capability = discoverConnectionCapabilities('fastly',snapshot)
  assert.equal(capability.billing,'supported')
  assert.equal(capability.historicalUsage,'unknown')
  assert.equal(capability.resources,'unsupported')
  const history = await collectProviderHistory('fastly',credentials,'2024-02-29',now,fetcher)
  assert.deepEqual(history.observations,[])
  assert.equal(discoverConnectionCapabilities('fastly',history,'history').historicalUsage,'supported')
  assert.deepEqual((await collectProviderHistory('fastly',credentials,'2024-02-28',now,fetcher)).observations,[])
  await assert.rejects(collectProviderHistory('fastly',credentials,'2026-11-30',now,fetcher),{code:'invalid_timestamp'})
  await assert.rejects(collectProviderPage('fastly',credentials,now,undefined,fetcher),{code:'invalid_response'})
  await assert.rejects(collectProviderPage('fastly',credentials,now,undefined,fetcher),{code:'invalid_response'})
  assert.deepEqual(inputs,[latest,leap,latest,latest])
})

test('Fastly keeps reconciled product and region amounts as separate invoice details',async () => {
  const common = {product_line:'Network Services',product_group:'Full Site Delivery',region:'North America',units:1}
  const item = {...common,product_name:'Bandwidth / CDN',usage_type:'bandwidth'}
  const zero = {...common,product_name:'Requests',region:'Europe',usage_type:'requests'}
  const lines = [{...item,amount:125},{...item,amount:-1.55},{...zero,amount:0}]
  const row = {...invoice,transaction_line_items:lines}
  const {fetcher} = upstream([[latest,Response.json({data:[row]})],[october,Response.json({data:[row]})]])
  const productMetric = 'fastly.invoiced_product_region_amount'
  const ids = [
    'invoice-product-region/24/Network%20Services/Full%20Site%20Delivery/Bandwidth%20%2F%20CDN/North%20America',
    'invoice-product-region/24/Network%20Services/Full%20Site%20Delivery/Requests/Europe'
  ]
  const expected = [
    ['fastly.invoiced_amount','invoice/24','123.45','EUR','account'],
    [productMetric,ids[0],'123.45','EUR','resource'],
    [productMetric,ids[1],'0','EUR','resource']
  ]
  const snapshot = await collectProviderPage('fastly',credentials,now,undefined,fetcher)
  const history = await collectProviderHistory('fastly',credentials,'2026-10-31',now,fetcher)
  for (const page of [snapshot,history]) {
    assert.deepEqual(page.observations.map(point => [point.metricId,point.resourceId,point.value,point.currency,point.coverage]),expected)
    for (const detail of page.observations.slice(1)) {
      assert.equal(detail.costEvidence,undefined)
      assert.equal(detail.periodEnd,'2026-10-31T06:30:00.000Z')
      assert.equal(detail.providerUpdatedAt,'2026-11-02T12:00:00.000Z')
    }
  }
  assert.deepEqual(snapshot.resources,[{id:ids[0],name:'Bandwidth / CDN · North America'},{id:ids[1],name:'Requests · Europe'}])
})

test('Fastly preserves an issued total when diagnostic product lines are missing or do not reconcile',async () => {
  const line = {product_line:'Network Services',product_group:'Full Site Delivery',product_name:'CDN',region:'Global'}
  for (const transaction_line_items of [undefined,[],[{...line,amount:0}],[{...line,amount:123.45,region:undefined}],
    [{...line}],[{...line,product_name:'\ud800',amount:123.45}]]) {
    const {fetcher} = upstream([[latest,Response.json({data:[{...invoice,transaction_line_items}]})]])
    const snapshot = await collectProviderPage('fastly',credentials,now,undefined,fetcher)
    assert.deepEqual(snapshot.observations.map(row => [row.metricId,row.value]),[['fastly.invoiced_amount','123.45']])
    assert.deepEqual(snapshot.refreshMetricIds,['fastly.invoiced_amount','fastly.invoiced_product_region_amount'])
  }
})

test('Fastly validates invoice posting and records observation time at snapshot receipt',async () => {
  const queued = '2026-11-02T11:59:00.000Z'
  const received = '2026-11-02T12:01:00.000Z'
  const {fetcher,inputs} = upstream([[latest,Response.json({data:[invoice]})]])
  const page = await collectProviderPage('fastly',credentials,queued,undefined,fetcher,() => {
    assert.deepEqual(inputs,[latest])
    return received
  })
  assert.equal(page.observations[0]?.observedAt,received)
})

test('Fastly uses the completed history receipt time and preserves numeric decimals beyond floating-point precision',async () => {
  const queued = '2026-11-02T11:59:00.000Z'
  const received = '2026-11-02T12:01:00.000Z'
  const next = october + '&cursor=next'
  const amount = '9007199254740992.19'
  const data = JSON.stringify({...invoice,monthly_transaction_amount:amount}).replace(JSON.stringify(amount),amount)
  const raw = new Response(`{"data":[${data}]}`,{
    headers:{'content-type':'application/json'}
  })
  const {fetcher,inputs} = upstream([[october,Response.json({data:[],meta:{next_cursor:'next'}})],[next,raw]])
  const page = await syncProviderPage('fastly',credentials,{kind:'history',date:'2026-10-31',observedAt:queued,receivedAt:() => {
    assert.deepEqual(inputs,[october,next])
    return received
  }},fetcher)
  assert.equal(page.observations[0]?.observedAt,received)
  assert.equal(page.observations[0]?.value,amount)
})

test('Fastly rejects missing identity, currency, posting date and invalid invoice periods',async () => {
  for (const row of [
    {...invoice,customer_id:undefined}, {...invoice,currency_code:undefined}, {...invoice,invoice_id:undefined},
    {...invoice,invoice_posted_on:undefined}, {...invoice,invoice_posted_on:'2026-11-30T12:00:00Z'},
    {...invoice,billing_end_date:invoice.billing_start_date}, {...invoice,billing_start_date:'2026-10-01'}
  ]) {
    const {fetcher} = upstream([[latest,Response.json({data:[row]})]])
    await assert.rejects(collectProviderPage('fastly',credentials,now,undefined,fetcher),{code:'invalid_response'})
  }
  const {fetcher} = upstream([[october,Response.json({data:[{...invoice,billing_start_date:'2026-09-30T23:59:59Z'}]})]])
  await assert.rejects(collectProviderHistory('fastly',credentials,'2026-10-31',now,fetcher),{code:'invalid_response'})
})

test('Fastly rejects incomplete history when a page crosses accounts, repeats an invoice or repeats a cursor',async () => {
  for (const secondPage of [
    {data:[{...invoice,invoice_id:'25',customer_id:'customerB'}]},
    {data:[invoice]},
    {data:[],meta:{next_cursor:'next'}}
  ]) {
    const second = october + '&cursor=next'
    const {fetcher,inputs} = upstream([
      [october,Response.json({data:[invoice],meta:{next_cursor:'next'}})],
      [second,Response.json(secondPage)]
    ])
    await assert.rejects(collectProviderHistory('fastly',credentials,'2026-10-31',now,fetcher),{code:'invalid_response'})
    assert.deepEqual(inputs,[october,second])
  }
})

test('Fastly rejects malformed pagination metadata and an exhausted history request budget',async () => {
  for (const meta of [false,{next_cursor:12},{next_cursor:'x'.repeat(2049)}]) {
    const {fetcher,inputs} = upstream([[october,Response.json({data:[invoice],meta})]])
    await assert.rejects(collectProviderHistory('fastly',credentials,'2026-10-31',now,fetcher),{code:'invalid_response'})
    assert.deepEqual(inputs,[october])
  }
  const pages = Array.from({length:8},(_,index) => [
    october + (index ? '&cursor=p' + index : ''),
    Response.json({data:[{...invoice,invoice_id:String(index + 1)}],meta:{next_cursor:'p' + (index + 1)}})
  ] as const)
  const {fetcher,inputs} = upstream(pages)
  await assert.rejects(collectProviderHistory('fastly',credentials,'2026-10-31',now,fetcher),{code:'invalid_response'})
  assert.deepEqual(inputs,pages.map(([url]) => url))
})

test('Fastly rejects non-200 successes and preserves authentication, upstream and rate-limit failures',async () => {
  for (const [status,code] of [[206,'invalid_response'],[401,'unauthorized'],[403,'unauthorized'],[503,'upstream_error']] as const) {
    const {fetcher} = upstream([[latest,Response.json({data:[invoice]},{status})]])
    await assert.rejects(collectProviderPage('fastly',credentials,now,undefined,fetcher),{code})
  }
  const reset = 1_797_724_800
  const {fetcher,inputs} = upstream([
    [october,Response.json({data:[invoice],meta:{next_cursor:'next'}})],
    [october + '&cursor=next',new Response(null,{status:429,headers:{'Fastly-RateLimit-Reset':String(reset)}})]
  ])
  await assert.rejects(collectProviderHistory('fastly',credentials,'2026-10-31',now,fetcher),{
    code:'rate_limited',retryAt:reset * 1_000,httpStatus:429
  })
  assert.deepEqual(inputs,[october,october + '&cursor=next'])

  const retryAfter = 'Tue, 15 Dec 2026 00:00:00 GMT'
  const retry = upstream([[latest,new Response(null,{status:429,headers:{
    'Fastly-RateLimit-Reset':String(reset),'Retry-After':retryAfter
  }})]])
  await assert.rejects(collectProviderPage('fastly',credentials,now,undefined,retry.fetcher),{
    code:'rate_limited',retryAt:Date.parse(retryAfter),httpStatus:429
  })
})
