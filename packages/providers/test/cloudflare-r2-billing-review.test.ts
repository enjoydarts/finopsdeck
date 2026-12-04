import assert from 'node:assert/strict'
import test from 'node:test'
import {createProviderHttp,maxResponseBytes} from '../../plugin-sdk/src/index.ts'
import {readCloudflareR2BillingReview} from '../cloudflare/r2-billing-review.ts'
import {cloudflareR2PublicAllowances} from '../cloudflare/r2-public-allowances.ts'
import {findProvider} from '../src/catalog.ts'

const manifest = findProvider('cloudflare')!
const accountId = 'a'.repeat(32)
const credentials = {accountId,apiKey:'fixture-token',databaseId:'old-connection'}
const subscriptionId = '3F3CD4CQ6N7FXO7IK6NVFJBOYA'
const api = 'https://api.cloudflare.com/client/v4/accounts/' + accountId
const anchor = '2026-04-15T08:00:00Z'
const start = '2026-11-15T08:00:00Z'
const firstEnd = '2026-11-16T08:00:00Z'
const secondEnd = '2026-11-17T08:00:00Z'
const periodEnd = '2026-12-15T08:00:00Z'
const now = new Date('2026-12-04T00:00:00Z')
const current = {id:subscriptionId,billing_cycle_anchor_timestamp:anchor,start_timestamp:anchor}
const detail = {id:subscriptionId,frequency:'monthly',current_period_start:start,current_period_end:periodEnd}
const jsonHeaders = {'content-type':'application/json'}

function envelope(result:unknown) {
  return {success:true,errors:[],messages:[],result}
}

function info(subscriptions:unknown[] = [current]) {
  return Response.json(envelope({covered:true,subscriptions}))
}

function charge(serviceName:string,unit:string,quantity:unknown,overrides:Record<string,unknown> = {}) {
  return {
    ServiceName:serviceName,ConsumedUnit:unit,ConsumedQuantity:quantity,ChargeCategory:'Usage',ChargeClass:null,
    BillingAccountId:accountId,SubscriptionId:subscriptionId,BillingPeriodStart:start,
    ChargePeriodStart:start,ChargePeriodEnd:firstEnd,...overrides
  }
}

const classA = charge('R2 Standard Class A Operations','operations',0)
const classB = charge('R2 Class B Operations Standard','requests',0)
const storage = charge('R2 Storage Standard','GB-months',0)

function fixture(responses:[Response,Response?,Response?]) {
  const urls = ['/billable-usage/info','/billable-usage','/subscriptions/' + subscriptionId]
  let count = 0
  const fetcher:typeof fetch = async (input,init) => {
    const response = responses[count]
    assert.ok(response,`unexpected Cloudflare request ${String(input)}`)
    assert.equal(String(input),api + urls[count++])
    assert.equal(init?.method,'GET')
    assert.equal(init?.body,undefined)
    assert.equal(init?.redirect,'manual')
    assert.equal(init?.credentials,'omit')
    assert.equal(init?.cache,'no-store')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture-token')
    assert.ok(init?.signal instanceof AbortSignal)
    return response
  }
  return {fetcher,check:() => assert.equal(count,responses.length)}
}

async function review(responses:[Response,Response?,Response?], asOf = now) {
  const {fetcher,check} = fixture(responses)
  const result = await readCloudflareR2BillingReview(manifest,credentials,asOf,fetcher)
  check()
  return result
}

function usage(rows:unknown[]) {return Response.json(envelope(rows))}
function subscription(row:unknown = detail) {return Response.json(envelope(row))}

test('Cloudflare V1 billing paths reject duplicate JSON members, incomplete bodies and oversized responses',async () => {
  for (const path of ['billable-usage','billable-usage/info']) {
    const endpoint = {auth:'bearer',path:'/client/v4/accounts/{accountId}/' + path} as const
    const key = {accountId,apiKey:credentials.apiKey}
    const read = (response:Response) => createProviderHttp(manifest,endpoint,key,async () => response).get()
    await assert.rejects(read(new Response('{"result":{},"\\u0072esult":[],"success":true}',{headers:jsonHeaders})),
      {code:'invalid_response'})
    await assert.rejects(read(Response.json(envelope([]),{status:206})),{code:'invalid_response'})
    for (const header of ['Content-Range','Link','X-Next-Cursor']) {
      await assert.rejects(read(Response.json(envelope([]),{headers:{[header]:'unexpected'}})),{code:'invalid_response'})
    }
    const large = JSON.stringify(envelope(' '.repeat(maxResponseBytes)))
    await assert.rejects(read(new Response(large,{headers:jsonHeaders})),{code:'response_too_large'})
  }
})

