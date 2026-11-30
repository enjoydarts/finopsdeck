import assert from 'node:assert/strict'
import test from 'node:test'
import { collectProviderHistory, collectProviderPage, providerHistoryCadence } from '../src/index.ts'

const asOf = '2026-11-19T12:00:00.000Z'
const credentials = {apiKey:'private-fixture-token'}
type Fixture = Readonly<Record<string, unknown>>
function fixture(origin: string, rows: Fixture, requests: string[] = [], authHeader = 'authorization'): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin, origin)
    assert.equal(init?.method, 'GET')
    assert.equal(init?.redirect, 'manual')
    assert.equal(new Headers(init?.headers).get(authHeader), authHeader === 'authorization'
      ? 'Bearer ' + credentials.apiKey : credentials.apiKey)
    const route = url.pathname + url.search
    requests.push(route)
    assert.ok(Object.hasOwn(rows, route), route)
    return Response.json(rows[route])
  }
}

test('Vultr preserves signed balance and separates pending charges, issued invoices and traffic', async () => {
  const page = await collectProviderPage('vultr',credentials,asOf,undefined,fixture('https://api.vultr.com',{
    '/v2/account':{account:{balance:-5.12,pending_charges:0}},
    '/v2/billing/history?per_page=100':{billing_history:[
      {id:123456,date:'2026-11-01T01:56:20+00:00',type:'invoice',amount:7.12},
      {id:123457,date:'2026-11-04T01:56:20+00:00',type:'payment',amount:10}
    ]},
    '/v2/account/bandwidth':{bandwidth:{current_month_to_date:{
      timestamp_start:String(Date.parse('2026-11-01T00:00:00Z')/1000),timestamp_end:String(Date.parse('2026-11-19T11:00:00Z')/1000),gb_in:0,gb_out:2,
      instance_bandwidth_credits:1000,free_bandwidth_credits:2048,purchased_bandwidth_credits:0
    }}}
  }))
  assert.deepEqual(page.observations.map(point => [point.metricId,point.value]),[
    ['vultr.account_balance','-5.12'],['vultr.pending_charges','0'],
    ['vultr.invoice_total','7.12'],
    ['vultr.current_month_inbound_gb','0'],['vultr.current_month_outbound_gb','2'],
    ['vultr.instance_bandwidth_credits_gb','1000'],['vultr.free_bandwidth_credits_gb','2048'],
    ['vultr.purchased_bandwidth_credits_gb','0']
  ])
  assert.equal(page.observations[1]?.quality,'estimated')
  assert.equal(page.observations[2]?.costEvidence?.billedCost,'7.12')
  assert.equal(page.observations[2]?.resourceId,'invoice/123456')
})

test('Akamai Linode separates its estimate from issued invoice tax and total', async () => {
  const page = await collectProviderPage('linode',credentials,asOf,undefined,fixture('https://api.linode.com',{
    '/v4/account':{balance:0,balance_uninvoiced:31.56},
    '/v4/account/invoices?page=1&page_size=100':{
      data:[{id:678,date:'2026-11-01T00:01:01',subtotal:12.25,tax:0,total:12.25}],page:1,pages:2,results:101
    }
  }))
  assert.deepEqual(page.observations.map(point => [point.metricId,point.value,point.quality,point.currency]),[
    ['linode.account_balance','0','actual','USD'],['linode.current_invoice_estimate','31.56','estimated','USD'],
    ['linode.invoice_total','12.25','actual','USD'],['linode.invoice_subtotal','12.25','actual','USD'],
    ['linode.invoice_tax','0','actual','USD']
  ])
  assert.equal(page.observations[2]?.providerUpdatedAt,'2026-11-01T00:01:01.000Z')
  assert.equal(page.observations[2]?.costEvidence?.billedCost,'12.25')
})

test('UpCloud requests the account billing month and preserves native currency, report units and estimates', async () => {
  const page = await collectProviderPage('upcloud',credentials,asOf,undefined,fixture('https://api.upcloud.com',{
    '/1.3/account/billing/summary/2026-11':{currency:'EUR',total_amount:59.87654},
    '/1.3/account/billing/summary/2026-10':{currency:'USD',total_amount:14.12345},
    '/1.3/account/current_network_usage':{stats:{current_network_usage:{
      accumulated_quota_bytes:100000002,total_sent_bytes:0,projected_monthly_quota_bytes:100000001,
      updated:'2026-11-19T11:00:00Z'
    }}}
  }))
  assert.deepEqual(page.observations.map(point => [point.metricId,point.value,point.currency]),[
    ['upcloud.current_month_usage_cost','59.87654','EUR'],['upcloud.monthly_usage_cost','14.12345','USD'],
    ['upcloud.current_month_network_usage_bytes','0',undefined],['upcloud.accumulated_network_quota_bytes','100000002',undefined],
    ['upcloud.projected_monthly_network_quota_bytes','100000001',undefined]
  ])
  assert.equal(page.observations[0]?.quality,'estimated')
  assert.equal(page.observations[1]?.periodEnd,'2026-11-01T00:00:00.000Z')
  assert.equal(page.observations[2]?.providerUpdatedAt,'2026-11-19T11:00:00.000Z')

  const requests: string[] = []
  const history = await collectProviderHistory('upcloud',credentials,'2026-09-30',asOf,fixture('https://api.upcloud.com',{
    '/1.3/account/billing/summary/2026-09':{currency:'EUR',total_amount:0}
  },requests))
  assert.equal(providerHistoryCadence('upcloud'),'month')
  assert.deepEqual(requests,['/1.3/account/billing/summary/2026-09'])
  assert.equal(history.observations[0]?.observedAt,asOf)
  assert.equal(history.observations[0]?.value,'0')
})

