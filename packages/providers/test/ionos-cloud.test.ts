import assert from 'node:assert/strict'
import test from 'node:test'
import { collectProviderHistory, collectProviderPage, discoverConnectionCapabilities, providerHistoryCadence } from '../src/index.ts'

const credentials = {apiKey:'fixture-token'}
const now = '2026-11-19T12:00:00.000Z'
const contractId = '318002123'
const invoiceId = 'GY00012345'
const datacenterId = '54eb1ed9-06f5-4bfb-a4f0-07cc373f5ee1'
const metadata = {invoiceId,contractId,customerId:'112345678',createdDate:'2026-11-05 04:00:00Z',
  startDate:'2026-10-01',endDate:'2026-10-31',postingPeriod:'2026-10',finallyPosted:true,reference:'private-reference'}
const invoice = {metadata,total:{quantity:2.94,unit:'EUR'}}

function read(payload: unknown, period = '2026-10', status = 200, headers?: HeadersInit): typeof fetch {
  return async (input,init) => {
    assert.equal(String(input),`https://api.ionos.com/billing/invoices/${period}`)
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture-token')
    return Response.json(payload,{status,headers})
  }
}

test('IONOS Cloud keeps finalized documents identified by contract and invoice with their source currency', async () => {
  const records = [invoice,{...invoice,metadata:{...metadata,contractId:'318002124'},total:{quantity:-0.23,unit:'EUR'}},
    {...invoice,metadata:{...metadata,invoiceId:'GY00012346'},total:{quantity:0,unit:'USD'}},
    {metadata:{postingPeriod:'2026-10',finallyPosted:false}}]
  const {observations} = await collectProviderPage('ionos_cloud',credentials,now,undefined,read(records))
  const totals = observations.filter(row => row.metricId === 'ionos_cloud.monthly_invoice_total')
  assert.deepEqual(totals.map(row => [row.value,row.currency,row.coverage,row.costEvidence]),[
    ['2.71','EUR','account',undefined],['0','USD','account',undefined]
  ])
  const documents = observations.filter(row => row.metricId === 'ionos_cloud.invoice_total')
  assert.deepEqual(documents.map(row => [row.resourceId,row.value,row.currency,row.reportedDate,row.costEvidence]),[
    [`invoice/${contractId}/${invoiceId}`,'2.94','EUR','2026-11-05',{billingAccountId:contractId}],
    [`invoice/318002124/${invoiceId}`,'-0.23','EUR','2026-11-05',{billingAccountId:'318002124'}],
    [`invoice/${contractId}/GY00012346`,'0','USD','2026-11-05',{billingAccountId:contractId}]
  ])
  assert.ok(documents.every(row => row.periodStart === '2026-10-01T00:00:00.000Z' && row.periodEnd === '2026-11-01T00:00:00.000Z'))
  assert.doesNotMatch(JSON.stringify(observations),/112345678|private-reference/)
  assert.deepEqual((await collectProviderHistory('ionos_cloud',credentials,'2026-10-31',now,read(records))).observations,observations)
})

test('IONOS Cloud separates invoice meter amounts, native quantities and data center rebates', async () => {
  const payload = [{...invoice,datacenters:[{id:datacenterId,name:'Private VDC',location:'EU',productGroup:'PG 1',meters:[{
    meterId:'C010EU',meterDesc:'1h core AMD - EU',productGroup:'PG 1',
    quantity:{quantity:12960,unit:'1hour'},rate:{quantity:2.94,unit:'EUR'},amount:{quantity:2.94,unit:'EUR'}
  },{
    meterId:'Volume',quantity:{quantity:0,unit:'GB-month'},amount:{quantity:0,unit:'EUR'}
  },{
    meterId:'Other',quantity:{quantity:null,unit:'1hour'},amount:{unit:'EUR'}
  }],rebate:{amount:{quantity:0,unit:'EUR'}}}]}]
  const {observations} = await collectProviderPage('ionos_cloud',credentials,now,undefined,read(payload))
  const meters = observations.filter(row => row.metricId.startsWith('ionos_cloud.invoice_meter'))
  assert.deepEqual(meters.map(row => [row.metricId,row.value,row.unit,row.currency,row.kind]),[
    ['ionos_cloud.invoice_meter_amount','2.94','money','EUR','gauge'],
    ['ionos_cloud.invoice_meter_quantity','12960','units',undefined,'period_total'],
    ['ionos_cloud.invoice_meter_amount','0','money','EUR','gauge'],
    ['ionos_cloud.invoice_meter_quantity','0','units',undefined,'period_total']
  ])
  assert.ok(meters[1]?.resourceId.includes('/C010EU/unit/1hour'))
  assert.ok(meters[3]?.resourceId.includes('/Volume/unit/GB-month'))
  assert.ok(meters.every(row => row.resourceId.includes(`/${contractId}/${invoiceId}/${datacenterId}/`) && !row.costEvidence))
  const rebate = observations.find(row => row.metricId === 'ionos_cloud.invoice_datacenter_rebate')
  assert.equal(rebate?.value,'0')
  assert.equal(rebate?.currency,'EUR')
  assert.doesNotMatch(JSON.stringify(observations),/Private VDC/)
})

