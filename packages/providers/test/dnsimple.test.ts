import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderHistory, collectProviderPage} from '../src/index.ts'

const creds = {organizationId:'42',apiKey:'fixture-key',billingCurrency:'EUR'}
const now = '2028-03-01T00:00:00.000Z'
const day = '2028-02-29'
const bill = '/v2/42/billing/charges'
const analytics = '/v2/42/dns_analytics'
const domains = '/v2/42/domains'
const zones = '/v2/42/zones'
const invoice = {invoiced_at:'2028-02-29T00:00:00Z',total_amount:'4.25',balance_amount:'1.25',
  reference:'a/17',state:'collected',items:[{amount:'4.25',product_type:'manual',product_id:null,product_reference:null,description:'private'}]}
function page(rows:unknown[],perPage:number,total=rows.length,current=1) {
  return {data:rows,pagination:{current_page:current,per_page:perPage,total_entries:total,total_pages:Math.ceil(total/perPage)}}
}
function dns(groupings:string, rows:unknown[][]) {
  const per = groupings === 'date' ? 1 : 1000
  return {...page(rows,per),data:{headers:groupings === 'date' ? ['volume','date'] : ['date','zone_name','volume'],rows},
    query:{start_date:day,end_date:day,account_id:42,groupings,per_page:per,page:1}}
}
type Route = (url:URL) => unknown
function server(charges:Route,extra?:Route):typeof fetch {
  return async (input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,'https://api.dnsimple.com')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture-key')
    let payload:unknown
    if (url.pathname === bill) {
      assert.equal(url.searchParams.get('start_date'),'2028-02-28')
      assert.equal(url.searchParams.get('end_date'),'2028-03-02')
      assert.equal(url.searchParams.get('per_page'),'100')
      payload = charges(url)
    } else {
      assert.ok([analytics,domains,zones].includes(url.pathname))
      if (url.pathname === analytics) {
        assert.equal(url.searchParams.get('start_date'),day)
        assert.equal(url.searchParams.get('end_date'),day)
      }
      payload = extra ? extra(url) : url.pathname === analytics ? dns(url.searchParams.get('groupings')!,[]) : page([],1)
    }
    return payload instanceof Response ? payload : Response.json(payload)
  }
}
const history = (charges:Route,extra?:Route) => collectProviderHistory('dnsimple',creds,day,now,server(charges,extra))
const snapshot = (charges:Route,extra?:Route) => collectProviderPage('dnsimple',creds,now,undefined,server(charges,extra))

test('DNSimple preserves original invoice and wallet amounts, states and dates without recognizing refund cash flows', async () => {
  const result = await history(() => page([invoice,{...invoice,reference:'R',state:'refunded',total_amount:'0.30',balance_amount:'0',
    items:[{product_type:'manual',amount:'0.3'}]},{...invoice,reference:'next-day',invoiced_at:now},
    {...invoice,reference:'preceding',invoiced_at:'2028-02-28T23:59:59.999999999Z'}],100))
  assert.equal(result.error,undefined)
  const documents = result.observations.filter(row => row.kind === 'cost')
  assert.deepEqual(documents.map(row => [row.metricId,row.resourceId,row.value,row.currency,row.reportedDate,row.periodStart,row.costEvidence?.billingAccountId]),[
    ['dnsimple.invoice_issued_amount','invoice/42/a%2F17','4.25','EUR',day,undefined,'42'],
    ['dnsimple.invoice_issued_amount','invoice/42/R','0.3','EUR',day,undefined,'42']
  ])
  for (const [key,expected] of [
    ['daily_issued_charges',['4.55']],['daily_collected_charges',['4.25']],['daily_refunded_charges',['1']],
    ['invoice_wallet_paid',['1.25','0']],['invoice_refunded',['0','1']],['daily_product_charges',['4.55']]
  ] as const) assert.deepEqual(result.observations.filter(row => row.metricId === 'dnsimple.' + key).map(row => row.value),expected)
  assert.ok(!JSON.stringify(result).includes('daily_outstanding'))
  assert.ok(!JSON.stringify(result).includes('private'))
})

test('DNSimple checks complete bounded charge pages before emitting any billing observations', async () => {
  const calls:string[] = []
  const first = Array.from({length:100},(_,i) => ({...invoice,reference:'invoice-' + i,total_amount:'0',items:[]}))
  const second = {...invoice,total_amount:'9007199254740994.000001'}
  const collected = await history(url => {
    const p = url.searchParams.get('page') ?? '1'
    calls.push(p)
    return page(p === '1' ? first : [second],100,101,Number(p))
  })
  assert.equal(collected.error,undefined)
  assert.deepEqual(calls,['1','2'])
  assert.equal(collected.observations.find(row => row.metricId === 'dnsimple.daily_issued_charges')?.value,second.total_amount)
  for (const wrong of [
    (p:number) => page(p === 1 ? first : [first[0]],100,101,p),
    (p:number) => page(p === 1 ? first : [second],100,p === 1 ? 101 : 102,p),
    () => page(first,100,801),
    () => page([invoice],100,1,2),
    () => page([{...invoice,state:'unknown'}],100)
  ]) await assert.rejects(history(url => wrong(Number(url.searchParams.get('page') ?? 1))),{code:'invalid_response'})
})

