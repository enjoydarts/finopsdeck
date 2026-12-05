import assert from 'node:assert/strict'
import {test} from 'node:test'
import {readCloudflareCurrentBillingCycle} from '../cloudflare/current-billing-cycle.ts'
import {findProvider} from '../src/catalog.ts'

const manifest = findProvider('cloudflare')!
const accountId = 'a'.repeat(32)
const credentials = {accountId,apiKey:'fixture-token',databaseId:'legacy'}
const accountUrl = 'https://api.cloudflare.com/client/v4/accounts/' + accountId
const start = '2026-11-15T08:00:00.125Z'
const end = '2026-12-15T08:00:00.125Z'
const through = '2026-11-16T00:00:00.000Z'
const now = new Date('2026-12-04T13:30:00Z')
const a = 'A-fixture', b = 'b-fixture', c = 'C-fixture'
const anchor = '2025-08-15T08:00:00.125Z'

const envelope = (result:unknown) => Response.json({success:true,errors:[],result})
const lifetime = (id:string, from = anchor, until?:string) => ({
  id,start_timestamp:from,end_timestamp:until,billing_cycle_anchor_timestamp:anchor
})
const info = (subscriptions=[lifetime(a)],covered=true) => envelope({covered,subscriptions})
const detail = (id:string, from=start, to=end) => ({
  id,frequency:'monthly',state:'Paid',current_period_start:from,current_period_end:to,
  rate_plan:{scope:'account',externally_managed:false,is_contract:false}
})
const charge = (id:string | undefined, amount:string, fields:Record<string,unknown>={}) => ({
  BillingAccountId:accountId,BillingCurrency:'USD',ChargeCategory:'Usage',SubscriptionId:id,
  ChargePeriodStart:start,ChargePeriodEnd:through,BillingPeriodStart:start,BilledCost:amount,
  CumulatedContractedCost:'99',...fields
})
const usage = (rows:object[]) => envelope(rows)
const routeInfo = '/billable-usage/info'
const routeUsage = '/billable-usage?from=2026-11-15&to=2026-11-16'
const routeTerm = (id:string) => '/subscriptions/' + id

function fixture(routes:Readonly<Record<string,Response>>,asOf=now) {
  const calls:string[] = []
  const result = readCloudflareCurrentBillingCycle(manifest,credentials,asOf,async(input,init)=>{
    const url = String(input)
    assert.ok(url.startsWith(accountUrl + '/'),url)
    const path = url.slice(accountUrl.length)
    calls.push(path)
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(init?.credentials,'omit')
    assert.equal(init?.cache,'no-store')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture-token')
    assert.ok(init?.signal instanceof AbortSignal)
    return routes[path] ?? assert.fail('Unexpected Cloudflare request ' + path)
  })
  return {calls,result}
}

test('verifies three aligned account subscription terms and sums only exact opening charges by original currency',async()=>{
  const {calls,result} = fixture({
    [routeInfo]:info([lifetime('already-ended',anchor,start),lifetime(c),lifetime(b),
      lifetime(a,'2026-11-15T17:00:00.125+09:00'),lifetime('next-term',end)]),
    [routeTerm(a)]:envelope(detail(a,'2026-11-15T17:00:00.125+09:00')),
    [routeTerm(b)]:envelope({...detail(b),state:'Provisioned'}),
    [routeTerm(c)]:envelope(detail(c)),
    [routeUsage]:usage([
      charge(a,'1.125000000000000001',{ChargePeriodStart:'2026-11-15T17:00:00.125000000+09:00'}),
      charge(b,'-0.125',{ServiceName:'Workers'}),
      charge(c,'0',{BillingCurrency:'eur'}),
      charge('old','20',{ChargePeriodStart:'2026-11-15T00:00:00Z',ChargePeriodEnd:start}),
      charge('future','10',{ChargePeriodStart:through,ChargePeriodEnd:'2026-11-17T00:00:00Z'})
    ])
  })
  assert.deepEqual(await result,{
    state:'ready',periodStart:start,periodEnd:end,subscriptionIds:[a,c,b],
    opening:{through,amounts:[{currency:'EUR',amount:'0'},{currency:'USD',amount:'1.000000000000000001',adjustment:true}]}
  })
  assert.equal(calls[0],routeInfo)
  assert.deepEqual(calls.slice(1,4).sort(),[routeTerm(a),routeTerm(c),routeTerm(b)])
  assert.equal(calls[4],routeUsage)
  assert.equal(calls.length,5)
})