test('Cloudflare V1 billing paths propagate Retry-After on 429 and 503 without retrying',async () => {
  const retryAt = new Date(Date.now() + 120_000).toUTCString()
  for (const path of ['billable-usage/info','billable-usage']) {
    const endpoint = {auth:'bearer',path:'/client/v4/accounts/{accountId}/' + path} as const
    for (const [status,code] of [[429,'rate_limited'],[503,'upstream_error']] as const) {
      let count = 0
      const read = createProviderHttp(manifest,endpoint,{accountId,apiKey:credentials.apiKey},async () => {
        count++
        return new Response(null,{status,headers:{'Retry-After':retryAt}})
      })
      await assert.rejects(read.get(),{code,retryAt:Date.parse(retryAt)})
      assert.equal(count,1)
    }
  }
})

test('reviews only the current subscription and returns exact, lagging native usage with explicit zero',async () => {
  assert.deepEqual(cloudflareR2PublicAllowances,{class_a:'1000000',class_b:'10000000',storage:'10'})
  // Keep precision beyond Number.MAX_SAFE_INTEGER and beyond Number fractional accuracy in the mock wire data.
  const wire = JSON.stringify(envelope([
    {...classA,ConsumedQuantity:2,ChargePeriodStart:firstEnd,ChargePeriodEnd:secondEnd},
    {...classA,ConsumedQuantity:'LARGE'},classB,{...storage,ConsumedQuantity:'FRACTION'},
    {...storage,ConsumedQuantity:0.2,ChargePeriodStart:firstEnd,ChargePeriodEnd:secondEnd},
    {...storage,ConsumedQuantity:20,ServiceName:'R2 Infrequent Access Storage'},
    {...storage,ConsumedQuantity:20,ServiceName:'R2 Storage'},
    {...classB,ConsumedQuantity:20,ChargePeriodStart:firstEnd,ChargePeriodEnd:periodEnd},
    {...classA,ConsumedQuantity:20,ServiceName:'R2 Standard Class A Operations (Included)'}
  ])).replace('"LARGE"','9007199254740993').replace('"FRACTION"','0.1000000000000000001')
  const historical = {...current,id:'old-1',start_timestamp:'2025-04-15T08:00:00Z',end_timestamp:anchor}
  const future = {...current,id:'next-1',start_timestamp:periodEnd}
  for (const list of [[historical,current,future],[future,current,historical]]) {
    const result = await review([info(list),new Response(wire,{headers:jsonHeaders}),subscription()])
    assert.deepEqual(result,{
      state:'ready',subscriptionId,anchor:'2026-04-15T08:00:00.000Z',periodStart:'2026-11-15T08:00:00.000Z',
      periodEnd:'2026-12-15T08:00:00.000Z',meters:[
        {id:'class_a',used:'9007199254740995',through:'2026-11-17T08:00:00.000Z'},
        {id:'class_b',used:'0',through:'2026-11-16T08:00:00.000Z'},
        {id:'storage',used:'0.3000000000000000001',through:'2026-11-17T08:00:00.000Z'}
      ]
    })
  }
})

test('explicitly uncovered accounts and absent or overlapping subscription lifetimes stop after Info',async () => {
  for (const [response,state] of [
    [Response.json(envelope({covered:false,subscriptions:[current]})),'notCovered'],
    [info([]),'noCurrentSubscription'],
    [info([{...current,end_timestamp:now.toISOString()}]),'noCurrentSubscription'],
    [info([current,{...current,id:'another'}]),'multipleCurrentSubscriptions']
  ] as const) {
    const result = await review([response])
    assert.equal(result.state,state)
    assert.equal(result.subscriptionId,null)
    assert.equal(result.periodStart,null)
    assert.equal(result.periodEnd,null)
  }
})

