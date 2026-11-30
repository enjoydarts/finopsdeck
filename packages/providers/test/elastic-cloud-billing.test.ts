import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderHistory,collectProviderPage} from '../src/index.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'

const credentials = {organizationId:'123456789012345678',apiKey:'fixture-key'}
const now = '2026-11-01T13:00:00.000Z'
const history = '/api/v1/billing/organization/' + credentials.organizationId + '/history'
const credits = '/api/v1/billing/organization/' + credentials.organizationId + '/line_items'
const costs = '/api/v2/billing/organizations/' + credentials.organizationId + '/costs/instances'
const invoice = {organization_id:credentials.organizationId,number:101,status:'paid',type:'invoice',
  period_start_date:'2026-10-01',period_end_date:'2026-10-31',issue_date:'2026-11-01',
  invoiced_amount_in_cents:1234,payment_metadata:{currency:'eur',amount:12.34}}
const line = {sku:'capacity/west',type:'capacity',unit:'hour',name:'Compute',total_ecu:'1.000000000000000001'}
const instance = {id:'es1',name:'Search',type:'deployment',total_ecu:'3.000000000000000001',
  product_line_items:[line,{...line,total_ecu:2}]}
const active = {active:true,type:'prepaid_consumption',ecu_balance:'0.25',ecu_quantity:50}

function api(answer:(url:URL) => unknown):typeof fetch {
  return async (input,init) => {
    const req = new Request(input,init)
    const url = new URL(req.url)
    assert.equal(url.origin,'https://cloud.elastic.co')
    assert.equal(req.method,'GET')
    assert.equal(req.redirect,'manual')
    assert.equal(req.headers.get('Authorization'),'ApiKey fixture-key')
    const value = answer(url)
    return value instanceof Response ? value : Response.json(value)
  }
}

test('Elastic Cloud reads paid invoices, native ECU allocations and active prepaid credit lines', async () => {
  const page = await collectProviderPage('elastic_cloud',credentials,now,undefined,api(url => {
    if (url.pathname === history) return {invoices:[invoice,{...invoice,number:102,payment_metadata:null},
      {...invoice,number:103,status:'pending'},{...invoice,number:104,payment_metadata:{amount:5,currency:'USD'}}]}
    if (url.pathname === credits) return [active,{...active,ecu_balance:'1.25'}, {...active,active:false,ecu_balance:99}]
    assert.equal(url.pathname,costs)
    assert.equal(url.searchParams.get('include_names'),'true')
    assert.equal(url.searchParams.get('from'),'2026-10-31T00:00:00.000Z')
    assert.equal(url.searchParams.get('to'),'2026-11-01T00:00:00.000Z')
    return {total_ecu:'3.000000000000000001',instances:[instance]}
  }))
  assert.equal(page.error,undefined)
  const metric = (key:string) => page.observations.filter(p => p.metricId === 'elastic_cloud.' + key)
  assert.deepEqual(metric('paid_invoice_total').map(p => [p.value,p.currency,p.periodEnd,p.costEvidence?.billedCost]),[
    ['12.34','EUR','2026-11-01T00:00:00.000Z',undefined]])
  for (const key of ['daily_consumption','daily_instance_consumption','daily_sku_consumption']) {
    const [p] = metric(key)
    assert.equal(p?.value,'3.000000000000000001')
    assert.equal(p?.currency,undefined)
    assert.equal(p?.unit,'credits')
    assert.equal(p?.quality,'estimated')
    assert.equal(p?.reportedDate,'2026-10-31')
    assert.equal(p?.coverage,key === 'daily_consumption' ? 'account' : 'resource')
  }
  assert.equal(metric('prepaid_balance')[0]?.value,'1.5')
  assert.equal(metric('prepaid_quantity')[0]?.value,'100')
  assert.ok(page.resources?.some(row => row.name === 'Search'))
  assert.ok(page.resources?.some(row => row.id.includes('capacity%2Fwest')))
  const records = await mapCostRecords('elastic_cloud','test',page.observations)
  assert.deepEqual(records.map(record => ({
    reportedCost:record.reportedCost,billedCost:record.billedCost,billingCurrency:record.billingCurrency,
    billingPeriodStart:record.billingPeriodStart,billingPeriodEnd:record.billingPeriodEnd,
    chargePeriodStart:record.chargePeriodStart,effectiveCost:record.effectiveCost,
    listCost:record.listCost,contractedCost:record.contractedCost,focusInputVersion:record.focusInputVersion,
    resourceId:record.resourceId
  })),[{
    reportedCost:'12.34',billedCost:null,billingCurrency:'EUR',billingPeriodStart:'2026-10-01T00:00:00.000Z',
    billingPeriodEnd:'2026-11-01T00:00:00.000Z',chargePeriodStart:null,effectiveCost:null,
    listCost:null,contractedCost:null,focusInputVersion:null,resourceId:'invoice/101'
  }])
})

