import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderHistory,collectProviderPage} from '../src/index.ts'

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
    ['12.34','EUR','2026-11-01T00:00:00.000Z','12.34']])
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
})

test('Elastic Cloud verifies organization-level billing access before reading filtered costs',async () => {
  for (const [status,code] of [[401,'unauthorized'],[403,'unauthorized'],[429,'rate_limited'],[503,'upstream_error']] as const) {
    const calls:string[] = []
    await assert.rejects(collectProviderPage('elastic_cloud',credentials,now,undefined,api(url => {
      calls.push(url.pathname)
      return new Response(null,{status})
    })),{code})
    assert.deepEqual(calls,[history])
  }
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
