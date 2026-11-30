import assert from 'node:assert/strict'
import {test} from 'node:test'
import {collectProviderHistory, collectProviderPage, providerHistoryCadence} from '../src/index.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'

const org = 'aaaaaaaaaaaaaaaaaaaaaaaa'
const project = 'bbbbbbbbbbbbbbbbbbbbbbbb'
const id = 'cccccccccccccccccccccccc'
const credentials = {organizationId:org,clientId:'mdb_sa_id_test',clientSecret:'mdb_sa_sk_test'}
const now = '2025-03-14T12:00:00.000Z'
const base = '/api/atlas/v2/orgs/' + org + '/invoices'
const issued = {id,orgId:org,statusName:'CLOSED',startDate:'2025-02-01T00:00:00Z',endDate:'2025-03-01T00:00:00Z',
  amountBilledCents:3225,amountPaidCents:100,salesTaxCents:350,creditsCents:87,startingBalanceCents:30}
const lines = [{totalPriceCents:20,groupId:project,clusterName:'primary',note:'PII@example.com'},
  {totalPriceCents:11,groupId:project,clusterName:'primary',groupName:'PII@example.com'},
  {totalPriceCents:-2,groupId:project}, {totalPriceCents:10}]
const pending = {...issued,id:'dddddddddddddddddddddddd',statusName:'PENDING',startDate:'2025-03-01T00:00:00Z',
  endDate:'2025-04-01T00:00:00Z',amountBilledCents:1102,creditsCents:0,lineItems:lines}
const self = {rel:'self',href:'https://cloud.mongodb.com'+base}
const page = (...results:unknown[]) => ({results,totalCount:results.length,links:[self]})
function network(replies:Record<string,unknown>) {
  const requests:Request[] = []
  const fetcher:typeof fetch = async (input,init) => {
    const req = new Request(input,init)
    requests.push(req)
    const url = new URL(req.url)
    const path = url.pathname
    if (path === '/api/oauth/token') return Response.json({access_token:'ephemeral',token_type:'Bearer',expires_in:3600})
    const reply = replies[path+'?pageNum='+url.searchParams.get('pageNum')] ?? replies[path]
    if (reply === undefined) return new Response(null,{status:404})
    return reply instanceof Response ? reply : Response.json(reply)
  }
  return {requests,fetcher}
}

test('Atlas preserves USD cents, separates pending and issued charges, and groups project and cluster line items',async () => {
  const {requests,fetcher} = network({[base+'/pending']:page(pending),[base]:page(issued),[base+'/'+id]:{...issued,lineItems:lines}})
  const result = await collectProviderPage('mongodb_atlas',credentials,now,undefined,fetcher)
  assert.equal(result.error,undefined)
  assert.deepEqual(requests.map(req=>req.method),['POST','GET','GET','GET'])
  assert.ok(requests.every(req=>new URL(req.url).origin==='https://cloud.mongodb.com' && req.redirect==='manual'))
  assert.equal(await requests[0]!.text(),'grant_type=client_credentials')
  assert.equal(requests[0]!.headers.get('authorization'),'Basic '+btoa(credentials.clientId+':'+credentials.clientSecret))
  assert.ok(requests.slice(1).every(req=>req.headers.get('authorization')==='Bearer ephemeral' &&
    req.headers.get('accept')==='application/vnd.atlas.2025-03-12+json'))
  const query = new URL(requests.find(req=>new URL(req.url).pathname === base)!.url).searchParams
  assert.equal(query.get('fromDate'),'2025-02-01')
  assert.equal(query.get('toDate'),'2025-03-01')
  assert.equal(query.get('viewLinkedInvoices'),'false')
  const by = Object.fromEntries(result.observations.map(row=>[row.metricId.replace('mongodb_atlas.',''),row]))
  assert.equal(by.pending_charges.value,'11.02')
  assert.equal(by.pending_credits.value,'0')
  assert.equal(by.issued_charges.value,'32.25')
  assert.equal(by.issued_credits.value,'0.87')
  assert.equal(by.issued_charges.periodStart,'2025-02-01T00:00:00.000Z')
  assert.equal(by.issued_charges.periodEnd,'2025-03-01T00:00:00.000Z')
  assert.equal(by.pending_charges.quality,'actual')
  assert.equal(by.pending_project_charges.value,'0.29')
  assert.equal(by.issued_cluster_charges.value,'0.31')
  assert.equal(by.issued_cluster_charges.resourceId,'cluster/'+project+'/primary')
  assert.equal(by.issued_project_charges.resourceId,'project/'+project)
  assert.ok(!JSON.stringify(result).includes('PII@example.com'))
  const records = await mapCostRecords('mongodb_atlas','billing',result.observations)
  assert.ok(records.every(r=>r.billedCost === null && r.focusInputVersion === null))
  assert.deepEqual(records.map(r=>r.reportedCost).sort(),['11.02','32.25'])
})

