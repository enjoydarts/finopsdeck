import assert from 'node:assert/strict'
import { test } from 'node:test'
import { collectProviderHistory, collectProviderPage, findProviderContract } from '../src/index.ts'

const credentials = {apiKey:'billing-fixture'}
const now = '2026-12-01T00:10:00.000Z'
const origin = 'https://api.digitalocean.com'
const base = '/v2/customers/my/'
const balance = {account_balance:'-0.13',month_to_date_balance:'0',month_to_date_usage:'0',generated_at:'2026-12-01T00:00:00Z'}
const invoice = (invoice_uuid: string, invoice_period = '2026-11', amount = '0') => ({invoice_uuid,invoice_period,amount})
const event = (type: string, amount: string, date = '2026-11-30T01:00:00Z') => ({date,type,amount,description:'private billing details'})

function api(read: (report: string, url: URL) => Response | object | undefined = () => undefined) {
  const calls: string[] = []
  const fetcher: typeof fetch = async (input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,origin)
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer billing-fixture')
    calls.push(url.pathname + url.search)
    const report = url.pathname.slice(base.length)
    const payload = read(report,url)
    if (payload instanceof Response) return payload
    if (payload) return Response.json(payload)
    if (report === 'balance') return Response.json(balance)
    if (report === 'prepayment_config') return Response.json({status:{eligible:false}})
    assert.ok(['invoices','billing_history'].includes(report),report)
    return Response.json({[report]:[],meta:{total:0}})
  }
  return {calls,fetcher}
}

function listed(report: string, entries: unknown[], total: number, next?: string) {
  return {[report]:entries,meta:{total},...(next ? {links:{pages:{next}}} : {})}
}

test('complete invoice and ledger pagination preserves document amounts and signed daily transaction types',async () => {
  const olderInvoices = Array.from({length:198},(_,index) => invoice('older-' + index,'2026-09','999'))
  const olderEvents = Array.from({length:198},() => event('Payment','-999','2026-11-29T23:59:59Z'))
  const {calls,fetcher} = api((report,url) => {
    if (report === 'invoices') return url.searchParams.has('page')
      ? listed(report,[invoice('older','2026-10'),invoice('funding','2026-11','12.34567890123456789')],202)
      : {...listed(report,[invoice('zero'),invoice('credit','2026-11','-0.01'),...olderInvoices],202,
        origin + base + report + '?page=2&per_page=200'),invoice_preview:invoice('preview','2026-11','999')}
    if (report === 'billing_history') return url.searchParams.has('page')
      ? listed(report,[event('Payment','-3.20'),event('Refund','0.00'),event('Payment','-555','2026-12-01T00:00:00Z')],203)
      : listed(report,[event('Payment','-1.10','2026-11-30T00:00:00Z'),event('Invoice','3.20'),...olderEvents],203,
        origin + base + report + '?page=2&per_page=200')
  })
  const page = await collectProviderPage('digitalocean',credentials,now,undefined,fetcher)
  assert.equal(page.error,undefined)
  assert.ok(calls.includes(base + 'invoices?per_page=200&page=2'))
  assert.ok(calls.includes(base + 'billing_history?per_page=200&page=2'))
  const invoices = page.observations.filter(point => point.metricId === 'digitalocean.invoice_total')
  assert.deepEqual(invoices.map(point => [point.resourceId,point.value,point.currency,point.periodStart,point.periodEnd]),[
    ['invoice/zero','0','USD','2026-11-01T00:00:00.000Z','2026-12-01T00:00:00.000Z'],
    ['invoice/credit','-0.01','USD','2026-11-01T00:00:00.000Z','2026-12-01T00:00:00.000Z'],
    ['invoice/funding','12.34567890123456789','USD','2026-11-01T00:00:00.000Z','2026-12-01T00:00:00.000Z']
  ])
  const ledger = page.observations.filter(point => point.metricId === 'digitalocean.daily_ledger_amount')
  assert.deepEqual(ledger.map(point => [point.resourceId,point.value,point.kind,point.periodStart]),[
    ['ledger/Payment','-4.3','gauge','2026-11-30T00:00:00.000Z'],
    ['ledger/Invoice','3.2','gauge','2026-11-30T00:00:00.000Z'],
    ['ledger/Refund','0','gauge','2026-11-30T00:00:00.000Z']
  ])
  assert.ok(!JSON.stringify(page).includes('private billing details'))
})

test('DigitalOcean backfill requests include invoices only at UTC month end',async () => {
  const {calls,fetcher} = api(report => report === 'invoices' ? listed(report,[invoice('closed')],1) : undefined)
  const regular = await collectProviderHistory('digitalocean',credentials,'2026-11-29',now,fetcher)
  assert.deepEqual(regular.observations,[])
  assert.deepEqual(calls,[base + 'billing_history?per_page=200'])
  const closed = await collectProviderHistory('digitalocean',credentials,'2026-11-30',now,fetcher)
  assert.deepEqual(closed.observations.map(point => [point.metricId,point.observedAt]),[['digitalocean.invoice_total',now]])
  assert.ok(!calls.some(call => call.includes('/balance') || call.includes('/prepayment_config')))
})