test('rejects malformed Info instead of choosing a subscription by order or ignoring bad lifetimes',async () => {
  for (const response of [
    info([current,current]),info([current,{...current,id:'../unexpected'}]),
    info([current,{...current,id:'bad-start',start_timestamp:'2026-11-31T08:00:00Z'}]),
    info([{...current,end_timestamp:anchor}]),info([{...current,end_timestamp:null}]),
    info([{...current,billing_cycle_anchor_timestamp:'2026-04-15T08:00:00.000000001Z'}]),
    Response.json(envelope({covered:'false',subscriptions:[]})),
    Response.json({success:false,errors:[{code:1000}],result:{covered:false,subscriptions:[]}})
  ]) {
    const {fetcher,check} = fixture([response])
    await assert.rejects(readCloudflareR2BillingReview(manifest,credentials,now,fetcher),{code:'invalid_response'})
    check()
  }
})

test('review withholds usage where the current metered period has no evidence or more than one start',async () => {
  for (const rows of [[],[{...classA,SubscriptionId:'different'}],
    [{...classA,BillingPeriodStart:'2026-04-01T00:00:00Z'}],[{...classA,BillingPeriodStart:'2026-11-15T08:00:00.0001Z'}],
    [{...classA,ChargePeriodStart:undefined}],[{...classA,ChargeClass:'Correction'}]]) {
    const data = await review([info(),usage(rows)])
    assert.equal(data.state,'noMeteredPeriod')
    assert.equal(data.periodStart,null)
    assert.equal(data.periodEnd,null)
    assert.ok(data.meters.every(row => row.used === null && row.through === null))
  }
  const otherStart = '2026-11-21T08:00:00Z'
  const data = await review([info(),usage([classA,{...classB,BillingPeriodStart:otherStart,ChargePeriodStart:otherStart,
    ChargePeriodEnd:'2026-11-22T08:00:00Z'}])])
  assert.equal(data.state,'ambiguousMeteredPeriod')
  assert.equal(data.periodStart,null)
  assert.equal(data.periodEnd,null)
})

test('exact-name incompatible units, corrections, missing rows, gaps and overlap withhold only the affected meter',async () => {
  for (const block of [
    {...classA,ConsumedUnit:'bytes'}, {...classA,ConsumedUnit:''}, {...classA,ConsumedQuantity:-1},
    {...classA,ConsumedQuantity:'0'}, {...classA,ConsumedQuantity:undefined}, {...classA,ConsumedQuantity:1.5},
    {...classA,ChargeClass:'Correction'}, {...classA,ChargeCategory:'Purchase'}, {...classA,ZoneId:'b'.repeat(32)},
    {...classA,ZoneName:'example.com'}, {...classA,BillingAccountId:undefined},{...classA,SubscriptionId:'different'},
    {...classA,BillingPeriodStart:undefined}, {...classA,ChargePeriodEnd:undefined},
    {...classA,ChargePeriodEnd:'2026-11-16T08:00:00.000000001Z'},
    {...classA,ChargePeriodStart:firstEnd,ChargePeriodEnd:firstEnd},
    {...classA,ChargePeriodStart:secondEnd,ChargePeriodEnd:'2026-11-18T08:00:00Z'},
    {...classA,ChargePeriodEnd:periodEnd},classA
  ]) {
    const data = await review([info(),usage([classA,block,classB]),subscription()])
    assert.equal(data.state,'ready')
    assert.deepEqual(data.meters,[
      {id:'class_a',used:null,through:null},
      {id:'class_b',used:'0',through:'2026-11-16T08:00:00.000Z'},
      {id:'storage',used:null,through:null}
    ],JSON.stringify(block))
  }
})

test('an explicit non-R2 service family withholds only the exact-name meter it conflicts with',async () => {
  const conflicting = {...classA,ServiceFamilyName:'Workers'}
  const result = await review([info(),usage([conflicting,{...classB,ServiceFamilyName:' R2 '},
    {...storage,ServiceFamilyName:'R2 Storage'}]),subscription()])
  assert.deepEqual(result.meters,[
    {id:'class_a',used:null,through:null},
    {id:'class_b',used:'0',through:'2026-11-16T08:00:00.000Z'},
    {id:'storage',used:'0',through:'2026-11-16T08:00:00.000Z'}
  ])
  const unavailable = await review([info(),usage([conflicting])])
  assert.equal(unavailable.state,'noMeteredPeriod')
})

