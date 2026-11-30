import assert from 'node:assert/strict'
import {test} from 'node:test'
import {collectAivenBilling} from '../aiven/adapter.ts'
import {findProvider} from '../src/catalog.ts'
import {syncProviderPage} from '../src/index.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'

const credentials = {organizationId:'org-test',apiKey:'fixture-token'}
const now = '2026-11-30T08:30:00.000Z'
const oct = {begin_time:'2026-10-01T00:00:00Z',end_time:'2026-11-01T00:00:00Z'}
const base = '/v1/organization/org-test/'
const invoice = (id: string, extra: Record<string,unknown> = {}) => ({
  organization_id:'org-test',billing_group_id:'group-' + id,invoice_number:id,state:'paid',currency:'EUR',
  invoice_period:oct,total:'10.100000000000000001',download_only:false,...extra
})
const group = (id: string, method = 'aws_subscription') => ({
  billing_group_id:id,organization_id:'org-test',payment_method:{payment_method_type:method}
})
function fee(id: string, month: string, amount = '3.50') {
  const begin = month + '-01T00:00:00Z'
  const end = month === '2026-11' ? '2026-12-01T00:00:00Z' : '2026-11-01T00:00:00Z'
  return {billing_group_id:id,period_begin:begin,period_end:end,total_charges_usd:amount,
    project_charges:[{project_name:'postgres-project',total_project_charges_usd:amount,
      service_charges:[{service_name:'pg-main',item_price_usd:amount,unit_price_usd:'8',units:2}]}],non_project_charges:[]}
}
function collect(handler: (path:string,url:URL) => unknown, date?: string, budget?: number) {
  const manifest = findProvider('aiven')!
  return collectAivenBilling(budget ? {...manifest,jobs:[{...manifest.jobs[0]!,maxRequests:budget}]} : manifest,
    credentials,now,async (input,init) => {
      const request = new Request(input,init)
      assert.equal(request.method,'GET')
      assert.equal(request.headers.get('authorization'),'aivenv1 fixture-token')
      const url = new URL(request.url)
      assert.equal(url.origin,'https://api.aiven.io')
      assert.ok(url.pathname.startsWith(base))
      const payload = handler(url.pathname.slice(base.length),url)
      return payload instanceof Response ? payload : Response.json(payload)
    },date)
}

test('Aiven combines actual invoices by original period and currency, and follows organization billing groups for marketplace charges',async () => {
  const page = await collect((path,url) => {
    if (path === 'invoices') {
      assert.equal(url.searchParams.get('starting_date'),'2026-10-01')
      assert.equal(url.searchParams.get('ending_date'),'2026-10-31')
      return {invoices:[invoice('1'),invoice('2',{total:'0.000000000000000002'}),invoice('3',{currency:'JPY',total:'250',download_only:true}),
        invoice('4',{state:'estimate',total:'999'}),invoice('5',{state:'partner_metering',total:'500'}),invoice('6',{invoice_period:{begin_time:'2026-09-01T00:00:00Z',end_time:oct.begin_time}})]}
    }
    if (path === 'billing-groups') return url.searchParams.has('cursor')
      ? {billing_groups:[group('b','credit_card')]} : {billing_groups:[group('a')],next:'c+/='}
    if (path.endsWith('fee-breakdown')) {
      assert.equal(url.searchParams.get('since'),'2026-11-01')
      return fee(path.split('/')[1]!,'2026-11',path.includes('/a/') ? '10.250000000000000001' : '5.75')
    }
    if (path === 'invoice/1/lines' || path === 'invoice/2/lines') return {lines:[
      {project_id:'project-1',service_id:'service-1',currency:'EUR',total:'1.5'},
      {project_id:'project-1',currency:'EUR',total:'-0.25'},
      {total:'0.3'}
    ]}
    assert.fail(path)
  })
  assert.equal(page.error,undefined)
  const values = (key:string) => page.observations.filter(p => p.metricId === 'aiven.' + key)
  assert.deepEqual(values('invoice_total').map(p => [p.currency,p.value,p.costEvidence?.billedCost,p.coverage]),[
    ['EUR','10.100000000000000003','10.100000000000000003','account'],['JPY','250','250','account']])
  assert.equal(values('invoice_project_cost')[0]?.value,'2.5')
  assert.equal(values('invoice_service_cost')[0]?.value,'3')
  for (const key of ['marketplace_cost','marketplace_project_cost','marketplace_service_cost']) {
    const [point] = values(key)
    assert.equal(point?.value,'16.000000000000000001')
    assert.equal(point?.currency,'USD')
    assert.equal(point?.costEvidence?.billedCost,undefined)
    assert.equal(point?.periodEnd,'2026-12-01T00:00:00.000Z')
  }
})

