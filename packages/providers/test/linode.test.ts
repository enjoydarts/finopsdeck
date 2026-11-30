import assert from 'node:assert/strict'
import test from 'node:test'
import { collectProviderHistory, collectProviderPage, discoverConnectionCapabilities, providerHistoryCadence } from '../src/index.ts'
import { mapCostRecords } from '../src/cost-mapping.ts'

const credentials = {apiKey:'linode-fixture-token'}
const asOf = '2026-11-30T12:00:00.000Z'
const accountId = 'A1B2C3D4-0000-4000-8000111122223333'
const account = {balance:-1.25,balance_uninvoiced:0,billing_source:'linode',euuid:accountId,email:'fixture@example.invalid'}
const invoice = (id: number,date = '2026-11-01T00:01:01') => ({
  id,date,billing_source:'linode',label:'Private invoice label',subtotal:12.25,tax:0,tax_summary:[],total:12.25
})
const list = (data: unknown[] = [],page = 1,pages = 1,results = data.length) => ({data,page,pages,results})
const transfer = {
  used:3,quota:100,billable:0,
  region_transfers:[{id:'us-east',used:0,quota:0,billable:0},{id:'jp-tyo-3',used:12,quota:10,billable:2}]
}

function api(read: (path:string, url:URL) => object | Response | undefined = () => undefined) {
  const requests: string[] = []
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,'https://api.linode.com')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('authorization'),'Bearer ' + credentials.apiKey)
    assert.equal(headers.get('accept'),'application/json')
    requests.push(url.pathname + url.search)
    const override = read(url.pathname,url)
    if (override instanceof Response) return override
    if (override !== undefined) return Response.json(override)
    if (url.pathname === '/v4/account') return Response.json(account)
    if (url.pathname === '/v4/account/transfer') return Response.json(transfer)
    assert.equal(url.pathname,'/v4/account/invoices')
    assert.equal(url.searchParams.get('page_size'),'100')
    return Response.json(list([invoice(678)]))
  }
  return {requests,fetcher}
}

test('Linode preserves account balance and a separate estimate and maps only issued USD invoice amounts', async () => {
  const page = await collectProviderPage('linode',credentials,asOf,undefined,api().fetcher)
  assert.deepEqual(page.observations.filter(point => point.currency).map(point =>
    [point.metricId,point.value,point.quality,point.currency,point.coverage]),[
    ['linode.account_balance','-1.25','actual','USD','account'],
    ['linode.current_invoice_estimate','0','estimated','USD','account'],
    ['linode.invoice_total','12.25','actual','USD','resource'],
    ['linode.invoice_subtotal','12.25','actual','USD','resource'],
    ['linode.invoice_tax','0','actual','USD','resource']
  ])
  const issued = page.observations.find(point => point.metricId === 'linode.invoice_total')!
  assert.equal(issued.resourceId,'invoice/678')
  assert.equal(issued.reportedDate,'2026-11-01')
  assert.equal(issued.providerUpdatedAt,'2026-11-01T00:01:01.000Z')
  assert.equal(issued.costEvidence?.billingAccountId,accountId.toLowerCase())
  const records = await mapCostRecords('linode','connection-1',page.observations)
  assert.equal(records.length,1)
  const record = records[0]!
  assert.deepEqual([record.sourceType,record.sourceRef,record.billingCurrency,record.billingPeriodStart,
    record.billingPeriodEnd,record.chargePeriodStart,record.chargePeriodEnd,record.billedCost,record.effectiveCost,
    record.listCost,record.contractedCost,record.focusInputVersion,record.scope,record.completeness],[
    'provider_api','https://techdocs.akamai.com/linode-api/reference/get-invoices','USD',null,null,null,null,
    '12.25',null,null,null,null,'resource','complete'
  ])
  assert.match(record.billingAccountKey ?? '',/^[a-f0-9]{64}$/)
  assert.ok(!JSON.stringify(page).includes('fixture@example.invalid'))
  assert.ok(!JSON.stringify(page).includes('Private invoice label'))
  assert.ok(!JSON.stringify(records).includes(accountId.toLowerCase()))
})