test('Leaseweb keeps issued totals and taxes by currency and rejects an incomplete month', async () => {
  const link = '/invoices/v1/invoices?limit=100&offset=0&dateFrom=2026-10-01T00%3A00%3A00.000Z&dateTo=2026-10-31T23%3A59%3A59.999Z'
  const invoices = [
    {id:'00001',date:'2026-10-03T08:00:00+00:00',status:'PAID',currency:'EUR',netAmount:100,total:105,taxAmount:5,openAmount:0},
    {id:'00002',date:'2026-10-10T08:00:00+00:00',status:'OPEN',currency:'USD',netAmount:20,total:20,taxAmount:0,openAmount:10},
    {id:'00003',date:'2026-10-10T08:00:00+00:00',status:'CANCELLED',currency:'EUR',netAmount:15,total:15,taxAmount:0,openAmount:0}
  ]
  const make = (totalCount: number, entries = invoices) => fixture('https://api.leaseweb.com',{
    [link]:{invoices:entries,_metadata:{limit:100,offset:0,totalCount}}
  },[],'x-lsw-auth')
  const page = await collectProviderPage('leaseweb',credentials,asOf,undefined,make(3))
  assert.deepEqual(page.observations.filter(row=>row.kind==='cost').map(row=>[row.currency,row.value]),[['EUR','105'],['USD','20']])
  assert.deepEqual(page.observations.filter(row=>row.metricId==='leaseweb.monthly_invoice_tax').map(row=>row.value),['5','0'])
  assert.equal(page.observations[0]?.periodStart,'2026-10-01T00:00:00.000Z')
  assert.equal(page.observations[0]?.costEvidence?.billedCost,'105')
  assert.deepEqual((await collectProviderPage('leaseweb',credentials,asOf,undefined,make(0,[]))).observations,[])
  await assert.rejects(collectProviderPage('leaseweb',credentials,asOf,undefined,make(4)),{code:'invalid_response'})
})

test('Civo quota retains reported zero but does not fill missing limits', async () => {
  const page = await collectProviderPage('civo',credentials,asOf,undefined,fixture('https://api.civo.com',{
    '/v2/quota':{instance_count_limit:16,instance_count_usage:0,cpu_core_limit:10,cpu_core_usage:3,disk_snapshot_count_usage:0}
  }))
  assert.deepEqual(page.observations.map(row=>[row.metricId,row.value,row.kind]),[
    ['civo.instances_used','0','gauge'],['civo.instances_limit','16','limit'],
    ['civo.cpu_cores_used','3','gauge'],['civo.cpu_cores_limit','10','limit'],
    ['civo.snapshots_used','0','gauge']
  ])
})

test('Hostinger uses scheduled auto-renewal prices in cents and never reports subscription spend', async () => {
  const make = (data: unknown) => fixture('https://developers.hostinger.com',{'/api/billing/v1/subscriptions':data})
  const page = await collectProviderPage('hostinger',credentials,asOf,undefined,make([
    {id:'123',status:'active',is_auto_renewed:true,next_billing_at:'2026-12-01T10:00:00Z',renewal_price:1799,total_price:1200,currency_code:'EUR'},
    {id:'456',status:'not_renewing',is_auto_renewed:false,next_billing_at:'2026-12-01T10:00:00Z',renewal_price:100,currency_code:'EUR'},
    {id:'789',status:'active',is_auto_renewed:true,next_billing_at:'2026-11-24T00:00:00Z',renewal_price:0,currency_code:'USD'}
  ]))
  assert.deepEqual(page.observations.map(row=>[row.metricId,row.value,row.currency,row.resourceId]),[
    ['hostinger.active_subscriptions','2',undefined,'account'],
    ['hostinger.scheduled_renewal_price','17.99','EUR','subscription/123'],
    ['hostinger.scheduled_renewal_price','0','USD','subscription/789']
  ])
  assert.equal(page.observations[1]?.quality,'estimated')
  assert.equal(page.observations[1]?.periodStart,'2026-12-01T10:00:00.000Z')
  assert.equal((await collectProviderPage('hostinger',credentials,asOf,undefined,make([]))).observations[0]?.value,'0')
  await assert.rejects(collectProviderPage('hostinger',credentials,asOf,undefined,make({})),{code:'invalid_response'})
})