test('Aiven history reads one closed UTC month, rejects future days and keeps non-month-end dates request-free',async () => {
  const noRequest = () => assert.fail('unexpected call')
  assert.deepEqual((await collect(noRequest,'2026-10-15')).observations,[])
  await assert.rejects(collect(noRequest,'2026-12-31'),{code:'invalid_timestamp'})
  const page = await collect((path,url) => {
    if (path === 'billing-groups') return {billing_groups:[group('a')]}
    if (path === 'invoices') return {invoices:[]}
    assert.equal(url.searchParams.get('since'),'2026-10-01')
    return fee('a','2026-10')
  },'2026-10-31')
  assert.ok(page.observations.length > 0)
  assert.ok(page.observations.every(p => p.observedAt === now && p.periodStart === '2026-10-01T00:00:00.000Z'))
  const old = await collect(path => { assert.equal(path,'invoices'); return {invoices:[]} },'2024-09-30')
  assert.deepEqual(old.observations,[])
})

test('Aiven withholds a marketplace total on incomplete pagination, wrong billing scope or invalid period',async () => {
  for (const cause of ['repeat','budget','crossGroup','crossOrg','period']) {
    const page = await collect(path => {
      if (path === 'invoices') return {invoices:[invoice('1',{download_only:true})]}
      if (path === 'billing-groups') {
        if (cause === 'repeat') return {billing_groups:[group('a')],next:'same'}
        if (cause === 'crossOrg') return {billing_groups:[{...group('a'),organization_id:'someone-else'}]}
        return {billing_groups:[group('a'),group('b')]}
      }
      const id = path.split('/')[1]!
      return fee(cause === 'crossGroup' ? 'wrong' : id,cause === 'period' ? '2026-10' : '2026-11')
    },undefined,cause === 'budget' ? 3 : 16)
    assert.ok(page.error,cause)
    assert.deepEqual(page.observations.map(p => p.metricId),['aiven.invoice_total'],cause)
  }
})

test('Aiven leaves unsupported marketplace billing empty and never synthesizes a zero invoice',async () => {
  const page = await collect(path => {
    if (path === 'invoices') return {invoices:[]}
    if (path === 'billing-groups') return {billing_groups:[group('a','credit_card')]}
    return {...fee('a','2026-11','0'),project_charges:[]}
  })
  assert.equal(page.error,undefined)
  assert.equal(page.observations.length,0)
})

test('Aiven publishes no incomplete invoice or marketplace decomposition when a detail request fails',async () => {
  const page = await collect(path => {
    if (path === 'invoices') return {invoices:[invoice('1'),invoice('2')]}
    if (path === 'billing-groups') return {billing_groups:[]}
    if (path === 'invoice/1/lines') return {lines:[{project_id:'sample',total:'5'}]}
    return new Response('',{status:429,headers:{'retry-after':'60'}})
  })
  assert.equal(page.error,'rate_limited')
  assert.ok(page.retryAt)
  assert.deepEqual(page.observations.map(p => p.metricId),['aiven.invoice_total'])
})

test('Aiven rejects duplicate invoices, cross-organization invoices and a failed sign-in without publishing a zero balance',async () => {
  for (const invoices of [[invoice('duplicate'),invoice('duplicate')],[invoice('1',{organization_id:'another-organization'})]]) {
    await assert.rejects(collect(path => path === 'invoices' ? {invoices} : {billing_groups:[]}),{code:'invalid_response'})
  }
  await assert.rejects(collect(() => new Response('',{status:403})),{code:'unauthorized'})
})

test('Aiven preserves original non-calendar invoice periods and explicit zero marketplace charges',async () => {
  const page = await collect(path => {
    if (path === 'invoices') return {invoices:[invoice('1',{invoice_period:{begin_time:'2026-10-12T20:00:00Z',end_time:'2026-10-18T22:40:00Z'},download_only:true})]}
    if (path === 'billing-groups') return {billing_groups:[group('a')]}
    return {...fee('a','2026-11','0'),project_charges:[]}
  })
  const [invoiced,marketplace] = page.observations
  assert.equal(invoiced?.periodStart,'2026-10-12T20:00:00.000Z')
  assert.equal(invoiced?.periodEnd,'2026-10-18T22:40:00.000Z')
  assert.equal(marketplace?.value,'0')
  assert.equal(marketplace?.costEvidence?.billedCost,undefined)
})

