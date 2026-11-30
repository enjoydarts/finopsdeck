import assert from 'node:assert/strict'
import test from 'node:test'
import { collectProviderHistory, collectProviderPage, discoverConnectionCapabilities, findProviderContract, providerHistoryCadence } from '../src/index.ts'

const credentials = {apiKey:'private-fixture-token'}
const now = '2026-11-19T12:00:00.000Z'
const source = '/invoices/v1/invoices'

function invoice(id: string, fields: Record<string,unknown> = {}) {
  return {id,date:'2026-10-03T11:00:00+02:00',dueDate:'2026-11-03T00:00:00+00:00',status:'OPEN',currency:'EUR',
    total:1.1,netAmount:1,taxAmount:0.1,openAmount:1.1,isPartialPaymentAllowed:true,...fields}
}

function page(invoices: unknown[], offset = 0, limit = 100, totalCount = invoices.length) {
  return {invoices,_metadata:{limit,offset,totalCount}}
}

function fixture(read: (offset: number) => unknown, month = '2026-10') {
  const offsets: number[] = []
  const fetcher: typeof fetch = async (input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,'https://api.leaseweb.com')
    assert.equal(url.pathname,source)
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('X-LSW-Auth'),credentials.apiKey)
    assert.deepEqual([...url.searchParams.keys()].sort(),['dateFrom','dateTo','limit','offset'])
    assert.equal(url.searchParams.get('limit'),'100')
    assert.equal(url.searchParams.get('dateFrom'),month + '-01T00:00:00.000Z')
    assert.equal(url.searchParams.get('dateTo'),month + (month === '2026-10' ? '-31' : '-30') + 'T23:59:59.999Z')
    const offset = Number(url.searchParams.get('offset'))
    offsets.push(offset)
    const result = read(offset)
    return result instanceof Response ? result : Response.json(result)
  }
  return {fetcher,offsets}
}

const collect = (fetcher: typeof fetch) => collectProviderPage('leaseweb',credentials,now,undefined,fetcher)

test('Leaseweb follows the returned page limit and preserves signed invoices in their own currencies', async () => {
  const reports = new Map([
    [0,page([invoice('00001',{status:'PAID',total:10.1,netAmount:10,taxAmount:0.1,openAmount:0}),
      invoice('00002',{status:'READY',total:90})],0,2,5)],
    [2,page([invoice('00003',{status:'OVERDUE',total:-2.2,netAmount:-2,taxAmount:-0.2}),
      invoice('00004',{status:'CANCELLED',total:80})],2,2,5)],
    [4,page([invoice('LSW-0005',{date:'2026-10-31T23:59:59.999Z',status:'OPEN',currency:'USD',total:0,netAmount:0,taxAmount:0})],4,2,5)]
  ])
  const request = fixture(offset => reports.get(offset))
  const result = await collect(request.fetcher)
  assert.deepEqual(request.offsets,[0,2,4])
  assert.deepEqual(result.sources,[{id:source,status:'available'}])
  assert.deepEqual(result.withdrawnCosts,[{metricId:'leaseweb.invoice_total',resourceId:'invoice/00004',observedAt:now}])
  const docs = result.observations.filter(row => row.metricId === 'leaseweb.invoice_total')
  assert.deepEqual(docs.map(row => [row.resourceId,row.value,row.currency,row.reportedDate]),[
    ['invoice/00001','10.1','EUR','2026-10-03'],['invoice/00003','-2.2','EUR','2026-10-03'],
    ['invoice/LSW-0005','0','USD','2026-10-31']
  ])
  for (const doc of docs) {
    assert.equal(doc.coverage,'resource')
    assert.equal(doc.periodStart,undefined)
    assert.equal(doc.periodEnd,undefined)
    assert.deepEqual(doc.costEvidence,{billedCost:doc.value})
  }
  assert.equal(docs[0]?.providerUpdatedAt,'2026-10-03T09:00:00.000Z')
  assert.deepEqual(result.observations.filter(row => row.metricId === 'leaseweb.monthly_invoice_total').map(row => [
    row.currency,row.value,row.periodStart,row.periodEnd,row.costEvidence
  ]),[
    ['EUR','7.9','2026-10-01T00:00:00.000Z','2026-11-01T00:00:00.000Z',undefined],
    ['USD','0','2026-10-01T00:00:00.000Z','2026-11-01T00:00:00.000Z',undefined]
  ])
  const capabilities = discoverConnectionCapabilities('leaseweb',result)
  assert.equal(capabilities.billing,'supported')
  assert.equal(capabilities.usage,'unknown')
  assert.equal(capabilities.resources,'unsupported')
  assert.equal(findProviderContract('leaseweb')?.verification,'experimental')
})