test('next billing is available only from the matching monthly detail with an exact current period',async () => {
  for (const response of [
    new Response(null,{status:404}),subscription({...detail,id:'other'}),subscription({...detail,frequency:'yearly'}),
    subscription({...detail,current_period_start:'2026-11-15T08:00:00.0001Z'}),
    subscription({...detail,current_period_end:'2026-12-15T08:00:00.0001Z'}),
    subscription({...detail,current_period_start:anchor}),subscription({...detail,current_period_end:undefined}),
    subscription({...detail,current_period_end:now.toISOString()}),subscription({...detail,rate_plan:{scope:'zone'}})
  ]) {
    const data = await review([info(),usage([classA]),response])
    assert.equal(data.state,'ready')
    assert.equal(data.periodEnd,null)
    assert.equal(data.meters[0]?.used,'0')
  }
  const result = await review([info(),usage([classA]),subscription({...detail,
    current_period_start:'2026-11-15T10:00:00.000000+02:00',current_period_end:'2026-12-15T07:00:00-01:00'})])
  assert.equal(result.periodEnd,'2026-12-15T08:00:00.000Z')
})

test('a conflicting subscription status withholds the next billing date and preserves measured usage',async () => {
  for (const state of ['Trial','AwaitingPayment','Cancelled','Expired','Failed','unknown']) {
    const data = await review([info(),usage([classA,classB,storage]),subscription({...detail,state})])
    assert.equal(data.periodEnd,null)
    assert.deepEqual(data.meters,[
      {id:'class_a',used:'0',through:'2026-11-16T08:00:00.000Z'},
      {id:'class_b',used:'0',through:'2026-11-16T08:00:00.000Z'},
      {id:'storage',used:'0',through:'2026-11-16T08:00:00.000Z'}
    ])
  }
  for (const state of ['Paid','Provisioned']) {
    const data = await review([info(),usage([storage]),subscription({...detail,state})])
    assert.equal(data.periodEnd,'2026-12-15T08:00:00.000Z')
  }
})

test('a confirmed later current subscription term withholds stale V1 usage after renewal',async () => {
  const newer = {...detail,state:'Paid',current_period_start:'2026-12-01T08:00:00Z',current_period_end:'2027-01-01T08:00:00Z'}
  const result = await review([info(),usage([classA,classB,storage]),subscription(newer)])
  assert.equal(result.state,'noMeteredPeriod')
  assert.equal(result.subscriptionId,subscriptionId)
  assert.equal(result.periodStart,null)
  assert.equal(result.periodEnd,null)
  assert.ok(result.meters.every(row => row.used === null && row.through === null))

  for (const row of [{...newer,state:'Cancelled'},{...newer,id:'different'},
    {...newer,current_period_start:'2026-12-05T08:00:00Z'},{...newer,rate_plan:{scope:'zone'}}]) {
    const result = await review([info(),usage([classA]),subscription(row)])
    assert.equal(result.state,'ready')
    assert.equal(result.periodStart,'2026-11-15T08:00:00.000Z')
    assert.equal(result.periodEnd,null)
    assert.equal(result.meters[0]?.used,'0')
  }
})

test('unexpected Cloudflare responses and permission errors keep the existing error taxonomy',async () => {
  for (const [responses,expected] of [
    [[new Response(null,{status:403})],{code:'unauthorized',httpStatus:403}],
    [[info(),new Response(null,{status:404})],{code:'upstream_error',httpStatus:404}],
    [[info(),Response.json({...envelope([classA]),result_info:{count:1}})],{code:'invalid_response'}],
    [[info(),usage([classA,{...classB,BillingAccountId:'f'.repeat(32)}])],{code:'invalid_response'}],
    [[info(),usage([null])],{code:'invalid_response'}],
    [[info(),usage([classA]),new Response(null,{status:401})],{code:'unauthorized',httpStatus:401}]
  ] as const) {
    const {fetcher,check} = fixture([...responses])
    await assert.rejects(readCloudflareR2BillingReview(manifest,credentials,now,fetcher),expected)
    check()
  }
})