test('Elastic Cloud verifies organization-level billing access before reading filtered costs',async () => {
  for (const [status,code] of [[206,'invalid_response'],[401,'unauthorized'],[403,'unauthorized'],[404,'upstream_error'],
    [429,'rate_limited'],[503,'upstream_error']] as const) {
    const calls:string[] = []
    await assert.rejects(collectProviderPage('elastic_cloud',credentials,now,undefined,api(url => {
      calls.push(url.pathname)
      return Response.json({},{status})
    })),{code})
    assert.deepEqual(calls,[history])
  }
  for (const response of [{invoices:[{...invoice,organization_id:'different'}]},
    {statements:[{organization_id:'different'}]},{invoices:'invalid'}]) {
    const calls:string[] = []
    await assert.rejects(collectProviderPage('elastic_cloud',credentials,now,undefined,api(url => {
      calls.push(url.pathname)
      return response
    })),{code:'invalid_response'})
    assert.deepEqual(calls,[history])
  }
})

test('Elastic Cloud accepts omitted history lists without manufacturing invoice or prepaid data',async () => {
  const calls:string[] = []
  const page = await collectProviderPage('elastic_cloud',credentials,now,undefined,api(url => {
    calls.push(url.pathname)
    if (url.pathname === history) return {}
    if (url.pathname === credits) return []
    return {total_ecu:0}
  }))
  assert.equal(calls[0],history)
  assert.deepEqual(new Set(calls),new Set([history,costs,credits]))
  assert.equal(page.error,undefined)
  assert.deepEqual(page.observations.map(p => [p.metricId,p.value]),[['elastic_cloud.daily_consumption','0']])
  assert.deepEqual(page.sources,[
    {id:'invoices',status:'no_data'},{id:'consumption',status:'available'},
    {id:'instances',status:'no_data'},{id:'prepaid_credits',status:'no_data'}
  ])
})

test('Elastic Cloud retains documented ECU readings when display names are absent',async () => {
  const page = await collectProviderPage('elastic_cloud',credentials,now,undefined,api(url => {
    if (url.pathname === history) return {invoices:[]}
    if (url.pathname === credits) return []
    return {total_ecu:'6.000000000000000002',instances:[{...instance,name:null},{...instance,id:'es2',name:undefined}]}
  }))
  assert.equal(page.error,undefined)
  assert.deepEqual(page.resources?.filter(r => r.id.startsWith('instance/')).map(r => r.name),['es1','es2'])
  assert.equal(page.observations.filter(p => p.metricId === 'elastic_cloud.daily_sku_consumption').length,2)
})

test('Elastic Cloud preserves missing, zero and independent source failures',async () => {
  const snapshot = (total:unknown,instances:unknown,creditResponse:unknown) =>
    collectProviderPage('elastic_cloud',credentials,now,undefined,api(url => {
      if (url.pathname === history) return {invoices:[],statements:[]}
      if (url.pathname === credits) return creditResponse
      return {total_ecu:total,instances}
    }))
  const empty = await snapshot(0,[],[])
  assert.deepEqual(empty.observations.map(p => [p.metricId,p.value]),[['elastic_cloud.daily_consumption','0']])
  const exhausted = await snapshot(0,[],[{...active,ecu_balance:0}])
  assert.equal(exhausted.observations.find(p => p.metricId === 'elastic_cloud.prepaid_balance')?.value,'0')
  const missingCredit = await snapshot(0,[],[{...active,ecu_balance:undefined}])
  assert.equal(missingCredit.error,'invalid_response')
  assert.ok(!missingCredit.observations.some(p => p.metricId === 'elastic_cloud.prepaid_balance'))
  assert.ok(!missingCredit.refreshMetricIds?.includes('elastic_cloud.prepaid_balance'))
  const partial = await snapshot(null,[],[active])
  assert.equal(partial.error,'invalid_response')
  assert.ok(partial.observations.some(p => p.metricId === 'elastic_cloud.prepaid_balance'))
  assert.ok(!partial.refreshMetricIds?.includes('elastic_cloud.daily_consumption'))
  const limited = await snapshot(11,[],new Response(null,{status:429,headers:{'retry-after':'60'}}))
  assert.equal(limited.error,'rate_limited')
  assert.ok(limited.retryAt)
  assert.equal(limited.observations[0]?.value,'11')
  assert.ok(!limited.refreshMetricIds?.includes('elastic_cloud.prepaid_balance'))
  const malformed = await snapshot(0,[instance,instance],[])
  assert.equal(malformed.error,'invalid_response')
  assert.ok(!malformed.refreshMetricIds?.includes('elastic_cloud.daily_instance_consumption'))
  const missingAllocations = await snapshot(10,null,[])
  assert.equal(missingAllocations.error,'invalid_response')
  assert.deepEqual(missingAllocations.observations.map(p => p.value),['10'])
  assert.ok(!missingAllocations.refreshMetricIds?.includes('elastic_cloud.daily_instance_consumption'))
})