test('Aiven rejects HTTP 206 invoice fragments before creating an organization total',async () => {
  await assert.rejects(collect(path => path === 'invoices'
    ? Response.json({invoices:[invoice('1',{download_only:true})]},{status:206})
    : {billing_groups:[]}),{code:'invalid_response'})
})

test('Aiven does not attribute an incomplete invoice period if a matching invoice only supports downloads',async () => {
  const calls:string[] = []
  const page = await collect(path => {
    calls.push(path)
    if (path === 'invoices') return {invoices:[invoice('1'),invoice('2',{download_only:true}),invoice('3',{currency:'JPY',total:'0'})]}
    if (path === 'billing-groups') return {billing_groups:[]}
    return {lines:[{project_id:'app',service_id:'db',total:'0'}]}
  })
  assert.deepEqual(calls,['invoices','billing-groups','invoice/3/lines'])
  assert.deepEqual(page.observations.filter(p => p.coverage === 'resource').map(p => [p.currency,p.value]),[['JPY','0'],['JPY','0']])
  assert.equal(page.observations.find(p => p.currency === 'EUR')?.value,'20.200000000000000002')
})

test('Aiven rejects missing invoice totals, missing currency and new invoice states without a partial billed total',async () => {
  for (const incomplete of [{total:null},{currency:null},{state:'new_provider_state'}]) {
    await assert.rejects(collect(path => path === 'invoices'
      ? {invoices:[invoice('complete',{download_only:true}),invoice('unknown',incomplete)]}
      : {billing_groups:[]}),{code:'invalid_response'})
  }
})

test('Aiven rejects an incomplete marketplace report and never adds marketplace spend to issued invoices',async () => {
  for (const missing of ['group','project','service','other','duplicate']) {
    const page = await collect(path => {
      if (path === 'invoices') return {invoices:[invoice('1',{download_only:true})]}
      if (path === 'billing-groups') return {billing_groups:[group('a')]}
      const report = fee('a','2026-11')
      if (missing === 'group') return {...report,total_charges_usd:'700'}
      if (missing === 'project') return {...report,project_charges:[{...report.project_charges[0],total_project_charges_usd:'15'}]}
      if (missing === 'other') return {...report,non_project_charges:[{}]}
      if (missing === 'duplicate') return {...report,total_charges_usd:'7',project_charges:[...report.project_charges,...report.project_charges]}
      return {...report,project_charges:[{...report.project_charges[0],service_charges:[{service_name:null}]}]}
    })
    assert.equal(page.error,'invalid_response',missing)
    assert.deepEqual(page.observations.map(p => p.metricId),['aiven.invoice_total'],missing)
    assert.equal(page.refreshMetricIds?.includes('aiven.marketplace_cost'),false,missing)
  }
})

test('Aiven stops outstanding source reads after throttling with or without a retry deadline',async () => {
  for (const headers of [new Headers(),new Headers({'retry-after':'120'})]) {
    const calls:string[] = []
    const page = await collect(path => {
      calls.push(path)
      if (path === 'invoices') return {invoices:[invoice('1')]}
      if (path === 'billing-groups') return new Response(null,{status:429,headers})
      return {lines:[]}
    })
    assert.deepEqual(calls,['invoices','billing-groups'])
    assert.equal(page.error,'rate_limited')
    assert.equal(Boolean(page.retryAt),headers.has('retry-after'))
    assert.deepEqual(page.refreshMetricIds,['aiven.invoice_total'])
  }
})

test('Aiven keeps a temporary source failure eligible for retry after an independent permission denial',async () => {
  await assert.rejects(collect(path => {
    if (path === 'invoices') return new Response(null,{status:403})
    assert.equal(path,'billing-groups')
    return new Response(null,{status:503})
  }),{code:'upstream_error'})
})