test('Atlas archives only issued charges for the requested calendar month and aggregates matching invoices exactly',async()=>{
  assert.equal(providerHistoryCadence('mongodb_atlas'),'month')
  const second = {...issued,id:'eeeeeeeeeeeeeeeeeeeeeeee',amountBilledCents:5}
  const {requests,fetcher} = network({[base]:page(issued,second,pending),
    [base+'/'+id]:{...issued,lineItems:lines},[base+'/'+second.id]:{...second,lineItems:[]}})
  const mid = await collectProviderHistory('mongodb_atlas',credentials,'2025-02-14',now,fetcher)
  assert.deepEqual(mid.observations,[])
  assert.equal(requests.length,0)
  const result = await collectProviderHistory('mongodb_atlas',credentials,'2025-02-28',now,fetcher)
  assert.equal(result.error,undefined)
  assert.equal(result.observations.find(r=>r.metricId.endsWith('.issued_charges'))?.value,'32.3')
  assert.ok(result.observations.every(r=>r.metricId.includes('.issued_')))
  assert.equal(requests.filter(r=>r.method==='POST').length,1)
  assert.ok(requests.every(r=>!r.url.endsWith('/pending')))
})

test('Atlas keeps invoice totals when a detail request fails and never publishes incomplete resource totals',async()=>{
  const {fetcher} = network({[base]:page(issued),[base+'/'+id]:new Response(null,{status:429,headers:{'retry-after':'60'}})})
  const result = await collectProviderHistory('mongodb_atlas',credentials,'2025-02-28',now,fetcher)
  assert.equal(result.error,'rate_limited')
  assert.ok(result.retryAt && result.retryAt>Date.now())
  assert.deepEqual(result.observations.map(r=>r.value).sort(),['0.87','32.25'])
})

test('Atlas rejects duplicate invoices, truncated pages, and foreign invoice details without misattributing charges',async()=>{
  for(const list of [page(issued,issued),{...page(issued),links:[{rel:'next'}]},page({...issued,orgId:project}),
    page({...issued,amountBilledCents:1.2}),page({...issued,endDate:'2025-05-01T00:00:00Z'})]) {
    const {fetcher} = network({[base]:list})
    await assert.rejects(collectProviderHistory('mongodb_atlas',credentials,'2025-02-28',now,fetcher),{code:'invalid_response'})
  }
  const {fetcher} = network({[base]:page(issued),[base+'/'+id]:{...issued,orgId:project,lineItems:lines}})
  const result = await collectProviderHistory('mongodb_atlas',credentials,'2025-02-28',now,fetcher)
  assert.equal(result.error,'invalid_response')
  assert.ok(result.observations.every(r=>r.coverage==='account'))
})

test('Atlas converts int64 cents without losing precision and preserves the sign of a credit',async()=>{
  const body = JSON.stringify(page({...issued,creditsCents:-25})).replace('"amountBilledCents":3225','"amountBilledCents":9007199254740993')
  const detailBody = JSON.stringify({...issued,creditsCents:-25,lineItems:[]}).replace('"amountBilledCents":3225','"amountBilledCents":9007199254740993')
  const json = (text:string) => new Response(text,{headers:{'content-type':'application/json'}})
  const {fetcher} = network({[base]:json(body),[base+'/'+id]:json(detailBody)})
  const result = await collectProviderHistory('mongodb_atlas',credentials,'2025-02-28',now,fetcher)
  assert.equal(result.error,undefined)
  assert.deepEqual(result.observations.map(row=>row.value).sort(),['-0.25','90071992547409.93'])
})