test('DNSimple distinguishes recorded zero, absent charges and malformed totals',async () => {
  const empty = await history(() => page([],100))
  assert.equal(empty.observations.length,0)
  const mixed = await history(() => page([
    {...invoice,total_amount:'0',balance_amount:null,items:null},
    {...invoice,reference:'missing',total_amount:null,balance_amount:'0',items:[]}
  ],100))
  assert.equal(mixed.error,undefined)
  assert.deepEqual(mixed.observations.filter(row => row.kind === 'cost').map(row => row.value),['0'])
  assert.deepEqual(mixed.observations.filter(row => row.metricId.endsWith('invoice_wallet_paid')).map(row => row.value),['0'])
  assert.ok(!mixed.observations.some(row => row.metricId.endsWith('daily_issued_charges') || row.metricId.endsWith('daily_collected_charges')))
  await assert.rejects(history(() => page([{...invoice,total_amount:'mistake'}],100)),{code:'invalid_response'})
})

test('DNSimple reads visible inventory counts and separate reported daily DNS queries without inventing account quotas',async () => {
  const result = await snapshot(() => page([],100), url => {
    if (url.pathname === domains) return page([{id:1,account_id:42}],1,22)
    if (url.pathname === zones) return page([],1)
    const grouping = url.searchParams.get('groupings')!
    return dns(grouping,grouping === 'date' ? [[300,day]] : [[day,'a.invalid',300],[day,'b.invalid',0]])
  })
  assert.equal(result.error,undefined)
  const values = result.observations.map(row => [row.metricId,row.value,row.unit])
  assert.deepEqual(values,[['dnsimple.domain_count','22','count'],['dnsimple.zone_count','0','count'],
    ['dnsimple.daily_dns_queries','300','requests'],['dnsimple.daily_zone_queries','300','requests'],['dnsimple.daily_zone_queries','0','requests']])
  const wrong = await snapshot(() => page([],100),url => url.pathname === domains ? page([{id:1,account_id:43}],1) :
    url.pathname === zones ? page([],1) : {...dns(url.searchParams.get('groupings')!,[]),query:{account_id:9}})
  assert.equal(wrong.error,'invalid_response')
  assert.deepEqual(wrong.observations.map(row => row.metricId),['dnsimple.zone_count'])
})

test('DNSimple retains invoice evidence when optional scope reads fail and rejects a widened analytics day',async () => {
  const denied = await snapshot(() => page([invoice],100),() => new Response(null,{status:403}))
  assert.equal(denied.error,undefined)
  assert.ok(denied.observations.some(row => row.metricId === 'dnsimple.invoice_issued_amount'))
  const bad = await history(() => page([invoice],100),url => {
    const group = url.searchParams.get('groupings')!
    return group === 'date' ? dns(group,[[3,'2028-02-28']]) : dns(group,[[day,'a.invalid',2],[day,'a.invalid',2]])
  })
  assert.equal(bad.error,'invalid_response')
  assert.ok(bad.observations.every(row => !row.metricId.endsWith('_queries')))
  await assert.rejects(collectProviderHistory('dnsimple',creds,'2028-03-01',now,async () => assert.fail()),{code:'invalid_timestamp'})
})

test('DNSimple only refreshes successful sources, keeps scoped inventory coverage unknown and enforces account IDs',async () => {
  const partial = await snapshot(() => new Response(null,{status:403}),url =>
    url.pathname === domains ? page([{account_id:42,id:1}],1,5) : new Response(null,{status:403}))
  assert.equal(partial.error,'unauthorized')
  assert.equal(partial.observations[0]?.value,'5')
  assert.equal(partial.observations[0]?.completeness,'unknown')
  assert.deepEqual(partial.refreshMetricIds,['dnsimple.domain_count'])
  const empty = await snapshot(() => page([],100))
  assert.ok(empty.refreshMetricIds?.includes('dnsimple.daily_outstanding'))
  const unsupported = await history(() => page([invoice],100),() => new Response(null,{status:412}))
  assert.equal(unsupported.error,undefined)
  assert.ok(unsupported.observations.some(row => row.metricId === 'dnsimple.invoice_issued_amount'))
  assert.ok(unsupported.observations.every(row => !row.metricId.endsWith('_queries')))
  assert.deepEqual(unsupported.sources?.filter(source => source.restriction === 'plan_required').map(source => source.id),
    ['dnsimple-dns-analytics','dnsimple-zone-analytics'])
  for (const id of ['abc','0','-1','42/other']) {
    await assert.rejects(collectProviderPage('dnsimple',{...creds,organizationId:id},now,undefined,async () => assert.fail()),{code:'invalid_credentials'})
  }
})