test('Linode keeps available invoice evidence when the account lookup fails and isolates independent token scopes', async () => {
  const denied = api(path => path === '/v4/account' ? Response.json({errors:[{reason:'restricted'}]},{status:403}) : undefined)
  const withoutIdentity = await collectProviderPage('linode',credentials,asOf,undefined,denied.fetcher)
  assert.equal(withoutIdentity.error,'unauthorized')
  assert.equal((await mapCostRecords('linode','same',withoutIdentity.observations))[0]?.billingAccountKey,null)

  const otherId = '1234ABCD-0000-4000-8000111122223333'
  const other = api(path => path === '/v4/account' ? {...account,euuid:otherId} : undefined)
  const [left,right] = await Promise.all([
    collectProviderPage('linode',credentials,asOf,undefined,api().fetcher),
    collectProviderPage('linode',credentials,asOf,undefined,other.fetcher)
  ])
  const [leftRecords,rightRecords] = await Promise.all([
    mapCostRecords('linode','same',left.observations),mapCostRecords('linode','same',right.observations)
  ])
  assert.ok(leftRecords[0]?.billingAccountKey && rightRecords[0]?.billingAccountKey)
  assert.notEqual(leftRecords[0]?.billingAccountKey,rightRecords[0]?.billingAccountKey)
})

test('Linode ignores a malformed account identifier without dropping an available account balance', async () => {
  const report = api(path => path === '/v4/account' ? {...account,euuid:account.email} : undefined)
  const page = await collectProviderPage('linode',credentials,asOf,undefined,report.fetcher)
  assert.ok(page.observations.some(point => point.metricId === 'linode.account_balance'))
  assert.equal((await mapCostRecords('linode','connection',page.observations))[0]?.billingAccountKey,null)
  assert.ok(!JSON.stringify(page).includes(account.email))
})

test('Linode follows and validates a complete paginated invoice list through its fifth page', async () => {
  const report = api((path,url) => {
    if (path !== '/v4/account/invoices') return undefined
    const page = Number(url.searchParams.get('page'))
    assert.equal(url.searchParams.get('page_size'),'100')
    return list(Array.from({length:100},(_,index) => invoice((page - 1) * 100 + index + 1)),page,5,500)
  })
  const result = await collectProviderPage('linode',credentials,asOf,undefined,report.fetcher)
  assert.equal(result.error,undefined)
  const invoices = result.observations.filter(point => point.metricId === 'linode.invoice_total')
  assert.equal(invoices.length,500)
  assert.equal(invoices.at(-1)?.resourceId,'invoice/500')
  assert.equal(report.requests.length,7)
  assert.deepEqual(report.requests.filter(path => path.startsWith('/v4/account/invoices')),[
    '/v4/account/invoices?page=1&page_size=100','/v4/account/invoices?page=2&page_size=100',
    '/v4/account/invoices?page=3&page_size=100','/v4/account/invoices?page=4&page_size=100',
    '/v4/account/invoices?page=5&page_size=100'
  ])
})