test('Atlas keeps the complete organization total when a month has too many invoices for line item detail',async()=>{
  const invoices = Array.from({length:6},(_,i)=>({...issued,id:String(i+1).padStart(24,'0')}))
  const {requests,fetcher} = network({[base]:page(...invoices)})
  const result = await collectProviderHistory('mongodb_atlas',credentials,'2025-02-28',now,fetcher)
  assert.equal(result.error,'response_too_large')
  assert.equal(requests.length,2)
  assert.equal(result.observations.find(row=>row.metricId.endsWith('.issued_charges'))?.value,'193.5')
  assert.ok(result.observations.every(row=>row.coverage==='account'))
})

test('Atlas leaves an empty month empty and never exchanges credentials at a different host',async()=>{
  const {fetcher} = network({[base+'/pending']:page(),[base]:page()})
  const result = await collectProviderPage('mongodb_atlas',credentials,now,undefined,fetcher)
  assert.deepEqual(result.observations,[])
  assert.deepEqual(result.sources,[{id:'billing',status:'no_data'}])
  const targets:string[] = []
  await assert.rejects(collectProviderPage('mongodb_atlas',credentials,now,undefined,async(url,init)=>{
    targets.push(String(url))
    assert.equal(init?.redirect,'manual')
    return new Response(null,{status:307,headers:{location:'https://elsewhere.test/'}})
  }),{code:'upstream_error'})
  assert.deepEqual(targets,['https://cloud.mongodb.com/api/oauth/token'])
})

const next = {rel:'next',href:'https://untrusted.invalid/ignore-me'}
const history = (fetcher:typeof fetch) => collectProviderHistory('mongodb_atlas',credentials,'2025-02-28',now,fetcher)

test('Atlas paginates at its own URL, trusts the last page link over the estimated count, and dates each resource by its invoices',async()=>{
  const second = {...issued,id:'eeeeeeeeeeeeeeeeeeeeeeee',startDate:'2025-02-20T00:00:00Z',amountBilledCents:0,creditsCents:undefined}
  const {fetcher,requests} = network({
    [base]:{results:[issued],totalCount:9,links:[self,next]},
    [base+'?pageNum=2']:{results:[second],totalCount:1,links:[self]},
    [base+'/'+id]:{...issued,lineItems:[]},
    [base+'/'+second.id]:{...second,lineItems:[{groupId:project,clusterName:'small',totalPriceCents:0}]}
  })
  const result = await history(fetcher)
  assert.equal(result.error,undefined)
  assert.deepEqual(requests.filter(r=>new URL(r.url).pathname===base).map(r=>new URL(r.url).searchParams.get('pageNum')),['1','2'])
  assert.ok(requests.every(r=>new URL(r.url).origin==='https://cloud.mongodb.com'))
  assert.deepEqual(result.observations.map(r=>[r.metricId,r.value,r.periodStart]),[
    ['mongodb_atlas.issued_charges','32.25','2025-02-01T00:00:00.000Z'],
    ['mongodb_atlas.issued_project_charges','0','2025-02-20T00:00:00.000Z'],
    ['mongodb_atlas.issued_cluster_charges','0','2025-02-20T00:00:00.000Z']
  ])
})

test('Atlas rejects repeated invoice identities across page boundaries and withholds a truncated month',async()=>{
  const {fetcher} = network({[base]:{results:[issued],links:[self,next]},[base+'?pageNum=2']:{results:[issued],links:[self]}})
  await assert.rejects(history(fetcher),{code:'invalid_response'})
  const more = (n:number) => ({results:[{...issued,id:String(n).padStart(24,'0')}],links:[self,next]})
  const capped = network({[base]:more(1),[base+'?pageNum=2']:more(2),[base+'?pageNum=3']:more(3)})
  await assert.rejects(history(capped.fetcher),{code:'response_too_large'})
  assert.equal(capped.requests.length,4)
})

test('Atlas preserves account charges when a present project identifier is malformed',async()=>{
  const {fetcher} = network({[base]:page(issued),[base+'/'+id]:{...issued,lineItems:[...lines,{groupId:false,totalPriceCents:1}]}})
  const result = await history(fetcher)
  assert.equal(result.error,'invalid_response')
  assert.ok(result.observations.every(r=>r.coverage==='account'))
  assert.ok(result.refreshMetricIds?.every(key=>!key.includes('project') && !key.includes('cluster')))
})