test('a UTC midnight cycle or an open opening fragment does not read usage',async()=>{
  const midnightStart='2026-11-15T00:00:00.000Z', midnightEnd='2026-12-01T00:00:00.000Z'
  for (const [from,to,at] of [[midnightStart,midnightEnd,now],[start,end,new Date('2026-11-15T23:59:59.999Z')]] as const) {
    const checkedAt = from===midnightStart ? new Date('2026-11-20T10:00:00Z') : at
    const {calls,result} = fixture({[routeInfo]:info(),[routeTerm(a)]:envelope({...detail(a,from,to),rate_plan:undefined})},checkedAt)
    assert.deepEqual(await result,{state:'ready',periodStart:from,periodEnd:to,subscriptionIds:[a],opening:null})
    assert.deepEqual(calls,[routeInfo,routeTerm(a)])
  }
  const {calls,result}=fixture({[routeInfo]:info(),[routeTerm(a)]:envelope(detail(a)),[routeUsage]:usage([charge(a,'0')])},new Date(through))
  assert.deepEqual(await result,{state:'ready',periodStart:start,periodEnd:end,subscriptionIds:[a],
    opening:{through,amounts:[{currency:'USD',amount:'0'}]}})
  assert.equal(calls.at(-1),routeUsage)
})

test('withholds plans without current owned monthly PayGo terms and stops at three subscription details',async()=>{
  for (const [response,state] of [
    [info([],false),'not_covered'],[info([lifetime(a,anchor,start),lifetime(b,end)]),'no_subscription'],
    [info([lifetime(a),lifetime(b),lifetime(c),lifetime('fourth')]),'unconfirmed_period']
  ] as const) {
    const {calls,result}=fixture({[routeInfo]:response})
    assert.deepEqual(await result,{state})
    assert.deepEqual(calls,[routeInfo])
  }
  const term = detail(a)
  for (const bad of [
    {...term,id:b},{...term,state:'Cancelled'},{...term,state:undefined},{...term,frequency:'yearly'},
    {...term,rate_plan:{...term.rate_plan,scope:'zone'}},{...term,rate_plan:{...term.rate_plan,is_contract:true}},
    {...term,rate_plan:{...term.rate_plan,externally_managed:true}},
    {...term,rate_plan:{...term.rate_plan,is_contract:'false'}},
    {...term,rate_plan:{...term.rate_plan,externally_managed:0}},
    {...term,current_period_start:'2026-11-15T08:00:00.125000001Z'},
    {...term,current_period_end:'2026-12-21T08:00:00.125Z'},
    {...term,current_period_end:undefined}
  ]) {
    const {calls,result}=fixture({[routeInfo]:info(),[routeTerm(a)]:envelope(bad),[routeUsage]:usage([])})
    assert.deepEqual(await result,{state:'unconfirmed_period'},JSON.stringify(bad))
    assert.deepEqual(calls,[routeInfo,routeTerm(a)])
  }
})

