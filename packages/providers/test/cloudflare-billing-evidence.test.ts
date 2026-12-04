import assert from 'node:assert/strict'
import {test} from 'node:test'
import {cloudflareBillingPageLimit, readCloudflareBillingEvidence, type CloudflareBillingSource} from '../cloudflare/billing-evidence.ts'
import {findProvider} from '../src/catalog.ts'

const manifest = findProvider('cloudflare')!
const accountId = 'a'.repeat(32)
const credentials = {accountId, apiKey:'fixture-token', databaseId:'old-connection'}
const accountUrl = 'https://api.cloudflare.com/client/v4/accounts/' + accountId
const invoice = {
  id:'event-1', invoice_id:'invoice-1', occurred_at:'2026-11-27T02:21:59.3456+02:00', action:'subscription',
  amount:20.99, amount_to_pay:0.1, currency:'usd', type:'charge', status:'unpaid',
  description:'Private description', receipt_id:'private-receipt', external_invoice_id:'private-external-invoice',
  source_invoice_id:'private-source-invoice', hosted_invoice_url:'https://private.invalid/invoice',
  payer:{email:'person@example.invalid'}, payment_method:{last4:'1234'}
}
const invoiceDisplay = {
  id:'event-1', invoiceId:'invoice-1', occurredAt:'2026-11-27T00:21:59.345Z', action:'subscription',
  amount:'20.99', remaining:'0.1', currency:'USD', type:'charge', status:'unpaid'
}
const subscription = {
  id:'sub-1', price:15, currency:'USD', rate_plan:{id:'business', public_name:'Business Plan', currency:'USD'},
  state:'Paid', frequency:'monthly', current_period_start:'2026-10-03T12:20:00Z', current_period_end:'2026-11-03T12:20:00Z'
}

function success(result: unknown, resultInfo?: unknown) {
  return Response.json({
    success:true, errors:[], messages:[], result,
    ...(resultInfo !== undefined && {result_info:resultInfo})
  })
}

function read<Source extends CloudflareBillingSource>(source:Source, result:unknown, page = 1, resultInfo?:unknown) {
  return readCloudflareBillingEvidence(manifest, credentials, source, page, async () => success(result,resultInfo))
}

test('unpaid invoices use one scoped GET and sum exact remaining amounts by native currency', async () => {
  let requests = 0
  const result = await readCloudflareBillingEvidence(manifest,credentials,'unpaid',1,async (url,init) => {
    requests++
    assert.equal(String(url),accountUrl + '/billing/unpaid-invoice')
    assert.equal(init?.method,'GET')
    assert.equal(init?.body,undefined)
    assert.equal(init?.redirect,'manual')
    assert.equal(init?.cache,'no-store')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture-token')
    return new Response(JSON.stringify({
      success:true, errors:[], messages:[], result:{invoices:[
        invoice,
        {...invoice,id:'event-2',invoice_id:'invoice-2',amount_to_pay:0.2},
        {id:'event-3',invoice_id:'invoice-3',amount_to_pay:0,currency:'EUR'},
        {id:'event-4',invoice_id:'invoice-4',amount_to_pay:0,currency:'USD'}
      ]}
    }).replace('"amount_to_pay":0.2','"amount_to_pay":9007199254740993.23456789123456789'),
    {headers:{'content-type':'application/json'}})
  })
  assert.equal(requests,1)
  assert.equal(result.source,'unpaid')
  assert.equal(result.page,1)
  assert.equal(result.hasNext,false)
  assert.deepEqual(result.rows[0],invoiceDisplay)
  assert.deepEqual(result.totals,[{currency:'EUR',value:'0'},{currency:'USD',value:'9007199254740993.33456789123456789'}])
})

test('unpaid confirms empty only when the invoice list is explicitly empty', async () => {
  assert.deepEqual(await read('unpaid',{invoices:[]}),{source:'unpaid',page:1,hasNext:false,rows:[],totals:[]})
  for (const result of [{},{invoices:null},{invoices:{}},[],null]) {
    await assert.rejects(read('unpaid',result),{code:'invalid_response'})
  }
})

