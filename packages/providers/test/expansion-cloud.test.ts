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
  assert.deepEqual(page.observations.filter(row=>row.metricId==='leaseweb.monthly_invoice_total').map(row=>[row.currency,row.value]),[['EUR','105'],['USD','20']])
  assert.deepEqual(page.observations.filter(row=>row.metricId==='leaseweb.monthly_invoice_tax').map(row=>row.value),['5','0'])
  assert.equal(page.observations[0]?.periodStart,'2026-10-01T00:00:00.000Z')
  assert.equal(page.observations.find(row=>row.resourceId==='invoice/00001' && row.metricId==='leaseweb.invoice_total')?.costEvidence?.billedCost,'105')
  assert.deepEqual((await collectProviderPage('leaseweb',credentials,asOf,undefined,make(0,[]))).observations,[])
  await assert.rejects(collectProviderPage('leaseweb',credentials,asOf,undefined,make(4)),{code:'invalid_response'})
})

test('Civo quota retains reported zero but does not fill missing limits', async () => {
  const page = await collectProviderPage('civo',credentials,asOf,undefined,fixture('https://api.civo.com',{
    '/v2/quota':{instance_count_limit:16,instance_count_usage:0,cpu_core_limit:10,cpu_core_usage:3,disk_snapshot_count_usage:0},
    ['/v2/charges?'+new URLSearchParams({from:'2026-11-18T00:00:00.000Z',to:'2026-11-19T00:00:00.000Z'})]:[],
    ['/v2/charges?'+new URLSearchParams({from:'2026-11-01T00:00:00.000Z',to:asOf})]:[],
    '/v2/regions':[], '/v2/sizes':[]
  }))
  assert.equal(page.error,undefined)
  assert.deepEqual(page.observations.filter(row=>!row.metricId.endsWith('_count')).map(row=>[row.metricId,row.value,row.kind]),[
    ['civo.instances_used','0','gauge'],['civo.instances_limit','16','limit'],
    ['civo.cpu_cores_used','3','gauge'],['civo.cpu_cores_limit','10','limit'],
    ['civo.snapshots_used','0','gauge']
  ])
})

test('Hostinger uses scheduled auto-renewal prices in cents and never reports subscription spend', async () => {
  const make = (data: unknown) => fixture('https://developers.hostinger.com',{
    '/api/billing/v1/subscriptions':data,'/api/vps/v1/virtual-machines':[],'/api/gpu/v1/instances':[],
    '/api/reach/v1/profiles':[],...Object.fromEntries(['DOMAIN','VPS','EMAIL','HOSTING'].map(c=>['/api/billing/v1/catalog?category='+c,[]]))
  })
  const page = await collectProviderPage('hostinger',credentials,asOf,undefined,make([
    {id:'123',status:'active',is_auto_renewed:true,next_billing_at:'2026-12-01T10:00:00Z',renewal_price:1799,total_price:1200,currency_code:'EUR'},
    {id:'456',status:'not_renewing',is_auto_renewed:false,next_billing_at:'2026-12-01T10:00:00Z',renewal_price:100,currency_code:'EUR'},
    {id:'789',status:'active',is_auto_renewed:true,next_billing_at:'2026-11-24T00:00:00Z',renewal_price:0,currency_code:'USD'}
  ]))
  const quotes=page.observations.filter(p=>p.metricId==='hostinger.scheduled_renewal_quote')
  assert.deepEqual(quotes.map(p=>[p.value,p.currency,p.resourceId,p.reportedDate]),[
    ['17.99','EUR','subscription/123','2026-12-01'],['0','USD','subscription/789','2026-11-24']
  ])
  assert.ok(quotes.every(p=>p.quality==='estimated'&&p.periodStart===undefined))
  assert.equal(page.observations.find(p=>p.metricId==='hostinger.subscription_price')?.value,'12')
  assert.equal(page.observations.find(p=>p.metricId==='hostinger.active_subscriptions')?.value,'2')
  assert.equal((await collectProviderPage('hostinger',credentials,asOf,undefined,make([]))).observations[0]?.value,'0')
  assert.equal((await collectProviderPage('hostinger',credentials,asOf,undefined,make({}))).sources?.find(s=>s.id==='hostinger-subscriptions')?.error,'invalid_response')
})