test('Aiven public history and normalized records preserve two actual invoice periods, native currency and marketplace-only metering',async () => {
  const observedAt = '2024-12-01T10:00:00.000Z'
  const period = {begin_time:'2024-11-01T09:00:00+09:00',end_time:'2024-12-01T09:00:00+09:00'}
  const page = await syncProviderPage('aiven',credentials,{kind:'history',date:'2024-11-30',observedAt},async input => {
    const url = new URL(String(input))
    const path = url.pathname.slice(base.length)
    if (path === 'invoices') return Response.json({invoices:[
      invoice('one',{invoice_period:period,total:'12.000000000000000001',total_usd:'100'}),
      invoice('two',{invoice_period:{...period,end_time:'2024-11-18T12:00:00Z'},total:'-0.4'}),
      invoice('three',{invoice_period:period,total:'0',currency:'JPY',download_only:true}),
      invoice('estimate',{state:'estimate',total:'9999'})]})
    if (path === 'billing-groups') return Response.json({billing_groups:[group('a','bank_transfer')]})
    if (path.endsWith('/lines')) return Response.json({lines:[{project_id:'app',service_id:'db',total:'1.50'}]})
    assert.equal(url.searchParams.get('since'),'2024-11-01')
    return Response.json({billing_group_id:'a',period_begin:period.begin_time,period_end:period.end_time,total_charges_usd:'8.50',
      non_project_charges:[{item_price_usd:'2.25'}],
      project_charges:[{project_name:'app',total_project_charges_usd:'6.25',service_charges:[
        {service_name:'db',item_price_usd:'6.50',units:5,unit_price_usd:'9'},
        {service_name:null,item_price_usd:'-0.25'}
      ]}]})
  })
  const records = await mapCostRecords('aiven','fixture',page.observations)
  assert.equal(page.error,undefined)
  assert.equal(new Set(records.map(r => r.sourceRecordKey)).size,4)
  assert.deepEqual(records.map(r => [r.billingCurrency,r.billedCost,r.reportedCost]),[
    ['EUR','12.000000000000000001',null],['EUR','-0.4',null],['JPY','0',null],['USD',null,'8.5']])
  assert.deepEqual(records.map(r => r.billingPeriodEnd),[
    '2024-12-01T00:00:00.000Z','2024-11-18T12:00:00.000Z','2024-12-01T00:00:00.000Z','2024-12-01T00:00:00.000Z'])
  assert.ok(records.every(r => r.observedAt === observedAt && r.billingPeriodStart === '2024-11-01T00:00:00.000Z' &&
    r.scope === 'account' && r.resourceId === null && r.sourceType === 'provider_api' && r.focusInputVersion === null &&
    r.effectiveCost === null && r.listCost === null && r.contractedCost === null))
  assert.deepEqual(page.observations.filter(p => p.metricId.includes('marketplace_') && p.coverage === 'resource').map(p => [p.resourceId,p.value]).sort(),[
    ['project/app','6.25'],['service/app/db','6.5']])
})

test('Aiven requests the inclusive calendar dates of a leap February and validates credentials before any read',async () => {
  const dates:string[] = []
  const page = await syncProviderPage('aiven',credentials,{kind:'history',date:'2024-02-29',observedAt:now},async input => {
    const url = new URL(String(input))
    dates.push(url.pathname + url.search)
    return Response.json({invoices:[]})
  })
  assert.deepEqual(dates,[base + 'invoices?starting_date=2024-02-01&ending_date=2024-02-29'])
  assert.equal(page.observations.length,0)
  for (const organizationId of [' ../','org/other','org?access=other']) {
    await assert.rejects(syncProviderPage('aiven',{...credentials,organizationId},{kind:'snapshot',observedAt:now},
      async () => assert.fail('unexpected network call')),{code:'invalid_credentials'})
  }
})

test('Aiven rejects an unexpected continuation on an invoice or fee report',async () => {
  await assert.rejects(collect(path => path === 'invoices'
    ? {invoices:[invoice('1',{download_only:true})],next:'more'} : {billing_groups:[]}),{code:'invalid_response'})
  const page = await collect(path => {
    if (path === 'invoices') return {invoices:[invoice('1')]}
    if (path === 'billing-groups') return {billing_groups:[group('a')]}
    if (path.endsWith('/lines')) return {lines:[{project_id:'p',total:'1'}],next:'more'}
    return {...fee('a','2026-11'),next:'more'}
  })
  assert.equal(page.error,'invalid_response')
  assert.deepEqual(page.observations.map(p => p.metricId),['aiven.invoice_total'])
})