test('Leaseweb does not turn a missing invoice breakdown into a zero or a complete monthly subtotal', async () => {
  const request = fixture(() => page([
    invoice('00001',{total:0,netAmount:undefined,taxAmount:null,openAmount:undefined}),
    invoice('00002',{total:5,netAmount:5,taxAmount:0,openAmount:null})
  ]))
  const {observations} = await collect(request.fetcher)
  assert.deepEqual(observations.map(row => [row.metricId,row.resourceId,row.value]),[
    ['leaseweb.monthly_invoice_total','account','5'],
    ['leaseweb.invoice_total','invoice/00001','0'],
    ['leaseweb.invoice_total','invoice/00002','5'],
    ['leaseweb.invoice_subtotal','invoice/00002','5'],
    ['leaseweb.invoice_tax','invoice/00002','0']
  ])
})

test('Leaseweb open amounts are per-invoice readings at snapshot time', async () => {
  const request = fixture(() => page([
    invoice('00001',{status:'PAID',openAmount:0}),
    invoice('00002',{status:'OVERDUE',openAmount:-1.2,currency:'USD'}),
    invoice('00003',{openAmount:undefined})
  ]))
  const {observations} = await collect(request.fetcher)
  const amounts = observations.filter(row => row.metricId === 'leaseweb.invoice_open_amount')
  assert.deepEqual(amounts.map(row => [row.resourceId,row.kind,row.currency,row.value]),[
    ['invoice/00001','gauge','EUR','0'],['invoice/00002','gauge','USD','-1.2']
  ])
  for (const amount of amounts) {
    assert.equal(amount.observedAt,now)
    assert.equal(amount.reportedDate,undefined)
    assert.equal(amount.providerUpdatedAt,undefined)
    assert.equal(amount.costEvidence,undefined)
  }
})

test('Leaseweb classifies empty and non-issued-only months as no data', async () => {
  for (const rows of [[],[invoice('00001',{status:'READY'}),invoice('00002',{status:'CANCELLED'})]]) {
    const result = await collect(fixture(() => page(rows)).fetcher)
    assert.deepEqual(result.observations,[])
    assert.deepEqual(result.sources,[{id:source,status:'no_data'}])
    assert.ok(result.refreshMetricIds?.includes('leaseweb.monthly_invoice_total'))
    assert.equal(discoverConnectionCapabilities('leaseweb',result).billing,'supported')
  }
})

test('Leaseweb explicitly withdraws cancelled documents without creating a zero or withdrawing drafts', async () => {
  const cancelled = invoice('123/045',{status:'CANCELLED',total:undefined,currency:undefined})
  const draft = invoice('00002',{status:'READY'})
  const result = await collect(fixture(() => page([cancelled,draft])).fetcher)
  assert.deepEqual(result.observations,[])
  assert.deepEqual(result.withdrawnCosts,[{metricId:'leaseweb.invoice_total',resourceId:'invoice/123%2F045',observedAt:now}])
  assert.equal((await collect(fixture(() => page([draft])).fetcher)).withdrawnCosts,undefined)
  assert.equal((await collect(fixture(() => page([])).fetcher)).withdrawnCosts,undefined)
  await assert.rejects(collect(fixture(offset => offset === 0 ? page([cancelled],0,1,2) : page([],1,1,2)).fetcher),
    {code:'invalid_response'})
})