test('DigitalOcean accepts both complete lists exactly at their request and row limits',async () => {
  const {calls,fetcher} = api((report,url) => {
    if (!['invoices','billing_history'].includes(report)) return undefined
    const page = Number(url.searchParams.get('page') ?? 1)
    const rows = Array.from({length:200},(_,index) => report === 'invoices'
      ? invoice(`${page}-${index}`,page === 7 && index === 199 ? '2026-11' : '2026-10')
      : event('Credit','0',page === 7 && index === 199 ? '2026-11-30T00:00:00Z' : '2026-11-29T23:59:59Z'))
    const next = page < 7 ? origin + base + report + '?per_page=200&page=' + (page + 1) : undefined
    return listed(report,rows,1400,next)
  })
  const page = await collectProviderPage('digitalocean',credentials,now,undefined,fetcher)
  assert.equal(page.error,undefined)
  assert.equal(calls.length,16)
  assert.deepEqual(page.observations.slice(-2).map(point => [point.resourceId,point.value]),[['invoice/7-199','0'],['ledger/Credit','0']])
})

test('missing values stay absent and usage only has a period when the provider timestamp can identify it',async () => {
  for (const [generated_at,period] of [
    [undefined,undefined],['2026-11-30T19:00:00-05:00','2026-12-01T00:00:00.000Z'],
    ['2026-12-01T00:10:01Z',undefined]
  ] as const) {
    const {fetcher} = api(report => report === 'balance' ? {account_balance:'0',month_to_date_usage:'0',generated_at} :
      report === 'prepayment_config' ? {status:{eligible:true,balance:null},config:{spend_limit:'0',is_auto_prepay_enabled:false,prepay_threshold:'100'}} : undefined)
    const page = await collectProviderPage('digitalocean',credentials,now,undefined,fetcher)
    assert.deepEqual(page.observations.map(point => [point.metricId,point.value,point.periodStart]),[
      ['digitalocean.account_balance','0',undefined],
      ...(period ? [['digitalocean.month_to_date_usage','0',period]] : []),
      ['digitalocean.prepaid_spend_limit','0',undefined]
    ])
  }
  const {fetcher} = api(report => report === 'prepayment_config' ? {} : undefined)
  const page = await collectProviderPage('digitalocean',credentials,now,undefined,fetcher)
  assert.equal(page.error,undefined)
  assert.equal(page.sources?.find(source => source.id === base + 'prepayment_config')?.status,'no_data')
  assert.ok(!page.observations.some(point => point.metricId.startsWith('digitalocean.prepaid')))
  const definition = findProviderContract('digitalocean')?.metrics.find(metric => metric.key === 'digitalocean.month_to_date_usage')
  assert.deepEqual([definition?.scope,definition?.grain,definition?.aggregation],['account','monthly','last'])
})

test('unsafe pagination, inconsistent totals, duplicates, and malformed or partial responses fail only their sources',async () => {
  for (const invalid of ['redirect-link','changed-total','duplicate','page-cap','partial-http','invalid-amount','missing-amount','missing-total']) {
    const first = [invoice('selected'),...Array.from({length:199},(_,index) => invoice('past-' + index,'2026-10'))]
    const {calls,fetcher} = api((report,url) => {
      if (report !== 'invoices') return undefined
      if (invalid === 'partial-http') return Response.json(listed(report,[invoice('partial')],1),{status:206})
      if (invalid === 'invalid-amount') return listed(report,[{...invoice('selected'),amount:'garbage'}],1)
      if (invalid === 'missing-amount') return listed(report,[{...invoice('selected'),amount:undefined}],1)
      if (invalid === 'missing-total') return {invoices:[invoice('selected')]}
      if (url.searchParams.has('page')) return listed(report,[invoice('selected')],invalid === 'changed-total' ? 202 : 201)
      const target = invalid === 'redirect-link' ? 'https://other.test' : origin
      return listed(report,first,invalid === 'page-cap' ? 1401 : 201,target + base + report + '?per_page=200&page=2')
    })
    const page = await collectProviderPage('digitalocean',credentials,now,undefined,fetcher)
    assert.equal(page.error,'invalid_response',invalid)
    assert.ok(page.observations.some(point => point.metricId === 'digitalocean.account_balance'))
    assert.ok(!page.observations.some(point => point.metricId === 'digitalocean.invoice_total'),invalid)
    assert.deepEqual(page.sources?.find(source => source.id === base + 'invoices'),
      {id:base + 'invoices',status:'unavailable',error:'invalid_response'})
    assert.equal(calls.filter(call => call.includes('/invoices')).length,['changed-total','duplicate'].includes(invalid) ? 2 : 1)
  }
})

test('permission failures and rate limits are visible without failing independent current readings',async () => {
  const reset = Math.floor(Date.now() / 1000) + 600
  const {fetcher} = api(report => {
    if (report === 'invoices') return new Response('private authorization details',{status:403})
    if (report === 'billing_history') return new Response('private rate details',{status:429,headers:{'ratelimit-reset':String(reset)}})
  })
  const page = await collectProviderPage('digitalocean',credentials,now,undefined,fetcher)
  assert.equal(page.error,'rate_limited')
  assert.equal(page.retryAt,reset * 1000)
  assert.equal(page.sources?.find(source => source.id === base + 'invoices')?.error,'unauthorized')
  assert.equal(page.sources?.find(source => source.id === base + 'billing_history')?.error,'rate_limited')
  assert.ok(page.observations.some(point => point.metricId === 'digitalocean.account_balance'))
  assert.ok(!JSON.stringify(page).includes('private'))
  await assert.rejects(collectProviderPage('digitalocean',credentials,now,undefined,async () => new Response(null,{status:401})),
    {code:'unauthorized'})
})