const emptyCredits = {hasRecord:null,eligible:null,currency:null,confirmedBalance:null,originalAmount:null,
  daysRemaining:null,percentConsumed:null,validFrom:null,validTo:null,projectedDepletionAt:null}

test('credits use one account GET and preserve signed int64 cents and provider dates', async () => {
  let requests = 0
  const data = await readCloudflareBillingEvidence(manifest,credentials,'credits',1,async (url,init) => {
    requests++
    assert.equal(String(url),accountUrl + '/billing/credits')
    assert.equal(init?.method,'GET')
    assert.equal(init?.body,undefined)
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture-token')
    return new Response(`{"success":true,"errors":[],"result":{"has_record":true,"eligible":true,"currency":"eur",
      "confirmed_balance_cents":-9223372036854775808,"original_amount_cents":9223372036854775807,
      "percent_consumed":200.125,"days_remaining":-1,"valid_from":"2026-10-10T09:00:00+09:00",
      "valid_to":"2026-11-10T00:00:00Z","projected_depletion_date":"2026-11-01T00:00:00Z",
      "unused":"private diagnostic"}}`,{headers:{'content-type':'application/json'}})
  })
  assert.equal(requests,1)
  assert.deepEqual(data,{source:'credits',page:1,hasNext:false,credits:{hasRecord:true,eligible:true,currency:'EUR',
    confirmedBalance:'-92233720368547758.08',originalAmount:'92233720368547758.07',daysRemaining:'-1',
    percentConsumed:'200.125',validFrom:'2026-10-10T00:00:00.000Z',validTo:'2026-11-10T00:00:00.000Z',
    projectedDepletionAt:'2026-11-01T00:00:00.000Z'}})
})

test('credits distinguish no record, missing fields and a reported zero', async () => {
  assert.deepEqual((await read('credits',{})).credits,emptyCredits)
  assert.deepEqual((await read('credits',{has_record:false,eligible:true,currency:'USD',confirmed_balance_cents:1500,
    valid_to:'2026-11-10T00:00:00Z'})).credits,{...emptyCredits,hasRecord:false,eligible:true})
  assert.deepEqual((await read('credits',{has_record:true,eligible:false,currency:'USD',confirmed_balance_cents:0,
    original_amount_cents:0,days_remaining:0,percent_consumed:0})).credits,{...emptyCredits,hasRecord:true,eligible:false,
    currency:'USD',confirmedBalance:'0',originalAmount:'0',daysRemaining:'0',percentConsumed:'0'})
  assert.deepEqual((await read('credits',{currency:'USD',confirmed_balance_cents:42})).credits,
    {...emptyCredits,currency:'USD',confirmedBalance:'0.42'})
})

test('credits require a valid currency and int64 for money and keep separately reported dates', async () => {
  assert.deepEqual((await read('credits',{has_record:true,currency:'not a currency',confirmed_balance_cents:0,
    original_amount_cents:100,valid_from:'2026-11-02T00:00:00Z',valid_to:'2026-11-01T00:00:00Z',
    projected_depletion_date:'2026-11-01T00:00:00Z'})).credits,{...emptyCredits,hasRecord:true,
    validFrom:'2026-11-02T00:00:00.000Z',validTo:'2026-11-01T00:00:00.000Z',projectedDepletionAt:'2026-11-01T00:00:00.000Z'})
  assert.deepEqual((await read('credits',{currency:'USD',confirmed_balance_cents:1.5,original_amount_cents:1e19,
    percent_consumed:'1',days_remaining:null,valid_from:'2026-02-30T00:00:00Z',valid_to:'2026-11-01T00:00:00Z',
    projected_depletion_date:'2026-11-02T00:00:00Z'})).credits,
  {...emptyCredits,currency:'USD',validTo:'2026-11-01T00:00:00.000Z',projectedDepletionAt:'2026-11-02T00:00:00.000Z'})
})