test('Elastic Cloud records an explicit zero invoice and never adds statements to paid invoice totals',async () => {
  const page = await collectProviderPage('elastic_cloud',credentials,now,undefined,api(url => {
    if (url.pathname === credits) return []
    if (url.pathname === costs) return {total_ecu:0,instances:[]}
    return {invoices:[{...invoice,invoiced_amount_in_cents:0,payment_metadata:{amount:0,currency:'eur'}},
      {...invoice,number:102,payment_metadata:{amount:12.34}}],
    statements:[{...invoice,currency:'EUR',invoiced_amount_in_cents:5000}]}
  }))
  const records = await mapCostRecords('elastic_cloud','test',page.observations)
  assert.deepEqual(records.map(record => [record.resourceId,record.reportedCost,record.billedCost,record.billingCurrency]),[
    ['invoice/101','0',null,'EUR']
  ])
})

test('Elastic Cloud selects retryable errors before permanent source failures',async () => {
  for (const [status,code] of [[400,'invalid_response'],[429,'rate_limited'],[503,'upstream_error']] as const) {
    const page = await collectProviderPage('elastic_cloud',credentials,now,undefined,api(url => {
      if (url.pathname === history) return {invoices:[{...invoice,number:0.5}]}
      if (url.pathname === costs) return new Response(null,{status})
      return [active]
    }))
    assert.equal(page.error,code)
    assert.equal(page.retryAt,undefined)
    assert.deepEqual(page.sources?.map(source => [source.id,source.error]),[
      ['invoices','invalid_response'],
      ['consumption',status === 429 ? 'rate_limited' : 'upstream_error'],
      ['instances',status === 429 ? 'rate_limited' : 'upstream_error'],
      ['prepaid_credits',undefined]
    ])
    assert.equal(page.observations.find(p => p.metricId === 'elastic_cloud.prepaid_balance')?.value,'0.25')
  }
})

test('Elastic Cloud preserves the latest retry instruction when every source fails',async () => {
  const retryAt = Date.parse('2026-11-01T13:06:00.000Z')
  const collect = collectProviderPage('elastic_cloud',credentials,now,undefined,api(url => {
    if (url.pathname === history) return {invoices:[{...invoice,number:0.5}]}
    const retryAfter = new Date(url.pathname === credits ? retryAt : retryAt - 1000).toUTCString()
    return new Response(null,{status:429,headers:{'retry-after':retryAfter}})
  }))
  await assert.rejects(collect,{code:'rate_limited',retryAt})
})

test('Elastic Cloud replays only closed UTC partitions and leaves prepaid balances out of history',async () => {
  const calls:string[] = []
  const fetcher = api(url => {
    calls.push(url.pathname)
    if (url.pathname === history) return {invoices:[invoice]}
    assert.equal(url.searchParams.get('from'),'2026-10-30T00:00:00.000Z')
    return {total_ecu:0,instances:null}
  })
  const page = await collectProviderHistory('elastic_cloud',credentials,'2026-10-30',now,fetcher)
  assert.deepEqual(calls,[history,costs])
  assert.deepEqual(page.observations.map(p => p.metricId),['elastic_cloud.daily_consumption'])
  assert.equal(page.refreshMetricIds,undefined)
  await assert.rejects(collectProviderHistory('elastic_cloud',credentials,'2026-11-01',now,fetcher),{code:'invalid_timestamp'})
})

test('Elastic Cloud backfills the first supported partition and selects paid invoices by issue date',async () => {
  const calls:string[] = []
  const fetcher = api(url => {
    calls.push(url.pathname)
    if (url.pathname === history) return {invoices:[
      {...invoice,issue_date:'2021-01-01',period_start_date:'2020-12-01',period_end_date:'2020-12-31'},
      {...invoice,number:102,issue_date:'2021-01-02'}
    ]}
    assert.equal(url.searchParams.get('from'),'2021-01-01T00:00:00.000Z')
    assert.equal(url.searchParams.get('to'),'2021-01-02T00:00:00.000Z')
    return {total_ecu:0,instances:[]}
  })
  const before = await collectProviderHistory('elastic_cloud',credentials,'2020-12-31',now,fetcher)
  assert.deepEqual(before.observations,[])
  assert.deepEqual(calls,[])
  const page = await collectProviderHistory('elastic_cloud',credentials,'2021-01-01',now,fetcher)
  assert.deepEqual(calls,[history,costs])
  assert.deepEqual(page.observations.map(p => [p.metricId,p.reportedDate]),[
    ['elastic_cloud.paid_invoice_total','2021-01-01'],['elastic_cloud.daily_consumption','2021-01-01']
  ])
  await assert.rejects(collectProviderHistory('elastic_cloud',credentials,'2026-02-29',now,fetcher),{code:'invalid_timestamp'})
})