test('Leaseweb historical import keeps documents throughout the requested closed month', async () => {
  const request = fixture(() => page([invoice('00001',{date:'2026-09-01T01:00:00+01:00'}),
    invoice('00002',{date:'2026-10-01T01:59:59.999+02:00'}),
    invoice('00003',{date:'2026-09-02T00:00:00Z',status:'CANCELLED'})]),'2026-09')
  assert.equal(providerHistoryCadence('leaseweb'),'month')
  const result = await collectProviderHistory('leaseweb',credentials,'2026-09-30',now,request.fetcher)
  assert.deepEqual(request.offsets,[0])
  assert.deepEqual(result.observations.filter(row => row.metricId === 'leaseweb.invoice_total').map(row => [
    row.reportedDate,row.observedAt
  ]),[['2026-09-01',now],['2026-09-30',now]])
  assert.ok(result.observations.every(row => row.metricId !== 'leaseweb.invoice_open_amount'))
  assert.deepEqual(result.withdrawnCosts,[{metricId:'leaseweb.invoice_total',resourceId:'invoice/00003',observedAt:now}])
  const openMonth = await collectProviderHistory('leaseweb',credentials,'2026-10-01',now,request.fetcher)
  assert.deepEqual(openMonth.observations,[])
  assert.deepEqual(request.offsets,[0])
})

test('Leaseweb rejects malformed and inconsistent pages before emitting any amounts', async () => {
  const first = [invoice('00001')]
  for (const [reason,read] of [
    ['invalid limit',() => page(first,0,0,1)],
    ['wrong offset',() => page(first,1)],
    ['missing continuation',() => page(first,0,100,2)],
    ['negative count',() => page(first,0,1,-1)],
    ['oversized month',() => page(first,0,1,801)],
    ['no progress', (offset: number) => page(offset === 0 ? first : [],offset,1,2)],
    ['changed total', (offset: number) => page([invoice('00' + offset)],offset,1,2 + offset)],
    ['repeated invoice', (offset: number) => page(first,offset,1,2)],
    ['out-of-month timestamp',() => page([invoice('00001',{date:'2026-11-01T00:00:00Z'})])],
    ['unknown status',() => page([invoice('00001',{status:'REFUNDED'})])],
    ['malformed id',() => page([invoice('\ud800')])],
    ['bad currency',() => page([invoice('00001',{currency:'gibberish'})])],
    ['missing total',() => page([invoice('00001',{total:undefined})])],
  ] as const) {
    await assert.rejects(collect(fixture(read).fetcher),{code:'invalid_response'},reason)
  }
  const bounded = fixture(offset => page([invoice('00' + offset)],offset,1,9))
  await assert.rejects(collect(bounded.fetcher),{code:'invalid_response'})
  assert.deepEqual(bounded.offsets,[0,1,2,3,4,5,6,7])
})

test('Leaseweb rejects authorization, rate and upstream failures on a continuation', async () => {
  for (const [status,code] of [[401,'unauthorized'],[403,'unauthorized'],[429,'rate_limited'],[503,'upstream_error']] as const) {
    const request = fixture(offset => offset === 0 ? page([invoice('00001')],0,1,2) :
      new Response('upstream fixture',{status,headers:{'Retry-After':'60'}}))
    const before = Date.now()
    await assert.rejects(collect(request.fetcher),(error: {code?:string;httpStatus?:number;retryAt?:number;sources?:unknown}) => {
      assert.equal(error.code,code)
      assert.deepEqual(error.sources,[{id:source,status:'unavailable',error:code}])
      if (status === 429) {
        assert.ok(error.retryAt !== undefined && error.retryAt >= before + 60_000 && error.retryAt <= Date.now() + 60_000)
      } else assert.equal(error.httpStatus,status)
      return true
    })
    assert.deepEqual(request.offsets,[0,1])
  }
})