test('credits reject pagination, partial responses and duplicate financial evidence', async () => {
  const readResponse = (response:Response) => readCloudflareBillingEvidence(manifest,credentials,'credits',1,async () => response)
  await assert.rejects(readCloudflareBillingEvidence(manifest,credentials,'credits',2,async () => assert.fail('unexpected fetch')),
    {code:'unsupported_cursor'})
  for (const result of [null,[],0]) await assert.rejects(read('credits',result),{code:'invalid_response'})
  await assert.rejects(read('credits',{},1,{count:1}),{code:'invalid_response'})
  await assert.rejects(readResponse(Response.json({success:true,result:{}},{status:206})),{code:'invalid_response'})
  await assert.rejects(readResponse(Response.json({success:true,result:{}},{headers:{'x-next-page':'2'}})),{code:'invalid_response'})
  await assert.rejects(readResponse(new Response(`{"success":true,"result":{"has_record":true,"currency":"USD",
    "confirmed_balance_cents":5,"confirmed_balance_cents":1}}`,{headers:{'content-type':'application/json'}})),
  {code:'invalid_response'})
  await assert.rejects(readResponse(new Response(null,{status:503,headers:{'retry-after':'60'}})),(error:unknown) => {
    assert.equal((error as {code:string}).code,'upstream_error')
    assert.ok(Number.isFinite((error as {retryAt:number}).retryAt))
    return true
  })
})

test('unpaid suppresses totals when invoice identity, currency or remaining amount is incomplete', async () => {
  for (const extra of [
    {...invoice,invoice_id:'invoice-2'},
    {...invoice,id:'event-2'},
    {...invoice,id:null,invoice_id:'invoice-2'},
    {...invoice,id:undefined},
    {id:'event-2',amount_to_pay:0,currency:'USD'},
    {id:'event-2',invoice_id:'invoice-2',amount:5,currency:'USD'},
    {id:'event-2',invoice_id:'invoice-2',amount_to_pay:0,currency:'invalid'},
    {id:'event-2',invoice_id:'invoice-2',amount_to_pay:'0',currency:'USD'}
  ]) {
    const data = await read('unpaid',{invoices:[invoice,extra]})
    assert.equal(data.source,'unpaid')
    assert.equal(data.totals,null)
    assert.deepEqual(data.rows[0],invoiceDisplay)
  }
  await assert.rejects(read('unpaid',{invoices:[null]}),{code:'invalid_response'})
})

test('unpaid accepts optional event IDs and still totals uniquely identified invoices', async () => {
  const data = await read('unpaid',{invoices:[
    {...invoice,id:undefined},
    {...invoice,id:undefined,invoice_id:'invoice-2',amount_to_pay:0.2}
  ]})
  assert.deepEqual(data.rows,[
    {...invoiceDisplay,id:null},
    {...invoiceDisplay,id:null,invoiceId:'invoice-2',remaining:'0.2'}
  ])
  assert.deepEqual(data.totals,[{currency:'USD',value:'0.3'}])
  const incomplete = await read('unpaid',{invoices:[{invoice_id:'invoice-1'}]})
  assert.equal(incomplete.rows[0]?.id,null)
  assert.equal(incomplete.totals,null)
})

test('unpaid preserves a reported negative remaining value and withholds totals', async () => {
  const result = await read('unpaid',{invoices:[{...invoice,amount_to_pay:-1}]})
  assert.equal(result.rows[0]?.remaining,'-1')
  assert.equal(result.totals,null)
})

test('billing history requests the selected numeric page and keeps signed activity without deriving totals', async () => {
  let requests = 0
  const result = await readCloudflareBillingEvidence(manifest,credentials,'history',2,async (input,init) => {
    requests++
    const url = new URL(String(input))
    assert.equal(url.origin + url.pathname,accountUrl + '/billing/history')
    assert.deepEqual(Object.fromEntries(url.searchParams),{page:'2',per_page:'50'})
    assert.equal(init?.method,'GET')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture-token')
    return success([
      {...invoice,amount:-5,amount_to_pay:null,type:'credit'},
      {...invoice,id:'event-2',action:'https://private.invalid',status:'x'.repeat(150),occurred_at:'2026-02-30T00:00:00Z'}
    ],{page:2,per_page:50,count:2,total_count:52})
  })
  assert.equal(requests,1)
  assert.deepEqual(result,{
    source:'history',page:2,hasNext:false,rows:[
      {...invoiceDisplay,amount:'-5',remaining:null,type:'credit'},
      {...invoiceDisplay,id:'event-2',action:null,status:null,occurredAt:null}
    ]
  })
})

