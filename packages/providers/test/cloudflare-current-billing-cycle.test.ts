import assert from 'node:assert/strict'
import {test} from 'node:test'
import {readCloudflareClosedBillingFragment, readCloudflareCurrentBillingCycle} from '../cloudflare/current-billing-cycle.ts'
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

function transport(routes:Readonly<Record<string,Response>>) {
  const calls:string[] = []
  const fetcher: typeof fetch = async(input,init)=>{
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
  }
  return {calls,fetcher}
}

function fixture(routes:Readonly<Record<string,Response>>,asOf=now) {
  const {calls,fetcher} = transport(routes)
  return {calls,result:readCloudflareCurrentBillingCycle(manifest,credentials,asOf,fetcher)}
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

const closeDay = '2026-12-15T00:00:00.000Z'
const settled = new Date('2026-12-16T00:00:00Z')
const routeClose = '/billable-usage?from=2026-11-15&to=2026-12-16'
const archivedTerm = {periodStart:start,periodEnd:end}
const closingCharge = (id:string | undefined,amount:string,fields:Record<string,unknown>={}) =>
  charge(id,amount,{ChargePeriodStart:closeDay,ChargePeriodEnd:end,...fields})

function closeFixture(routes:Readonly<Record<string,Response>>,options:{
  term?:typeof archivedTerm; asOf?:Date; matches?:(ids:readonly string[])=>boolean
}={}) {
  const {calls,fetcher} = transport(routes)
  const matched:string[][] = []
  const result = readCloudflareClosedBillingFragment(manifest,credentials,options.term ?? archivedTerm,
    options.asOf ?? settled,async ids=>{
      assert.deepEqual(calls,[routeInfo])
      matched.push([...ids])
      return options.matches?.(ids) ?? true
    },fetcher)
  return {calls,matched,result}
}

test('closing read proves the archived term scope before fetching its exact signed and zero charges',async()=>{
  const {calls,matched,result}=closeFixture({
    [routeInfo]:info([lifetime('ended',anchor,start),lifetime(c),lifetime(b,start,end),lifetime(a),lifetime('renewed',end)]),
    [routeClose]:usage([
      closingCharge(a,'0',{BillingCurrency:'GBP'}),
      closingCharge(b,'10.000000000000000001',{ChargePeriodEnd:'2026-12-15T17:00:00.125000000+09:00'}),
      closingCharge(c,'-3.5'),
      closingCharge('other','100',{ChargePeriodStart:'2026-12-14T00:00:00Z',ChargePeriodEnd:closeDay}),
      closingCharge('renewed','20',{ChargePeriodStart:end,ChargePeriodEnd:settled.toISOString(),BillingPeriodStart:end})
    ])
  })
  assert.deepEqual(await result,[{currency:'GBP',amount:'0'},{currency:'USD',amount:'6.500000000000000001',adjustment:true}])
  assert.deepEqual(matched,[[a,c,b]])
  assert.deepEqual(calls,[routeInfo,routeClose])
})

test('closing read makes no requests for an open UTC day, a midnight close or an unusable stored term',async()=>{
  for (const options of [
    {asOf:new Date(settled.getTime()-1)}, {term:{periodStart:start,periodEnd:closeDay}},
    {term:{periodStart:start,periodEnd:'2026-12-15T08:00:00.125000001Z'}},
    {term:{periodStart:end,periodEnd:start}}, {term:{periodStart:'2026-12-15T02:00:00Z',periodEnd:end}},
    {term:{periodStart:anchor,periodEnd:end}}
  ]) {
    const {result,calls,matched}=closeFixture({},options)
    assert.deepEqual(await result,[])
    assert.deepEqual(calls,[])
    assert.deepEqual(matched,[])
  }
})

test('closing read withholds usage for changed, uncovered, partial or oversized historical scope',async()=>{
  for (const subscriptions of [
    [],[lifetime(a),lifetime(b),lifetime(c),lifetime('fourth')],
    [lifetime(a),lifetime(b,'2026-11-15T08:00:00.125000001Z',end)],
    [lifetime(a),lifetime(b,start,'2026-12-15T08:00:00.124999999Z')]
  ]) {
    const {calls,result,matched}=closeFixture({[routeInfo]:info(subscriptions)})
    assert.deepEqual(await result,[])
    assert.deepEqual(calls,[routeInfo])
    assert.deepEqual(matched,[])
  }
  const uncovered=closeFixture({[routeInfo]:info([lifetime(a)],false)})
  assert.deepEqual(await uncovered.result,[])
  assert.deepEqual(uncovered.matched,[])
  const changed=closeFixture({[routeInfo]:info()},{matches:()=>false})
  assert.deepEqual(await changed.result,[])
  assert.deepEqual(changed.matched,[[a]])
  assert.deepEqual(changed.calls,[routeInfo])
})

test('closing evidence requires actual BilledCost, exact term anchor, source and unambiguous charge coverage',async()=>{
  const usd=closingCharge(a,'1'), eur=closingCharge(b,'0',{BillingCurrency:'EUR'})
  const pair = (rows:object[])=>closeFixture({[routeInfo]:info([lifetime(a),lifetime(b)]),[routeClose]:usage(rows)}).result
  for (const rows of [
    [],[usd],[usd,{...eur,SubscriptionId:undefined}],[usd,{...eur,SubscriptionId:'other'}],
    [usd,{...eur,BillingCurrency:null}],[usd,{...eur,BilledCost:undefined,ContractedCost:'0'}],
    [usd,{...eur,BillingPeriodStart:closeDay}],[usd,{...eur,BillingAccountId:undefined}],
    [usd,{...eur,ChargeCategory:'Purchase'}],[usd,{...eur,ChargePeriodEnd:'2026-12-15T08:00:00.125000001Z'}]
  ]) assert.deepEqual(await pair(rows),[],JSON.stringify(rows))
  for (const blocker of [
    {...usd,CumulatedContractedCost:'100'}, {...usd,ChargeClass:'Correction'}, {...usd,ChargePeriodEnd:'invalid'},
    {...usd,ChargePeriodStart:'2026-12-14T23:59:59.999999999Z'}
  ]) assert.deepEqual(await pair([usd,eur,blocker]),[{currency:'EUR',amount:'0'}],JSON.stringify(blocker))
  const single = (rows:object[])=>closeFixture({[routeInfo]:info(),[routeClose]:usage(rows)}).result
  assert.deepEqual(await single([closingCharge(undefined,'0')]),[{currency:'USD',amount:'0'}])
  assert.deepEqual(await single([closingCharge(undefined,'0'),closingCharge(a,'0.00')]),[])
})

test('closing reads propagate guarded transport failures',async()=>{
  const denied=closeFixture({[routeInfo]:new Response(null,{status:403})})
  await assert.rejects(denied.result,{code:'unauthorized'})
  const retryAt = new Date(Date.now()+120_000).toUTCString()
  const limited=closeFixture({[routeInfo]:info(),[routeClose]:new Response(null,{status:429,headers:{'Retry-After':retryAt}})})
  await assert.rejects(limited.result,{code:'rate_limited',retryAt:Date.parse(retryAt)})
  assert.deepEqual(limited.calls,[routeInfo,routeClose])
})

test('a February close queries the January anchor and includes only the prior term’s final fragment',async()=>{
  const periodStart='2026-01-31T18:00:00.000Z',periodEnd='2026-02-28T18:00:00.000Z'
  const dayStart='2026-02-28T00:00:00.000Z',nextDay='2026-03-01T00:00:00.000Z'
  const route='/billable-usage?from=2026-01-31&to=2026-03-01'
  const {calls,result}=closeFixture({
    [routeInfo]:info([{...lifetime(a,periodStart),billing_cycle_anchor_timestamp:periodStart}]),
    [route]:usage([
      charge(a,'1',{BillingPeriodStart:periodStart,ChargePeriodStart:periodStart,ChargePeriodEnd:'2026-02-01T00:00:00Z'}),
      charge(a,'2',{BillingPeriodStart:periodStart,ChargePeriodStart:dayStart,ChargePeriodEnd:periodEnd}),
      charge(a,'3',{BillingPeriodStart:periodEnd,ChargePeriodStart:periodEnd,ChargePeriodEnd:nextDay})
    ])
  },{term:{periodStart,periodEnd},asOf:new Date(nextDay)})
  assert.deepEqual(await result,[{currency:'USD',amount:'2'}])
  assert.deepEqual(calls,[routeInfo,route])
})

test('a term query exceeding the guarded response limit cannot publish a partial closing amount',async()=>{
  const {result,calls}=closeFixture({[routeInfo]:info(),[routeClose]:usage([
    closingCharge(a,'1'),closingCharge(a,'2',{ChargeDescription:'x'.repeat(256*1024)})
  ])})
  await assert.rejects(result,{code:'response_too_large'})
  assert.deepEqual(calls,[routeInfo,routeClose])
})
