import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderHistory, collectProviderPage, discoverConnectionCapabilities, findPlugin, findProviderContract, findProviderDashboard} from '../src/index.ts'

const organizationUuid = '10aaebc2-3880-4ad1-badb-4f482ddc3bc2'
const resourceId = 'organization/' + organizationUuid
const credentials = {apiKey:'fixture-secret',organizationUuid}
const asOf = '2026-11-30T12:00:00.000Z'
const basePath = '/billing/v2beta1/'
const money = (units: number | string, nanos = 0, currency_code = 'EUR') => ({currency_code,units,nanos})
const consumption = (value = money(1), fields: Record<string,unknown> = {}) =>
  ({consumer_id:organizationUuid,value,...fields})
const invoice = (index: number, fields: Record<string,unknown> = {}) => ({
  id:'cad21a54-77e7-46fa-9628-' + String(index).padStart(12,'0'),organization_id:organizationUuid,
  billing_period:'2026-10-01T01:00:00+01:00',issued_date:'2026-11-03T12:00:00Z',
  type:'periodic',state:'paid',total_taxed:money(3),...fields
})

type Report = 'consumptions' | 'taxes' | 'invoices'
function response(report: Report, entries: unknown[] = [], fields: Record<string,unknown> = {}) {
  return Response.json({total_count:entries.length,[report]:entries,...fields})
}

function billingFetch(read: (report: Report, page: number, url: URL) => Response): typeof fetch {
  return async (input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,'https://api.scaleway.com')
    assert.ok(url.pathname.startsWith(basePath))
    assert.equal(url.searchParams.get('organization_id'),organizationUuid)
    assert.equal(url.searchParams.get('page_size'),'100')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init.headers).get('x-auth-token'),credentials.apiKey)
    const report = url.pathname.slice(basePath.length) as Report
    assert.ok(['consumptions','taxes','invoices'].includes(report))
    return read(report,Number(url.searchParams.get('page')),url)
  }
}

test('Scaleway reads complete scoped reports and preserves amounts, credits, tax and native billed quantities separately', async () => {
  const calls: string[] = []
  const updated = '2026-11-30T10:30:00Z'
  const result = await collectProviderPage('scaleway',credentials,asOf,undefined,billingFetch((report,page,url) => {
    calls.push(report + ':' + page)
    assert.equal(url.searchParams.get('billing_period'),report === 'invoices' ? null : '2026-11')
    if (report === 'consumptions') {
      if (page === 1) return response(report,Array.from({length:100}, () => consumption(money(0,1),{
        sku:'instance',unit:'hour',billed_quantity:'0.01'
      })),{total_count:103,total_discount_untaxed_value:'0.25',updated_at:updated})
      return response(report,[consumption(money(2),{sku:'instance',unit:'hour',billed_quantity:'0.25'}),
        consumption(money(0,-2),{sku:'instance',unit:'GB',billed_quantity:'0'}),consumption(money('9007199254740993'))],{total_count:103})
    }
    if (report === 'taxes') return response(report,[{currency:'EUR',total_tax_value:0.2},{currency:'EUR',total_tax_value:0.1}],{updated_at:updated})
    if (page === 1) return response(report,Array.from({length:100},(_,index) => invoice(index,{billing_period:'2026-09'})),{total_count:105})
    return response(report,[invoice(100,{total_tax:money(0,200_000_000),total_untaxed:money(2,800_000_000)}),
      invoice(101,{type:'credit_note',total_taxed:money(0,-100_000_000)}),
      invoice(102,{type:'purchase',state:'no_due',total_taxed:{currency_code:'EUR'}}),
      invoice(103,{state:'outdated'}),invoice(104,{state:'stopped',issued_date:null})],{total_count:105})
  }))
  assert.deepEqual(calls.sort(),['consumptions:1','consumptions:2','invoices:1','invoices:2','taxes:1'])
  assert.equal(result.error,undefined)
  const points = result.observations
  assert.deepEqual(points.map(({metricId,value}) => [metricId.replace('scaleway.',''),value]),[
    ['current_month_consumption','9007199254740995.000000098'],['current_month_billed_quantity','1.25'],
    ['current_month_billed_quantity','0'],['current_month_discount','0.25'],['current_month_tax','0.3'],
    ['invoice_taxed_total','3'],['invoice_untaxed_total','2.8'],['invoice_tax','0.2'],
    ['invoice_taxed_total','-0.1'],['invoice_taxed_total','0']
  ])
  assert.deepEqual(points.slice(0,5).map(point => point.periodStart),Array(5).fill('2026-11-01T00:00:00.000Z'))
  assert.deepEqual(points.slice(5).map(point => point.periodStart),Array(5).fill('2026-10-01T00:00:00.000Z'))
  assert.equal(points[0]?.costEvidence?.billingAccountId,organizationUuid)
  assert.equal(points[0]?.providerUpdatedAt,'2026-11-30T10:30:00.000Z')
  assert.equal(points[1]?.resourceId,resourceId + '/instance/hour')
  assert.equal(points[2]?.resourceId,resourceId + '/instance/GB')
  assert.equal(points[5]?.costEvidence?.billingAccountId,organizationUuid)
  assert.equal(points[5]?.resourceId,resourceId + '/invoice/' + invoice(100).id)
  const capabilities = discoverConnectionCapabilities('scaleway',result)
  assert.equal(capabilities.billing,'supported')
  assert.equal(capabilities.usage,'supported')
  assert.equal(capabilities.resources,'unknown')
})