test('subscriptions show only documented USD prices with consistent reported currency', async () => {
  let requests = 0
  const result = await readCloudflareBillingEvidence(manifest,credentials,'subscriptions',3,async (input,init) => {
    requests++
    const url = new URL(String(input))
    assert.equal(url.origin + url.pathname,accountUrl + '/subscriptions')
    assert.deepEqual(Object.fromEntries(url.searchParams),{page:'3',per_page:'50'})
    assert.equal(init?.method,'GET')
    return success([
      subscription,
      {...subscription,id:'sub-2',currency:'EUR'},
      {...subscription,id:'sub-3',rate_plan:{id:'enterprise',currency:'EUR'}},
      {...subscription,id:'sub-4',currency:null},
      {id:'sub-5',price:0},
      {id:'sub-6',price:'1',currency:'USD'},
      {id:'sub-7',currency:'USD',frequency:'custom',state:'unknown'}
    ])
  })
  assert.equal(requests,1)
  assert.deepEqual(result.rows[0],{
    id:'sub-1',plan:'business',amount:'15',currency:'USD',frequency:'monthly',state:'Paid',
    periodStart:'2026-10-03T12:20:00.000Z',periodEnd:'2026-11-03T12:20:00.000Z'
  })
  assert.deepEqual(result.rows.map(({amount,currency}) => [amount,currency]),[
    ['15','USD'],[null,null],[null,null],[null,null],['0','USD'],[null,null],[null,null]
  ])
  assert.deepEqual(result.rows[6],{
    id:'sub-7',plan:null,amount:null,currency:null,frequency:null,state:null,periodStart:null,periodEnd:null
  })
  assert.equal(result.hasNext,false)
  assert.equal('totals' in result,false)
})

test('pagination verifies the matching request and uses one manual request per page', async () => {
  const full = Array.from({length:50},(_,index) => ({id:'event-' + index}))
  assert.equal((await read('history',full,2)).hasNext,true)
  assert.equal((await read('history',full,2,{count:50,page:2})).hasNext,true)
  assert.equal((await read('history',full,2,{count:50,page:2,total_count:100})).hasNext,false)
  assert.equal((await read('history',full.slice(0,20),2,{count:20,page:2,per_page:20,total_count:44})).hasNext,true)
  assert.equal((await read('history',[invoice],2,{count:1,page:2,per_page:20,total_count:21})).hasNext,false)
  assert.equal((await read('history',[],15,{count:0,page:15,total_count:0})).hasNext,false)
  assert.equal((await read('history',full,cloudflareBillingPageLimit)).hasNext,false)
  for (const resultInfo of [
    null, [], {page:1}, {page:'2'}, {count:2}, {count:-1}, {per_page:0}, {per_page:51},
    {per_page:1.5}, {total_count:50}, {total_count:'51'}, {total_count:9007199254740992}
  ]) {
    await assert.rejects(read('history',[invoice],2,resultInfo),{code:'invalid_response'})
  }
  await assert.rejects(read('history',[...full,{id:'event-extra'}]),{code:'invalid_response'})
  await assert.rejects(read('history',[],2,{total_count:70}),{code:'invalid_response'})
})

test('history and subscriptions retain rows on documented short pages and offer the next page', async () => {
  for (const source of ['history','subscriptions'] as const) {
    const row = source === 'history' ? invoice : subscription
    const result = await read(source,[row],1,{count:1,page:1,per_page:20,total_count:2000})
    assert.equal(result.hasNext,true)
    assert.equal(result.rows[0]?.id,row.id)
    assert.equal((await read(source,[row],2,{count:1,page:2,per_page:20,total_count:40})).hasNext,false)
  }
})