test('Linode does not publish invoice subsets when metadata shifts, IDs repeat, or the request budget is exceeded', async () => {
  const first = Array.from({length:100},(_,index) => invoice(index + 1))
  for (const [reason,page1,page2,expectedCalls] of [
    ['cap',list(first,1,6,501),list(),1],
    ['wrong page count',list(first,1,3,101),list(),1],
    ['short page',list(first.slice(0,99),1,2,101),list(),1],
    ['changed results',list(first,1,2,101),list([invoice(101),invoice(102)],2,2,102),2],
    ['duplicate ID',list(first,1,2,101),list([invoice(1)],2,2,101),2],
    ['wrong page',list(first,1,2,101),list([invoice(101)],1,2,101),2],
    ['fractional ID',list([invoice(1.5)]),list(),1],
    ['future invoice',list([invoice(1,'2026-11-30T12:00:01')]),list(),1],
    ['missing total',list([{...invoice(1),total:undefined}]),list(),1],
    ['missing metadata',{data:[],page:1,results:0},list(),1],
    ['wrong media',new Response('<html></html>',{headers:{'content-type':'text/html'}}),list(),1],
    ['partial HTTP',Response.json(list([invoice(1)]),{status:206}),list(),1]
  ] as const) {
    const report = api((path,url) => path === '/v4/account/invoices'
      ? url.searchParams.get('page') === '2' ? page2 : page1 : undefined)
    const result = await collectProviderPage('linode',credentials,asOf,undefined,report.fetcher)
    assert.equal(result.error,'invalid_response',reason)
    assert.deepEqual(result.sources?.find(source => source.id === '/v4/account/invoices'),
      {id:'/v4/account/invoices',status:'unavailable',error:'invalid_response'},reason)
    assert.equal(result.observations.filter(point => point.metricId.startsWith('linode.invoice_')).length,0,reason)
    assert.ok(result.observations.some(point => point.metricId === 'linode.account_balance'),reason)
    assert.equal(report.requests.filter(path => path.startsWith('/v4/account/invoices')).length,expectedCalls,reason)
    assert.ok(!result.refreshMetricIds?.includes('linode.invoice_total'),reason)
  }
})

test('Linode preserves explicit zeros and leaves missing account, invoice and transfer fields absent', async () => {
  const report = api(path => {
    if (path === '/v4/account') return {balance:0,euuid:accountId}
    if (path === '/v4/account/invoices') return list([{...invoice(1),total:0,subtotal:undefined,tax:undefined}])
    return {quota:null,used:0,region_transfers:null}
  })
  const result = await collectProviderPage('linode',credentials,asOf,undefined,report.fetcher)
  assert.equal(result.error,undefined)
  assert.deepEqual(result.observations.map(point => [point.metricId,point.value]),[
    ['linode.account_balance','0'],['linode.invoice_total','0'],['linode.monthly_transfer_used_gb','0']
  ])
  const empty = api(path => path === '/v4/account/invoices' ? list([],1,0) : {})
  const emptyResult = await collectProviderPage('linode',credentials,asOf,undefined,empty.fetcher)
  assert.deepEqual(emptyResult.observations,[])
  assert.equal(emptyResult.error,undefined)
  assert.ok(emptyResult.sources?.every(source => source.status === 'no_data'))
  assert.ok(emptyResult.refreshMetricIds?.includes('linode.invoice_total'))
})

test('Linode derives connection capabilities from the measurements actually returned', async () => {
  const report = api(path => {
    if (path === '/v4/account') return {balance_uninvoiced:0,euuid:accountId}
    if (path === '/v4/account/transfer') return {used:0}
    return undefined
  })
  const page = await collectProviderPage('linode',credentials,asOf,undefined,report.fetcher)
  const caps = discoverConnectionCapabilities('linode',page)
  assert.deepEqual([caps.billing,caps.balance,caps.usage,caps.quotas,caps.resources],[
    'supported','unknown','supported','unknown','unsupported'
  ])
})

test('Linode exposes reported transfer quantities in separate global and regional pools', async () => {
  const page = await collectProviderPage('linode',credentials,asOf,undefined,api().fetcher)
  const points = page.observations.filter(point => point.metricId.startsWith('linode.monthly_transfer_'))
  assert.deepEqual(points.map(point => [
    point.resourceId,point.coverage,point.metricId.split('_').at(-2),point.value,point.unit,
    point.currency,point.periodStart,point.periodEnd,point.resetAt
  ]),[
    ['account','account','used','3','units',undefined,undefined,undefined,undefined],
    ['account','account','quota','100','units',undefined,undefined,undefined,undefined],
    ['account','account','billable','0','units',undefined,undefined,undefined,undefined],
    ['transfer-pool/us-east','resource','used','0','units',undefined,undefined,undefined,undefined],
    ['transfer-pool/us-east','resource','quota','0','units',undefined,undefined,undefined,undefined],
    ['transfer-pool/us-east','resource','billable','0','units',undefined,undefined,undefined,undefined],
    ['transfer-pool/jp-tyo-3','resource','used','12','units',undefined,undefined,undefined,undefined],
    ['transfer-pool/jp-tyo-3','resource','quota','10','units',undefined,undefined,undefined,undefined],
    ['transfer-pool/jp-tyo-3','resource','billable','2','units',undefined,undefined,undefined,undefined]
  ])
  assert.equal(discoverConnectionCapabilities('linode',page).usage,'supported')
})

