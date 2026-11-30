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
const page = (...results:unknown[]) => ({results,totalCount:results.length})
function network(replies:Record<string,unknown>) {
  const requests:Request[] = []
  const fetcher:typeof fetch = async (input,init) => {
    const req = new Request(input,init)
    requests.push(req)
    const path = new URL(req.url).pathname
    if (path === '/api/oauth/token') return Response.json({access_token:'ephemeral',token_type:'Bearer',expires_in:3600})
    const reply = replies[path]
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
  assert.deepEqual(records.flatMap(r=>r.billedCost === null ? [] : [r.billedCost]),['32.25'])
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
  for(const list of [page(issued,issued),{...page(issued),totalCount:2},page({...issued,orgId:project}),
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