test('Scaleway keeps a checked empty report distinct from provider-reported zero', async () => {
  const empty = await collectProviderPage('scaleway',credentials,asOf,undefined,billingFetch(report => response(report)))
  assert.deepEqual(empty.observations,[])
  assert.deepEqual(empty.sources?.map(({status}) => status),['no_data','no_data','no_data'])
  const result = await collectProviderPage('scaleway',credentials,asOf,undefined,billingFetch(report => {
    if (report === 'consumptions') return response(report,[consumption(money(0),{sku:'instance',unit:'hour',billed_quantity:'1'}),
      consumption(money(0),{sku:'instance',unit:'hour'})],{total_discount_untaxed_value:0})
    if (report === 'taxes') return response(report,[{currency:'EUR',total_tax_value:0},{currency:'USD',total_tax_value:0},
      {currency:'USD',total_tax_value:null}])
    return response(report,[invoice(0,{total_taxed:undefined,total_tax:{currency_code:'EUR'}})])
  }))
  assert.deepEqual(result.observations.map(({metricId,value}) => [metricId.replace('scaleway.',''),value]),[
    ['current_month_consumption','0'],['current_month_discount','0'],['current_month_tax','0'],['invoice_tax','0']
  ])
  assert.equal(discoverConnectionCapabilities('scaleway',result).usage,'unknown')
})

test('Scaleway reads exactly the maximum page budget for each complete report', async () => {
  const reads: string[] = []
  const result = await collectProviderPage('scaleway',credentials,asOf,undefined,billingFetch((report,page) => {
    reads.push(report + ':' + page)
    const entries = Array.from({length:100},(_,index) => report === 'consumptions' ? consumption(money(0,1)) :
      report === 'taxes' ? {currency:'EUR',total_tax_value:0.01} : invoice(100 * (page - 1) + index,{billing_period:'2026-09'}))
    return response(report,entries,{total_count:500})
  }))
  assert.equal(result.error,undefined)
  assert.equal(new Set(reads).size,15)
  assert.equal(reads.length,15)
  assert.deepEqual(result.observations.map(({value}) => value),['0.0000005','5'])
})

test('Scaleway publishes no partial money when a report changes between pages or exceeds the collection budget', async () => {
  for (const fail of ['count','revision','short','bound'] as const) {
    let reads = 0
    const result = await collectProviderPage('scaleway',credentials,asOf,undefined,billingFetch((report,page) => {
      if (report === 'taxes') return response(report,[{currency:'EUR',total_tax_value:0}])
      if (report === 'invoices') return response(report)
      reads++
      if (page === 1) return response(report,Array.from({length:100}, () => consumption()),{
        total_count:fail === 'bound' ? 501 : 101,updated_at:'2026-11-30T09:00:00Z'
      })
      return response(report,fail === 'short' ? [] : [consumption()],{
        total_count:fail === 'count' ? 102 : 101,updated_at:fail === 'revision' ? '2026-11-30T09:01:00Z' : '2026-11-30T09:00:00Z'
      })
    }))
    assert.equal(result.error,'invalid_response',fail)
    assert.equal(reads,fail === 'bound' ? 1 : 2,fail)
    assert.deepEqual(result.observations.map(({metricId}) => metricId),['scaleway.current_month_tax'],fail)
    assert.deepEqual(result.sources?.[0],{id:basePath + 'consumptions',status:'unavailable',error:'invalid_response'},fail)
  }
})