test('Atlas withholds partial HTTP success and retains Retry-After when an invoice service is unavailable',async()=>{
  const partial = network({[base]:Response.json(page(issued),{status:206}),[base+'/'+id]:{...issued,lineItems:[]}})
  await assert.rejects(history(partial.fetcher),{code:'invalid_response'})
  const delayed = network({[base]:page(issued),[base+'/'+id]:new Response(null,{status:503,headers:{'retry-after':'90'}})})
  const before = Date.now()
  const result = await history(delayed.fetcher)
  assert.equal(result.error,'upstream_error')
  assert.ok(result.retryAt && result.retryAt>=before+90000)
  assert.ok(result.observations.every(row=>row.coverage==='account'))
})

test('Atlas rejects access and distinguishes missing charges from an explicit free invoice',async()=>{
  for (const status of [401,403]) {
    const {fetcher} = network({[base]:new Response(null,{status})})
    await assert.rejects(history(fetcher),{code:'unauthorized'})
  }
  const missing = network({[base]:page({...issued,amountBilledCents:null})})
  await assert.rejects(history(missing.fetcher),{code:'invalid_response'})
  const free = {...issued,statusName:'FREE',amountBilledCents:0,creditsCents:undefined}
  const paid = network({[base]:page(free),[base+'/'+id]:{...free,lineItems:[]}})
  const result = await history(paid.fetcher)
  assert.deepEqual(result.observations.map(r=>[r.metricId,r.value]),[['mongodb_atlas.issued_charges','0']])
})

test('Atlas pending observations preserve a known invoice end and distinguish an open-ended accrual from a closed billing period',async()=>{
  const collect = async (invoice:unknown) => {
    const {fetcher} = network({[base+'/pending']:page(invoice),[base]:page()})
    const result = await collectProviderPage('mongodb_atlas',credentials,now,undefined,fetcher)
    const charge = result.observations.find(r=>r.metricId.endsWith('.pending_charges'))!
    const records = await mapCostRecords('mongodb_atlas','billing',[charge])
    return {charge,record:records[0]!}
  }
  const scheduled = await collect(pending)
  assert.equal(scheduled.charge.costEvidence?.billingPeriodEnd,'2025-04-01T00:00:00.000Z')
  assert.equal(scheduled.record.billingPeriodEnd,'2025-04-01T00:00:00.000Z')
  const open = await collect({...pending,endDate:null})
  assert.equal(open.charge.periodEnd,now)
  assert.equal(open.charge.costEvidence?.billingPeriodEnd,undefined)
  assert.equal(open.record.billingPeriodEnd,null)
})


test('Atlas confirms linkless issued pages independently of estimated counts before publishing totals',async()=>{
  const detail = {...issued,lineItems:[]}
  for (const estimate of [0,1,2]) {
    const {fetcher,requests} = network({[base]:{results:[issued],totalCount:estimate},
      [base+'?pageNum=2']:{results:[],totalCount:9},[base+'/'+id]:detail})
    const result = await history(fetcher)
    assert.equal(result.error,undefined)
    assert.equal(result.observations.find(r=>r.metricId.endsWith('.issued_charges'))?.value,'32.25')
    assert.deepEqual(requests.filter(r=>new URL(r.url).pathname===base).map(r=>new URL(r.url).searchParams.get('pageNum')),['1','2'])
  }
  const blocked = network({[base]:{results:[issued],totalCount:1},[base+'?pageNum=2']:new Response(null,{status:503})})
  await assert.rejects(history(blocked.fetcher),{code:'upstream_error'})
})

test('Atlas keeps retryable mixed-source errors even without Retry-After',async()=>{
  for (const [first,second,code] of [[403,429,'rate_limited'],[403,503,'upstream_error'],[429,403,'rate_limited'],[503,403,'upstream_error']] as const) {
    const {fetcher} = network({[base+'/pending']:new Response(null,{status:first}),[base]:new Response(null,{status:second})})
    await assert.rejects(collectProviderPage('mongodb_atlas',credentials,now,undefined,fetcher),{code,retryAt:undefined})
  }
})

test('Atlas uses the longest retry delay independently of the representative error code',async()=>{
  const retry = new Date(Date.now()+90000).toUTCString()
  const {fetcher} = network({[base+'/pending']:new Response(null,{status:429}),[base]:page(issued),
    [base+'/'+id]:new Response(null,{status:503,headers:{'retry-after':retry}})})
  const result = await collectProviderPage('mongodb_atlas',credentials,now,undefined,fetcher)
  assert.equal(result.error,'rate_limited')
  assert.equal(result.retryAt,Date.parse(retry))
  assert.ok(result.observations.some(r=>r.metricId.endsWith('.issued_charges')))
})