test('withholds clocks whose active scopes differ or change inside the current term',async()=>{
  const different = fixture({
    [routeInfo]:info([lifetime(a),lifetime(b)]),[routeTerm(a)]:envelope(detail(a)),
    [routeTerm(b)]:envelope(detail(b,'2026-11-16T08:00:00.125Z','2026-12-16T08:00:00.125Z'))
  })
  assert.deepEqual(await different.result,{state:'different_periods'})
  assert.equal(different.calls.length,3)
  for (const subscriptions of [
    [lifetime(a),lifetime('retired',anchor,'2026-11-16T00:00:00Z')],
    [lifetime(a),lifetime('upcoming','2026-12-14T00:00:00Z')],
    [lifetime(a,anchor,'2026-12-14T00:00:00Z')],
    [lifetime(a,'2026-11-15T09:00:00Z')]
  ]) {
    const {calls,result}=fixture({[routeInfo]:info(subscriptions),[routeTerm(a)]:envelope(detail(a))})
    assert.deepEqual(await result,{state:'unconfirmed_period'})
    assert.deepEqual(calls,[routeInfo,routeTerm(a)])
  }
})

test('the opening requires explicit exact matched scope and withholds ambiguous currencies independently',async()=>{
  const pair = (rows:object[]) => fixture({
    [routeInfo]:info([lifetime(a),lifetime(b)]),
    [routeTerm(a)]:envelope(detail(a)),[routeTerm(b)]:envelope(detail(b)),[routeUsage]:usage(rows)
  }).result
  const usd = charge(a,'1'), eur = charge(b,'0',{BillingCurrency:'EUR'})
  const ready = {state:'ready',periodStart:start,periodEnd:end,subscriptionIds:[a,b]}
  for (const rows of [
    [],[usd],[usd,{...eur,SubscriptionId:undefined}],[usd,{...eur,SubscriptionId:'foreign'}],
    [usd,{...eur,ChargePeriodEnd:'2026-11-16T00:00:00.000000001Z'}],
    [usd,{...eur,BillingPeriodStart:'2026-11-15T08:00:00Z'}],
    [usd,{...eur,BillingAccountId:undefined}],[usd,{...eur,BilledCost:null,ContractedCost:0}]
  ]) assert.deepEqual(await pair(rows),{...ready,opening:null},JSON.stringify(rows))
  for (const blocker of [
    {...usd,CumulatedContractedCost:'300'},{...usd,ChargePeriodStart:'2026-11-15T09:00:00Z'},
    {...usd,ChargeClass:'Correction',BilledCost:'3'},{...usd,ChargePeriodEnd:'broken'}
  ]) assert.deepEqual(await pair([usd,eur,blocker]),{...ready,opening:{through,amounts:[{currency:'EUR',amount:'0'}]}},
    JSON.stringify(blocker))
  const single = fixture({
    [routeInfo]:info(),[routeTerm(a)]:envelope(detail(a)),[routeUsage]:usage([charge(undefined,'0')])
  })
  assert.deepEqual(await single.result,{...ready,subscriptionIds:[a],opening:{through,amounts:[{currency:'USD',amount:'0'}]}})
})

test('native cycle reads preserve permission errors and Retry-After without falling through',async()=>{
  for (const [path,prefix] of [
    [routeInfo,{}],[routeTerm(a),{[routeInfo]:info()}],[routeUsage,{[routeInfo]:info(),[routeTerm(a)]:envelope(detail(a))}]
  ] as const) {
    const retryAt = new Date(Date.now()+120_000).toUTCString()
    const {calls,result} = fixture({...prefix,[path]:new Response(null,{status:429,headers:{'Retry-After':retryAt}})})
    await assert.rejects(result,{code:'rate_limited',retryAt:Date.parse(retryAt)})
    assert.equal(calls.at(-1),path)
    assert.equal(calls.length,Object.keys(prefix).length+1)
  }
  const denied = fixture({[routeInfo]:new Response(null,{status:403})})
  await assert.rejects(denied.result,{code:'unauthorized'})
  const absent = fixture({[routeInfo]:info(),[routeTerm(a)]:new Response(null,{status:404})})
  assert.deepEqual(await absent.result,{state:'unconfirmed_period'})
})