test('history and subscription rows retain reviewed evidence when optional IDs are omitted', async () => {
  const history = await read('history',[{...invoice,id:undefined},{invoice_id:'invoice-2'}])
  assert.deepEqual(history.rows.map(({id,invoiceId}) => [id,invoiceId]),[[null,'invoice-1'],[null,'invoice-2']])
  const subscriptions = await read('subscriptions',[
    {...subscription,id:undefined},
    {rate_plan:{id:'pro'},price:0}
  ])
  assert.deepEqual(subscriptions.rows.map(({id,plan,amount}) => [id,plan,amount]),[[null,'business','15'],[null,'pro','0']])
})

test('invalid or duplicate activity IDs cannot become ambiguous page rows', async () => {
  for (const source of ['history','subscriptions'] as const) {
    for (const result of [{}, [null], [{id:null}], [{id:'https://private.invalid'}], [{id:'same'},{id:'same'}]]) {
      await assert.rejects(read(source,result),{code:'invalid_response'})
    }
  }
})

test('invalid source, page, manifest and credentials are rejected before fetch', async () => {
  const fetcher:typeof fetch = async () => assert.fail('unexpected fetch')
  for (const page of [0,-1,1.5,NaN,Infinity,cloudflareBillingPageLimit + 1,'1' as unknown as number]) {
    await assert.rejects(readCloudflareBillingEvidence(manifest,credentials,'history',page,fetcher),{code:'unsupported_cursor'})
  }
  await assert.rejects(readCloudflareBillingEvidence(manifest,credentials,'unpaid',2,fetcher),{code:'unsupported_cursor'})
  await assert.rejects(readCloudflareBillingEvidence(manifest,credentials,'toString' as CloudflareBillingSource,1,fetcher),
    {code:'unsupported_cursor'})
  await assert.rejects(readCloudflareBillingEvidence({...manifest,id:'other'},credentials,'unpaid',1,fetcher),
    {code:'invalid_manifest'})
  await assert.rejects(readCloudflareBillingEvidence({...manifest,allowedOrigins:['https://private.invalid']},credentials,'unpaid',1,fetcher),
    {code:'invalid_manifest'})
  for (const values of [{...credentials,accountId:'../unsafe'}, {...credentials,apiKey:'invalid\nheader'}, {...credentials,extra:'extra'}]) {
    await assert.rejects(readCloudflareBillingEvidence(manifest,values,'unpaid',1,fetcher),{code:'invalid_credentials'})
  }
})

test('billing reads reject unverified partial or unsuccessful responses and hide provider diagnostics', async () => {
  const readResponse = (response:Response) =>
    readCloudflareBillingEvidence(manifest,credentials,'unpaid',1,async () => response)
  await assert.rejects(readResponse(Response.json({success:false,errors:[{message:'private'}],result:{invoices:[]}})),
    {message:'invalid_response',code:'invalid_response'})
  for (const errors of [[{message:'private'}],{},null]) {
    await assert.rejects(readResponse(Response.json({success:true,errors,result:{invoices:[]}})),
      {message:'invalid_response',code:'invalid_response'})
  }
  await assert.rejects(readResponse(Response.json({success:true,result:{invoices:[]}},{status:206})),{code:'invalid_response'})
  await assert.rejects(readResponse(Response.json({success:true,result:{invoices:[]}},{headers:{'content-range':'items 1-1/77'}})),
    {code:'invalid_response'})
  await assert.rejects(read('unpaid',{invoices:[invoice]},1,{total_count:2}),{code:'invalid_response'})
  let requests = 0
  await assert.rejects(readCloudflareBillingEvidence(manifest,credentials,'unpaid',1,async () => {
    requests++
    return new Response(null,{status:302,headers:{location:'https://private.invalid'}})
  }),{code:'upstream_error',httpStatus:302})
  assert.equal(requests,1)
  await assert.rejects(readResponse(new Response('private diagnostic',{status:403})),
    {message:'unauthorized',code:'unauthorized',httpStatus:403})
  await assert.rejects(readResponse(new Response('private diagnostic',{status:429,headers:{'retry-after':'40'}})),
    (error:unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message,/^rate_limited$/)
      assert.ok('retryAt' in error && typeof error.retryAt === 'number')
      return true
    })
})