test('DNSimple rejects partial zone analytics and never turns missing pages into zero traffic',async () => {
  for (const invalid of ['partial','wrong-day','duplicate-column']) {
    const result = await history(() => page([invoice],100),url => {
      const group = url.searchParams.get('groupings')!
      if (group === 'date') return dns(group,[[0,day]])
      const d = dns(group,[[day,'a.invalid',2]])
      if (invalid === 'partial') return {...d,pagination:{...d.pagination,total_entries:1001,total_pages:2}}
      if (invalid === 'wrong-day') return {...d,query:{...d.query,end_date:'2028-03-01'}}
      return {...d,data:{...d.data,headers:['date','volume','volume']}}
    })
    assert.equal(result.error,'invalid_response')
    assert.deepEqual(result.observations.filter(row => row.metricId.endsWith('_queries')).map(row => row.value),['0'])
  }
})

test('DNSimple retains one document identity when a later read reports a refund, and keeps rate-limit reset evidence',async () => {
  const before = await history(() => page([{...invoice,invoiced_at:'2028-03-01T00:59:59+01:00'}],100))
  const after = await history(() => page([{...invoice,state:'refunded',invoiced_at:'2028-03-01T00:59:59+01:00'}],100))
  const documents = [before,after].map(result => result.observations.find(row => row.kind === 'cost'))
  assert.equal(documents[0]?.resourceId,'invoice/42/a%2F17')
  assert.deepEqual(documents[0],documents[1])
  assert.deepEqual([before,after].map(result => result.observations.find(row => row.metricId.endsWith('.invoice_refunded'))?.value),['0','1'])
  const reset = Math.floor(Date.now()/1000) + 120
  const partial = await snapshot(() => new Response(null,{status:429,headers:{'X-RateLimit-Reset':String(reset)}}))
  assert.equal(partial.error,'rate_limited')
  assert.equal(partial.retryAt,reset * 1000)
  assert.deepEqual(partial.observations.map(row => row.metricId),['dnsimple.domain_count','dnsimple.zone_count'])
})

test('DNSimple replaces earlier collected cohort totals with known zero after a complete all-refunded replay',async () => {
  const original = await history(() => page([invoice],100))
  const corrected = await history(() => page([{...invoice,state:'refunded'}],100))
  const getCollected = (result:typeof original) => result.observations.filter(row => row.metricId === 'dnsimple.daily_collected_charges')
  const [first] = getCollected(original)
  assert.equal(first?.value,'4.25')
  assert.deepEqual(getCollected(corrected),[{...first,value:'0'}])
  assert.deepEqual(getCollected(await history(() => page([],100))),[])
  const mixed = await history(() => page([{...invoice,state:'refunded'},{...invoice,reference:'other',total_amount:null}],100))
  assert.deepEqual(getCollected(mixed),[])
})

test('DNSimple selects UTC issue instants even when local invoice dates fall on either neighboring date',async () => {
  const rows = [
    ['first','2028-02-28T12:00:00-12:00'],['last','2028-03-01T13:59:59.999999999+14:00'],
    ['previous','2028-02-29T13:59:59.999999999+14:00'],['next','2028-02-29T12:00:00-12:00']
  ].map(([reference,invoiced_at]) => ({...invoice,reference,invoiced_at}))
  const result = await history(() => page(rows,100))
  assert.deepEqual(result.observations.filter(row => row.kind === 'cost').map(row => row.resourceId),['invoice/42/first','invoice/42/last'])
})

test('DNSimple plan restrictions do not make permitted Analytics history fail', async () => {
  const forbiddenPlan = () => new Response(null,{status:412})
  const result = await history(forbiddenPlan,url => dns(url.searchParams.get('groupings')!,[]))
  assert.equal(result.error,undefined)
  assert.deepEqual(result.observations,[])
  assert.deepEqual(result.sources?.find(source=>source.id === 'dnsimple-billing-charges'),
    {id:'dnsimple-billing-charges',status:'unavailable',restriction:'plan_required'})
  await assert.rejects(history(forbiddenPlan,forbiddenPlan),{code:'upstream_error',httpStatus:412})
})