test('Linode isolates optional transfer permission without masking required authorization or false usage', async () => {
  const forbidden = Response.json({errors:[{reason:'permission'}]},{status:403})
  const report = api(path => path === '/v4/account/transfer' ? forbidden : undefined)
  const page = await collectProviderPage('linode',credentials,asOf,undefined,report.fetcher)
  assert.equal(page.error,undefined)
  assert.deepEqual(page.sources?.find(source => source.id === '/v4/account/transfer'),
    {id:'/v4/account/transfer',status:'unavailable',error:'unauthorized'})
  assert.equal(page.observations.some(point => point.metricId.startsWith('linode.monthly_transfer_')),false)
  assert.equal(page.refreshMetricIds?.includes('linode.monthly_transfer_used_gb'),false)
  const caps = discoverConnectionCapabilities('linode',page)
  assert.deepEqual([caps.billing,caps.balance,caps.usage,caps.quotas],[
    'supported','supported','permission_required','permission_required'
  ])
  const expired = api(() => Response.json({errors:[{reason:'expired'}]},{status:401}))
  await assert.rejects(collectProviderPage('linode',credentials,asOf,undefined,expired.fetcher),
    {code:'unauthorized',httpStatus:401})
})

test('Linode rejects malformed transfer pools without discarding invoice data', async () => {
  for (const region_transfers of [[{id:'same',used:1},{id:'same',used:2}],[{id:'one',used:-1}],[{id:'one',used:0.5}],{}]) {
    const report = api(path => path === '/v4/account/transfer' ? {...transfer,region_transfers} : undefined)
    const page = await collectProviderPage('linode',credentials,asOf,undefined,report.fetcher)
    assert.equal(page.error,'invalid_response')
    assert.equal(page.observations.some(point => point.metricId.startsWith('linode.monthly_transfer_')),false)
    assert.ok(page.observations.some(point => point.metricId === 'linode.invoice_total'))
  }
})

test('Linode uses response receipt to validate issuance after a delayed snapshot and keeps no dated replay', async () => {
  const receipt = '2026-12-01T00:01:01.000Z'
  const report = api(path => path === '/v4/account/invoices' ? list([invoice(1,'2026-12-01T01:01:01+01:00')]) : undefined)
  const page = await collectProviderPage('linode',credentials,asOf,undefined,report.fetcher,() => receipt)
  const issued = page.observations.find(point => point.metricId === 'linode.invoice_total')
  assert.deepEqual([issued?.periodStart,issued?.reportedDate,issued?.observedAt],[undefined,'2026-12-01',receipt])
  const requests = report.requests.length
  const history = await collectProviderHistory('linode',credentials,'2026-11-29',asOf,report.fetcher)
  assert.equal(providerHistoryCadence('linode'),undefined)
  assert.deepEqual(history.observations,[])
  assert.equal(report.requests.length,requests)
})

test('Linode propagates the provider retry time when an invoice page is rate-limited', async () => {
  const reset = Math.ceil(Date.now()/1_000) + 300
  const first = Array.from({length:100},(_,index) => invoice(index + 1))
  const report = api((path,url) => path === '/v4/account/invoices'
    ? url.searchParams.get('page') === '2'
      ? Response.json({errors:[{reason:'rate limit'}]},{status:429,headers:{'X-RateLimit-Reset':String(reset)}})
      : list(first,1,2,101)
    : undefined)
  const result = await collectProviderPage('linode',credentials,asOf,undefined,report.fetcher)
  assert.equal(result.error,'rate_limited')
  assert.equal(result.retryAt,reset * 1_000)
  assert.ok(result.observations.some(point => point.metricId === 'linode.account_balance'))
  assert.ok(!result.observations.some(point => point.metricId === 'linode.invoice_total'))
})