test('Scaleway keeps independent report results and prioritizes a retryable failure', async () => {
  const result = await collectProviderPage('scaleway',credentials,asOf,undefined,billingFetch(report => {
    if (report === 'consumptions') return new Response(null,{status:403})
    if (report === 'taxes') return new Response(null,{status:429,headers:{'Retry-After':'31'}})
    return response(report,[invoice(0)])
  }))
  assert.equal(result.error,'rate_limited')
  assert.ok(result.retryAt)
  assert.deepEqual(result.sources?.map(({status,error}) => [status,error]),[
    ['unavailable','unauthorized'],['unavailable','rate_limited'],['available',undefined]
  ])
  assert.equal(result.observations[0]?.metricId,'scaleway.invoice_taxed_total')
})

test('Scaleway rejects duplicate or foreign invoices, missing money, and incomplete reads', async () => {
  for (const badInvoice of [invoice(0),invoice(1,{organization_id:'another-organization'})]) {
    const result = await collectProviderPage('scaleway',credentials,asOf,undefined,billingFetch(report => {
      if (report === 'invoices') return response(report,[invoice(0),badInvoice])
      if (report === 'consumptions') return response(report,[consumption(money(0))])
      return response(report)
    }))
    assert.equal(result.error,'invalid_response')
    assert.deepEqual(result.observations.map(({metricId}) => metricId),['scaleway.current_month_consumption'])
  }
  for (const invalid of [() => response('consumptions',[{consumer_id:organizationUuid}]),
    () => Response.json({consumptions:[consumption()],total_count:1},{status:206})]) {
    await assert.rejects(collectProviderPage('scaleway',credentials,asOf,undefined,billingFetch(report =>
      report === 'consumptions' ? invalid() : response(report))),{code:'invalid_response'})
  }
})

test('Scaleway backfills a closed UTC calendar month and validates the same primary report contract', async () => {
  const date = '2024-02-29'
  const result = await collectProviderHistory('scaleway',credentials,date,asOf,billingFetch((report,_page,url) => {
    if (report === 'invoices') return response(report,[invoice(0,{billing_period:'2024-02',issued_date:'2024-03-02T05:00:00Z'})])
    assert.equal(url.searchParams.get('billing_period'),'2024-02')
    return report === 'taxes' ? response(report) : response(report,[consumption(money(0))])
  }))
  assert.deepEqual(result.observations.map(({periodStart,periodEnd,observedAt}) => [periodStart,periodEnd,observedAt]),[
    ['2024-02-01T00:00:00.000Z','2024-03-01T00:00:00.000Z',asOf],
    ['2024-02-01T00:00:00.000Z','2024-03-01T00:00:00.000Z',asOf]
  ])
  assert.equal(discoverConnectionCapabilities('scaleway',result,'history').historicalUsage,'supported')
  assert.deepEqual(await collectProviderHistory('scaleway',credentials,'2024-02-28',asOf,async () => assert.fail('not a month-end read')),
    {observations:[]})
  assert.deepEqual(await findPlugin('scaleway')!.validate({now:asOf,resourceId,http:{get:async () => ({consumptions:[],total_count:'0'})}}),{ok:true})
})

test('Scaleway contract exposes monthly source semantics and keeps billing measurements out of usage', () => {
  const contract = findProviderContract('scaleway')!
  assert.equal(contract.verification,'experimental')
  assert.equal(contract.verificationByCapability.usage,'experimental')
  assert.equal(contract.verificationByCapability.nativeFocus,'planned')
  const quantity = contract.metrics.find(metric => metric.key === 'scaleway.current_month_billed_quantity')
  assert.deepEqual([quantity?.grain,quantity?.semantic,quantity?.aggregation,quantity?.capabilities.history],
    ['monthly','cumulative','last',true])
  const invoice = contract.metrics.find(metric => metric.key === 'scaleway.invoice_taxed_total')
  assert.equal(invoice?.sourceDocsUrl,'https://www.scaleway.com/en/developers/api/billing/invoices')
  const sections = findProviderDashboard('scaleway')!.sections
  assert.deepEqual(sections.find(section => section.id === 'usage')?.metrics.map(({id}) => id),['scaleway.current_month_billed_quantity'])
  assert.ok(sections.find(section => section.id === 'billing')?.metrics.some(({id}) => id === 'scaleway.invoice_taxed_total'))
})