test('IONOS Cloud omits meter readings that share a source dimension without a line ID', async () => {
  const meter = {meterId:'C010EU',quantity:{quantity:2,unit:'1hour'},amount:{quantity:3,unit:'EUR'}}
  const groupedMeter = {...meter,productGroup:'another rate'}
  const payload = [{...invoice,datacenters:[{id:datacenterId,meters:[meter,meter,groupedMeter]}]}]
  const {observations} = await collectProviderPage('ionos_cloud',credentials,now,undefined,read(payload))
  const meters = observations.filter(row => row.metricId.startsWith('ionos_cloud.invoice_meter'))
  assert.equal(meters.length,2)
  assert.ok(meters.every(row => row.resourceId.endsWith('/meter-group/another%20rate')))
})

test('IONOS Cloud leaves empty, draft and unmeasured results empty and rejects inconsistent invoices', async () => {
  for (const payload of [[],[{metadata:{postingPeriod:'2026-10',finallyPosted:false}}], [{...invoice,total:{unit:'EUR'}}]]) {
    const page = await collectProviderPage('ionos_cloud',credentials,now,undefined,read(payload))
    assert.deepEqual(page.observations,[])
    assert.deepEqual(page.sources,[{id:'/billing/invoices/{yearMonth}',status:'no_data'}])
    assert.equal(discoverConnectionCapabilities('ionos_cloud',page).billing,'supported')
  }
  const other = {...invoice,metadata:{...metadata,invoiceId:'GY00000002'},total:{quantity:null,unit:'EUR'}}
  const mixed = await collectProviderPage('ionos_cloud',credentials,now,undefined,read([invoice,other]))
  assert.deepEqual(mixed.observations.map(row => [row.metricId,row.value]),[['ionos_cloud.invoice_total','2.94']])
  for (const payload of [{invoices:[invoice]},[invoice,invoice],[{...invoice,metadata:{...metadata,postingPeriod:'2026-09'}}],
    [{...invoice,metadata:{...metadata,finallyPosted:'true'}}],[{...invoice,total:{quantity:'not-an-amount',unit:'EUR'}}]]) {
    await assert.rejects(collectProviderPage('ionos_cloud',credentials,now,undefined,read(payload)),{code:'invalid_response'})
  }
})

test('IONOS Cloud bounds invoice history by the closed UTC posting month and normalizes errors', async () => {
  assert.equal(providerHistoryCadence('ionos_cloud'),'month')
  assert.deepEqual((await collectProviderHistory('ionos_cloud',credentials,'2026-10-30',now,
    async () => assert.fail('only month end reads'))).observations,[])
  const asOf = '2027-01-01T00:00:00.000Z'
  const priorYear = {...invoice,metadata:{...metadata,postingPeriod:'2026-12',createdDate:undefined}}
  const page = await collectProviderPage('ionos_cloud',credentials,asOf,undefined,read([priorYear],'2026-12'))
  assert.equal(page.observations[0]?.periodStart,'2026-12-01T00:00:00.000Z')
  assert.equal(page.observations[0]?.periodEnd,asOf)
  await assert.rejects(collectProviderPage('ionos_cloud',credentials,now,'1',async () => assert.fail('no pagination')),{code:'unsupported_cursor'})
  for (const [status,code] of [[206,'invalid_response'],[401,'unauthorized'],[403,'unauthorized'],[413,'upstream_error'],
    [422,'upstream_error'],[500,'upstream_error'],[503,'upstream_error'],[302,'upstream_error']] as const) {
    const body = status === 206 ? [invoice] : {message:'private'}
    await assert.rejects(collectProviderPage('ionos_cloud',credentials,now,undefined,read(body,'2026-10',status,
      {Location:'https://example.com/'})),{code})
  }
  const earliestRetry = Date.now() + 10_000
  await assert.rejects(collectProviderPage('ionos_cloud',credentials,now,undefined,
    read({message:'private'},'2026-10',429,{'Retry-After':'10'})),(cause: {code: string; retryAt: number}) =>
    cause.code === 'rate_limited' && cause.retryAt >= earliestRetry)
})
