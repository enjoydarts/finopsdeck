import assert from 'node:assert/strict'
import test from 'node:test'
import {findProvider, providerHistoryCadence, syncProviderPage} from '../src/index.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'

const organizationUuid = '497f6eca-6276-4993-bfeb-53cbbbba6f08'
const credentials = {organizationUuid,region:'eu',apiKey:'phx_fixture'}
const now = '2026-11-30T09:30:00.000Z'
const date = '2026-11-27'
const origin = 'https://eu.posthog.com'
const path = '/api/organizations/' + organizationUuid + '/billing/'
const manifest = findProvider('posthog')!
const withdrawal = (id: string, billingAccountId = 'eu/' + organizationUuid) => ({
  metricId:'posthog.invoice_total',resourceId:'invoice/' + id,observedAt:now,billingAccountId
})
const snapshot = {kind:'snapshot',observedAt:now} as const
const history = {kind:'history',observedAt:now,date} as const
const invoice = {
  id:'in_paid',number:'PH-42', status:'paid', currency:'eur', subtotal:'9999999999999999.70', total:'9999999999999999.81',
  amount_due:'8.25', amount_paid:'8.25', period_start:'2026-10-01T00:00:00Z', period_end:'2026-11-01T00:00:00Z',
  created:'2026-11-02T00:15:00+01:00',due_date:null
}
const spend = {
  billing_period:{current_period_start:'2026-11-01T00:00:00Z',current_period_end:'2026-12-01T00:00:00Z',interval:'month'},
  usage_reported_through:'2026-11-28',current_total_amount_usd:'42.70',current_total_amount_usd_after_discount:'37.60',products:[]
}
function series(date: string, breakdown?: string, value = 2.5) {
  return {id:12,label:breakdown ? 'Project ' + breakdown : 'Total',data:[value],dates:[date],
    breakdown_type:breakdown === undefined ? null : 'team',breakdown_value:breakdown ?? null}
}
function usageSeries(date: string, project?: string, value = 0) {
  const meter = 'event_count_in_period'
  return {id:12,label:'Events',data:[value],dates:[date],breakdown_type:project ? 'multiple' : 'type',
    breakdown_value:project ? [meter,project] : meter}
}
function api(request: (route:string,url:URL) => Response) {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    assert.ok(manifest.allowedOrigins.includes(url.origin))
    assert.ok(url.pathname.startsWith(path))
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer phx_fixture')
    return request(url.pathname.slice(path.length),url)
  }
}

const emptyUsage = {billing_period:null,usage_reported_through:null,usage_summary:[],products:[]}
function billingSnapshotApi(request: (route:string,url:URL) => Response) {
  return api((route,url) => {
    if (route === 'usage/') return Response.json(emptyUsage)
    if (route === 'products/') return Response.json({results:[]})
    return request(route,url)
  })
}

const nativeUsage = {billing_period:spend.billing_period,usage_reported_through:'2026-11-28',
  usage_summary:[{usage_key:'events',usage:0,limit:1000}],
  products:[{kind:'product',key:'product_analytics',usage_key:'events',current_usage:200,usage_limit:1000,addons:[]}]}
const nativeCatalog = {results:[{kind:'product',key:'product_analytics',usage_key:'events',
  name:'Product Analytics',unit:'event',addons:[]}]}

test('PostHog requests native usage and catalog only from the organization snapshot', async () => {
  const routes: string[] = []
  const result = await syncProviderPage('posthog',credentials,snapshot,api((route,url) => {
    routes.push(route)
    if (route === 'spend/') return Response.json(spend)
    if (route === 'usage/' || route === 'products/') {
      assert.equal(url.search,'')
      return Response.json(route === 'usage/' ? nativeUsage : nativeCatalog)
    }
    return Response.json({count:0,results:[],next:null})
  }))
  assert.equal(routes.length,8)
  assert.equal(result.withdrawnCosts,undefined)
  assert.equal(result.error,undefined)
  assert.equal(result.nextCursor,undefined)
  assert.deepEqual(result.sources?.at(-1),{id:'native_usage',status:'available'})
  const native = result.observations.filter(point => point.metricId.startsWith('posthog.native_'))
  assert.deepEqual(native.map(point => [point.metricId,point.resourceId,point.value,point.unit,point.reportedDate]),[
    ['posthog.native_product_usage','product/product_analytics','0','count','2026-11-28'],
    ['posthog.native_product_usage_limit','product/product_analytics','1000','count','2026-11-28']
  ])
  assert.deepEqual(await mapCostRecords('posthog','fixture',native),[])
})

test('PostHog caps snapshot partitions while finishing both billing inventories and native usage', async () => {
  const reads: string[] = []
  const fetcher = api((route,url) => {
    reads.push(route)
    if (route === 'usage/') return Response.json(nativeUsage)
    if (route === 'products/') return Response.json(nativeCatalog)
    if (route === 'spend/') return Response.json(spend)
    if (route !== 'invoices/' && !url.searchParams.has('breakdowns')) return Response.json({count:0,results:[],next:null})
    const invoices = route === 'invoices/'
    const index = Number(url.searchParams.get('cursor') ?? '1')
    const next = new URL(url)
    next.searchParams.set('cursor',String(index + 1))
    return Response.json({count:8,next:index < (invoices ? 4 : 8) ? next : null,
      results:[invoices ? (index === 4 ? {id:'in_void',status:'void'} : {...invoice,id:'invoice_' + index})
        : series('2026-11-29',String(index))]})
  })
  const first = await syncProviderPage('posthog',credentials,snapshot,fetcher)
  assert.equal(first.error,undefined)
  assert.equal(reads.length,16)
  assert.ok(first.nextCursor)
  assert.equal(first.observations.filter(point => point.metricId === 'posthog.invoice_total').length,3)
  assert.deepEqual(first.withdrawnCosts,[withdrawal('in_void')])
  assert.equal(first.observations.filter(point => point.metricId === 'posthog.daily_project_spend').length,8)
  assert.ok(first.refreshMetricIds?.includes('posthog.invoice_total'))
  assert.ok(!first.refreshMetricIds?.includes('posthog.native_product_usage'))
  const second = await syncProviderPage('posthog',credentials,{...snapshot,cursor:first.nextCursor},fetcher)
  assert.deepEqual(reads.slice(16),['usage/','products/'])
  assert.equal(second.nextCursor,undefined)
  assert.deepEqual(second.refreshMetricIds,['posthog.native_product_usage','posthog.native_product_usage_limit'])
  assert.equal(second.observations.length,2)
  assert.equal(second.withdrawnCosts,undefined)
  await assert.rejects(syncProviderPage('posthog',credentials,{...snapshot,cursor:'unrecognized'},async () => assert.fail()),
    {code:'unsupported_cursor'})
})

test('PostHog keeps monetary observations and confirmed voids while native usage is unavailable', async () => {
  const deadline = 'Tue, 01 Dec 2026 00:00:00 GMT'
  const page = await syncProviderPage('posthog',credentials,snapshot,api(route => {
    if (route === 'spend/') return Response.json(spend)
    if (route === 'usage/') return new Response(null,{status:429,headers:{'Retry-After':deadline}})
    if (route === 'invoices/') return Response.json({next:null,results:[{id:'in_void',status:'void'}]})
    assert.notEqual(route,'products/')
    return Response.json({count:0,results:[],next:null})
  }))
  assert.equal(page.error,'rate_limited')
  assert.equal(page.retryAt,Date.parse(deadline))
  assert.ok(page.observations.some(point => point.metricId === 'posthog.current_period_spend'))
  assert.deepEqual(page.withdrawnCosts,[withdrawal('in_void')])
  assert.ok(!page.refreshMetricIds?.includes('posthog.native_product_usage'))
  assert.deepEqual(page.sources?.at(-1),{id:'native_usage',status:'unavailable',error:'rate_limited'})
})

test('PostHog preserves issued invoice currency and date, current spend, and explicit caps', async () => {
  const page = await syncProviderPage('posthog',credentials,snapshot,billingSnapshotApi((route,url) => {
    assert.equal(url.origin,origin)
    if (route === 'invoices/') {
      if (url.searchParams.has('cursor')) {
        assert.deepEqual([...url.searchParams], [['limit','100'],['cursor','p+/=?&junk']])
        return Response.json({next:null,previous:null,results:[
          {...invoice,id:'in_void',status:'void',currency:'gbp',period_start:'2026-11-01T00:00:00Z',
            period_end:'2026-12-01T00:00:00Z'},
          {id:'in_sparse_void',status:'void'},
          {...invoice,id:'in_void_no_period',status:'void',period_start:null},
          {...invoice,id:'in_open',number:null,status:'open',currency:'usd',total:'12.33',amount_due:'12.33',amount_paid:'0',created:null},
          {...invoice,id:'in_zero',status:'open',total:'0',amount_due:'0',amount_paid:'0'},
          {...invoice,id:'in_uncollectible',status:'uncollectible',total:'5',amount_due:'5',amount_paid:'0'}
        ]})
      }
      const next = new URL(url)
      next.searchParams.set('cursor','p+/=?&junk')
      return Response.json({next,previous:null,results:[invoice]})
    }
    if (route === 'spend/') return Response.json(spend)
    if (route === 'limits/') return Response.json({results:[
      {key:'events',limit_usd:0,next_period_limit_usd:100,spend_usd:'0',reached:true},
      {key:'recordings',limit_usd:null,next_period_limit_usd:null,spend_usd:'3.50',reached:false}
    ]})
    if (route === 'projects/') return Response.json({count:1,next:null,previous:null,results:[{id:12,name:'Production',deleted:false}]})
    assert.equal(route,'spend/timeseries/')
    assert.equal(url.searchParams.get('start_date'),'2026-11-29')
    return Response.json({count:1,next:null,previous:null,results:[series('2026-11-29',url.searchParams.has('breakdowns') ? '12' : undefined)]})
  }))
  assert.equal(page.error,undefined)
  assert.deepEqual(page.refreshMetricIds,[
    'posthog.invoice_total','posthog.invoice_amount_due','posthog.invoice_amount_paid',
    'posthog.current_period_spend','posthog.current_period_spend_after_discount',
    'posthog.product_spend','posthog.product_spend_limit','posthog.product_next_period_spend_limit',
    'posthog.daily_spend','posthog.daily_project_spend','posthog.native_product_usage','posthog.native_product_usage_limit'
  ])
  const metric = (name: string, resourceId?: string) => page.observations.find(point =>
    point.metricId === 'posthog.' + name && (!resourceId || point.resourceId === resourceId))
  assert.equal(metric('invoice_total','invoice/in_paid')?.value,'9999999999999999.81')
  assert.equal(metric('invoice_total','invoice/in_paid')?.currency,'EUR')
  assert.equal(metric('invoice_total','invoice/in_paid')?.reportedDate,'2026-11-01')
  assert.equal(metric('invoice_total','invoice/in_paid')?.periodEnd,'2026-11-01T00:00:00.000Z')
  assert.equal(metric('invoice_total','invoice/in_paid')?.costEvidence?.billedCost,'9999999999999999.81')
  assert.equal(metric('invoice_amount_due','invoice/in_paid')?.value,'8.25')
  assert.equal(metric('invoice_amount_paid','invoice/in_paid')?.value,'8.25')
  assert.equal(metric('invoice_amount_paid','invoice/in_open')?.value,'0')
  assert.equal(metric('invoice_total','invoice/in_paid')?.costEvidence?.billingAccountId,'eu/' + organizationUuid)
  assert.deepEqual(page.withdrawnCosts,[withdrawal('in_void'),withdrawal('in_sparse_void'),withdrawal('in_void_no_period')])
  const voidIds = new Set(page.withdrawnCosts?.map(cost => cost.resourceId))
  assert.ok(page.observations.every(point => !voidIds.has(point.resourceId)))
  assert.ok(page.resources?.every(resource => !voidIds.has(resource.id)))
  assert.equal(page.costObservations,undefined)
  for (const amount of ['invoice_total','invoice_amount_due','invoice_amount_paid']) {
    assert.equal(metric(amount,'invoice/in_zero')?.value,'0')
  }
  assert.equal(metric('invoice_total','invoice/in_uncollectible')?.value,'5')
  assert.equal(metric('current_period_spend')?.value,'42.7')
  assert.equal(metric('current_period_spend_after_discount')?.value,'37.6')
  assert.equal(metric('current_period_spend_after_discount')?.reportedDate,'2026-11-28')
  assert.equal(metric('product_spend_limit','product/events')?.value,'0')
  assert.equal(metric('product_spend_limit','product/events')?.periodStart,'2026-11-01T00:00:00.000Z')
  assert.equal(metric('product_spend_limit','product/events')?.periodEnd,'2026-12-01T00:00:00.000Z')
  assert.equal(metric('product_spend_limit','product/events')?.reportedDate,undefined)
  assert.equal(metric('product_spend','product/events')?.periodStart,metric('product_spend_limit','product/events')?.periodStart)
  assert.equal(metric('product_spend','product/events')?.periodEnd,metric('product_spend_limit','product/events')?.periodEnd)
  assert.equal(metric('product_spend','product/events')?.currency,metric('product_spend_limit','product/events')?.currency)
  assert.equal(metric('product_next_period_spend_limit','product/events')?.value,'100')
  assert.equal(metric('product_next_period_spend_limit','product/events')?.periodStart,undefined)
  assert.equal(metric('product_spend_limit','product/recordings'),undefined)
  assert.equal(metric('daily_project_spend','project/12')?.value,'2.5')
  assert.ok(page.resources?.some(resource => resource.id === 'project/12' && resource.name === 'Production'))
  const records = await mapCostRecords('posthog','test',page.observations)
  assert.deepEqual(records.map(r => [r.metricId,r.resourceId,r.billedCost,r.reportedCost]),[
    ['posthog.invoice_total','invoice/in_paid','9999999999999999.81',null],
    ['posthog.invoice_total','invoice/in_open','12.33',null],
    ['posthog.invoice_total','invoice/in_zero','0',null],
    ['posthog.invoice_total','invoice/in_uncollectible','5',null],
    ['posthog.current_period_spend',null,null,'42.7'],['posthog.daily_spend',null,null,'2.5']
  ])
  assert.ok(records.every(r => r.focusInputVersion === null && r.effectiveCost === null && r.billingAccountKey === records[0]?.billingAccountKey))
})

test('PostHog reads only the requested historical UTC day and retains real project IDs', async () => {
  assert.equal(providerHistoryCadence('posthog'),'day')
  const reads: string[] = []
  const page = await syncProviderPage('posthog',{...credentials,region:'us'},history,api((route,url) => {
    assert.equal(url.origin,'https://us.posthog.com')
    reads.push(route)
    if (route === 'spend/') return Response.json(spend)
    assert.equal(url.searchParams.get('start_date'),date)
    assert.equal(url.searchParams.get('end_date'),date)
    assert.equal(url.searchParams.get('interval'),'day')
    if (route === 'usage/timeseries/') {
      const by = url.searchParams.get('breakdowns')
      assert.ok(!url.searchParams.has('team_ids') && !url.searchParams.has('top_projects'))
      if (by === '["type"]') return Response.json({count:1,next:null,results:[usageSeries(date)]})
      assert.equal(by,'["type","team"]')
      assert.equal(url.searchParams.get('limit'),'200')
      if (url.searchParams.has('cursor')) return Response.json({count:2,next:null,results:[usageSeries(date,'17',10)]})
      const next = new URL(url)
      next.searchParams.set('cursor','opaque+/=?')
      next.searchParams.set('team_ids','[99]')
      return Response.json({count:2,next,results:[usageSeries(date,'12',6)]})
    }
    assert.equal(route,'spend/timeseries/')
    if (!url.searchParams.has('breakdowns')) return Response.json({
      count:1,next:null,previous:null,results:[series(date,undefined,14.8)]
    })
    assert.equal(url.searchParams.get('breakdowns'),'["team"]')
    return Response.json({count:2,next:null,previous:null,results:[series(date,'12'),series(date,'17',12.3)]})
  }))
  assert.deepEqual(reads.sort(),['spend/','spend/timeseries/','spend/timeseries/','usage/timeseries/','usage/timeseries/','usage/timeseries/'])
  assert.equal(page.withdrawnCosts,undefined)
  assert.equal(page.refreshMetricIds,undefined)
  assert.equal(page.observations[0]?.costEvidence?.billingAccountId,'us/' + organizationUuid)
  assert.deepEqual(page.observations.map(p => [p.metricId,p.resourceId,p.value,p.reportedDate,p.periodEnd,p.currency,p.observedAt]),[
    ['posthog.daily_spend','organization/' + organizationUuid,'14.8',date,'2026-11-28T00:00:00.000Z','USD',now],
    ['posthog.daily_project_spend','project/12','2.5',date,'2026-11-28T00:00:00.000Z','USD',now],
    ['posthog.daily_project_spend','project/17','12.3',date,'2026-11-28T00:00:00.000Z','USD',now],
    ['posthog.daily_usage_event_count_in_period','product/product_analytics','0',date,'2026-11-28T00:00:00.000Z',undefined,now],
    ['posthog.daily_usage_event_count_in_period','project/12','6',date,'2026-11-28T00:00:00.000Z',undefined,now],
    ['posthog.daily_usage_event_count_in_period','project/17','10',date,'2026-11-28T00:00:00.000Z',undefined,now]
  ])
  assert.deepEqual((await mapCostRecords('posthog','fixture',page.observations)).map(record => record.metricId),['posthog.daily_spend'])
})

test('PostHog never presents a project-scoped result as an organization total', async () => {
  const page = await syncProviderPage('posthog',credentials,history,api((route,url) => {
    if (route === 'spend/') return new Response(null,{status:403})
    assert.equal(route,'spend/timeseries/')
    assert.ok(url.searchParams.has('breakdowns'))
    return Response.json({count:1,next:null,previous:null,results:[series(date,'12')]})
  }))
  assert.deepEqual(page.observations.map(p => p.metricId),['posthog.daily_project_spend'])
  assert.equal(page.error,'unauthorized')
  assert.deepEqual(page.sources?.filter(source => source.id.endsWith('_usage')), [
    {id:'daily_usage',status:'unavailable',error:'unauthorized'},
    {id:'project_usage',status:'unavailable',error:'unauthorized'}
  ])
})

test('PostHog project usage respects the history budget without replacing cost or organization usage', async () => {
  for (const finalCount of [5,6]) {
    const reads: string[] = []
    const page = await syncProviderPage('posthog',credentials,history,api((route,url) => {
      reads.push(route)
      if (route === 'spend/') return Response.json(spend)
      if (url.searchParams.get('breakdowns') === '["type"]') return Response.json({count:1,next:null,results:[usageSeries(date)]})
      if (!url.searchParams.has('breakdowns')) return Response.json({count:1,next:null,results:[series(date)]})
      const usage = route === 'usage/timeseries/'
      const count = usage ? finalCount : 8
      const current = Number(url.searchParams.get('cursor') ?? '1')
      const next = new URL(url)
      next.searchParams.set('cursor',String(current+1))
      return Response.json({count,next:current === count ? null : next,
        results:[usage ? usageSeries(date,String(current)) : series(date,String(current))]})
    }))
    assert.equal(reads.length,16)
    assert.equal(page.observations.filter(point=>point.metricId === 'posthog.daily_project_spend').length,8)
    assert.equal(page.observations.filter(point=>point.metricId === 'posthog.daily_usage_event_count_in_period').length,
      finalCount === 5 ? 6 : 1)
    assert.deepEqual(page.sources?.find(source=>source.id === 'project_usage'),finalCount === 5
      ? {id:'project_usage',status:'available'} : {id:'project_usage',status:'unavailable',error:'response_too_large'})
  }
})

test('PostHog keeps usage and spend evidence independent across report failures', async () => {
  const retry = 'Tue, 01 Dec 2026 00:00:00 GMT'
  const page = await syncProviderPage('posthog',credentials,history,api((route,url) => {
    if (route === 'spend/') return Response.json(spend)
    if (route === 'usage/timeseries/' && url.searchParams.get('breakdowns') === '["type","team"]') {
      return new Response(null,{status:429,headers:{'Retry-After':retry}})
    }
    if (route === 'usage/timeseries/') return Response.json({count:1,next:null,results:[usageSeries(date)]})
    if (url.searchParams.has('breakdowns')) return Response.json({count:0,next:null,results:[]})
    return Response.json({count:1,next:null,results:[series(date)]})
  }))
  assert.equal(page.error,'rate_limited')
  assert.equal(page.retryAt,Date.parse(retry))
  assert.deepEqual(page.observations.map(point=>point.metricId),['posthog.daily_spend','posthog.daily_usage_event_count_in_period'])
})

test('PostHog waits for native usage reporting through the requested UTC date', async () => {
  for (const usage_reported_through of ['2026-11-26','2026-12-01',null,undefined]) {
    const routes: string[] = []
    const page = await syncProviderPage('posthog',credentials,history,api((route,url) => {
      routes.push(route)
      if (route === 'spend/') return Response.json({...spend,usage_reported_through})
      if (route === 'usage/timeseries/') return Response.json({count:1,next:null,results:[usageSeries(date)]})
      return url.searchParams.has('breakdowns') ? Response.json({count:0,next:null,results:[]})
        : Response.json({count:1,next:null,results:[series(date)]})
    }))
    assert.ok(!routes.includes('usage/timeseries/'))
    assert.deepEqual(page.observations.map(point=>point.metricId),['posthog.daily_spend'])
    assert.deepEqual(page.sources?.filter(source=>source.id.endsWith('_usage')),[
      {id:'daily_usage',status:'no_data'},{id:'project_usage',status:'no_data'}
    ])
  }
})

test('PostHog retains independently reported spend when a billing cycle has not synced both bounds', async () => {
  for (const end of [null,'2026-12-01T00:00:00Z']) {
    const page = await syncProviderPage('posthog',credentials,snapshot,api((route,url) => {
      if (route === 'spend/') return Response.json({...spend,billing_period:{
        current_period_start:null,current_period_end:end,interval:'month'
      }})
      if (route === 'spend/timeseries/' && !url.searchParams.has('breakdowns')) {
        return Response.json({count:1,results:[series('2026-11-29',undefined,0)],next:null})
      }
      return Response.json({count:0,results:[],next:null})
    }))
    const current = page.observations.find(p => p.metricId === 'posthog.current_period_spend')
    assert.equal(current?.value,'42.7')
    assert.equal(current.periodStart,undefined)
    assert.equal(current.periodEnd,undefined)
    assert.equal(page.observations.find(p => p.metricId === 'posthog.daily_spend')?.value,'0')
  }
})

test('PostHog refuses incomplete or changing project counts without dropping the organization total', async () => {
  for (const counts of [[3],[3,2],[1,2]]) {
    const page = await syncProviderPage('posthog',credentials,history,api((route,url) => {
      if (route === 'spend/') return Response.json(spend)
      if (route === 'usage/timeseries/') return Response.json({count:0,next:null,results:[]})
      if (!url.searchParams.has('breakdowns')) return Response.json({count:1,next:null,results:[series(date)]})
      const index = url.searchParams.has('cursor') ? 1 : 0
      const next = new URL(url)
      next.searchParams.set('cursor','second')
      return Response.json({count:counts[index],next:index + 1 < counts.length ? next : null,results:[series(date,String(index+1))]})
    }))
    assert.equal(page.sources?.find(s => s.id === 'project_spend')?.error,'invalid_response')
    assert.deepEqual(page.observations.map(p => p.metricId),['posthog.daily_spend'])
  }
})

test('PostHog does not date current product caps with a closed or future spend cycle', async () => {
  for (const [start,end] of [
    ['2026-10-30T09:30:00.000Z',now],['2026-12-01T00:00:00.000Z','2027-01-01T00:00:00.000Z']
  ] as const) {
    const page = await syncProviderPage('posthog',credentials,snapshot,billingSnapshotApi(route => {
      if (route === 'spend/') return Response.json({...spend,billing_period:{
        current_period_start:start,current_period_end:end,interval:'month'
      }})
      if (route === 'limits/') return Response.json({results:[
        {key:'analytics',limit_usd:50,next_period_limit_usd:null,spend_usd:'10.25',reached:false}
      ]})
      return Response.json({count:0,results:[],next:null})
    }))
    const cap = page.observations.find(p => p.metricId === 'posthog.product_spend_limit')
    assert.equal(cap?.value,'50')
    assert.equal(cap.periodStart,undefined)
    const productSpend = page.observations.find(p => p.metricId === 'posthog.product_spend')
    assert.equal(productSpend?.value,'10.25')
    assert.equal(productSpend.periodEnd,undefined)
    assert.equal(productSpend.reportedDate,undefined)
    assert.equal(page.observations.find(p => p.metricId === 'posthog.current_period_spend')?.periodStart,start)
  }
})

test('PostHog refuses an incomplete organization series while keeping a complete project series', async () => {
  const page = await syncProviderPage('posthog',credentials,history,api((route,url) => {
    if (route === 'spend/') return Response.json(spend)
    if (route === 'usage/timeseries/') return Response.json({count:0,next:null,results:[]})
    return Response.json(url.searchParams.has('breakdowns')
      ? {count:1,next:null,results:[series(date,'18')]} : {count:1,next:null,results:[]})
  }))
  assert.equal(page.sources?.find(s => s.id === 'daily_spend')?.error,'invalid_response')
  assert.deepEqual(page.observations.map(p => p.resourceId),['project/18'])
})

test('PostHog keeps complete paged projects and the retry deadline for a throttled organization read', async () => {
  const retryDate = 'Tue, 01 Dec 2026 00:00:00 GMT'
  const page = await syncProviderPage('posthog',credentials,history,api((route,url) => {
    if (route === 'spend/') return new Response(null,{status:429,headers:{'Retry-After':retryDate}})
    assert.equal(url.searchParams.get('breakdowns'),'["team"]')
    assert.equal(url.searchParams.get('start_date'),date)
    if (url.searchParams.get('cursor') === 'continue') return Response.json({count:2,next:null,results:[series(date,'22',0)]})
    const next = new URL(url)
    next.searchParams.set('cursor','continue')
    return Response.json({count:2,next,results:[series(date,'8',4.25)]})
  }))
  assert.deepEqual(page.observations.map(p => [p.resourceId,p.value]),[['project/8','4.25'],['project/22','0']])
  assert.equal(page.error,'rate_limited')
  assert.equal(page.retryAt,Date.parse(retryDate))
})

test('PostHog refuses unexpected links and repeated cursors without accepting partial invoice rows', async () => {
  for (const next of [
    'https://attacker.invalid' + path + 'invoices/?cursor=x',
    origin + path.replace(organizationUuid,'b976a982-9593-44fc-9852-69d90ee0285f') + 'invoices/?cursor=x',
    origin + path + 'limits/?cursor=x',
    origin + path + 'invoices/?cursor=x&cursor=y',
    origin + path + 'invoices/?cursor=x#x',
    origin + path + 'invoices/?cursor=x'
  ]) {
    let calls = 0
    const page = await syncProviderPage('posthog',credentials,snapshot,billingSnapshotApi((route) => {
      if (route === 'invoices/') {
        calls++
        return Response.json({next,previous:null,results:[{...invoice,id:'in_' + calls},{id:'in_void_' + calls,status:'void'}]})
      }
      if (route === 'spend/') return Response.json(spend)
      return Response.json({count:0,results:[],next:null,previous:null})
    }))
    assert.ok(calls <= 2)
    assert.equal(page.sources?.find(item => item.id === 'invoices')?.status,'unavailable')
    assert.equal(page.error,'invalid_response')
    assert.equal(page.withdrawnCosts,undefined)
    assert.ok(page.observations.every(p => !p.resourceId.startsWith('invoice/')))
    assert.ok(page.refreshMetricIds?.includes('posthog.current_period_spend'))
    assert.ok(!page.refreshMetricIds?.includes('posthog.invoice_total'))
  }
})

test('PostHog rejects invoice cursors with changed or ambiguous filters', async () => {
  for (const query of ['cursor=x&status=void','cursor=x&limit=1','cursor=x&limit=100&limit=100',
    'cursor=x&cursor=y','cursor=x&unexpected=1']) {
    let invoiceCalls = 0
    const page = await syncProviderPage('posthog',credentials,snapshot,billingSnapshotApi((route,url) => {
      if (route === 'invoices/') {
        invoiceCalls++
        if (url.searchParams.has('cursor')) return Response.json({next:null,results:[invoice]})
        return Response.json({next:'?' + query,results:[{id:'in_void',status:'void'}]})
      }
      if (route === 'spend/') return Response.json(spend)
      return Response.json({count:0,results:[],next:null})
    }))
    assert.deepEqual(page.sources?.find(item => item.id === 'invoices'),
      {id:'invoices',status:'unavailable',error:'invalid_response'},query)
    assert.equal(invoiceCalls,1,query)
    assert.equal(page.withdrawnCosts,undefined,query)
    assert.ok(page.observations.every(point => !point.resourceId.startsWith('invoice/')),query)
    assert.ok(page.observations.some(point => point.metricId === 'posthog.current_period_spend'),query)
  }
})

test('PostHog marks a void-only invoice source available for the authenticated region and organization', async () => {
  const page = await syncProviderPage('posthog',{
    ...credentials,region:'us',organizationUuid:organizationUuid.toUpperCase()
  },snapshot,billingSnapshotApi((route,url) => {
    assert.equal(url.origin,'https://us.posthog.com')
    if (route === 'invoices/') return Response.json({next:null,results:[{id:'in_sparse_void',status:'void'}]})
    if (route === 'spend/') return new Response(null,{status:429})
    return Response.json({count:0,results:[],next:null})
  }))
  assert.deepEqual(page.sources?.find(item => item.id === 'invoices'),{id:'invoices',status:'available'})
  assert.deepEqual(page.withdrawnCosts,[withdrawal('in_sparse_void','us/' + organizationUuid)])
  assert.deepEqual(page.observations,[])
  assert.equal(page.costObservations,undefined)
  assert.equal(page.error,'rate_limited')
})

test('PostHog discards prior-page voids and invoice amounts when a later invoice page fails', async () => {
  const failures = [
    {response:Response.json({next:null,results:[{...invoice,id:'in_prior_void',status:'open'}]}),error:'invalid_response'},
    {response:Response.json({next:null,results:[{id:'in_unknown',status:'unknown'}]}),error:'invalid_response'},
    {response:Response.json({next:null,results:[{id:'bad/id',status:'void'}]}),error:'invalid_response'},
    {response:Response.json({next:null,results:[{...invoice,id:'in_invalid_amount',amount_paid:'invalid'}]}),error:'invalid_response'},
    {response:Response.json({next:null,results:{}}),error:'invalid_response'},
    ...[401,403,429].map(status => ({
      response:new Response(null,{status}),
      error:status === 429 ? 'rate_limited' : 'unauthorized'
    }))
  ]
  for (const {response,error} of failures) {
    let invoiceCalls = 0
    const page = await syncProviderPage('posthog',credentials,snapshot,billingSnapshotApi((route,url) => {
      if (route === 'invoices/') {
        invoiceCalls++
        if (url.searchParams.has('cursor')) return response
        return Response.json({next:'?cursor=next',results:[{id:'in_prior_void',status:'void'},invoice]})
      }
      if (route === 'spend/') return Response.json(spend)
      return Response.json({count:0,results:[],next:null})
    }))
    assert.equal(invoiceCalls,2)
    assert.deepEqual(page.sources?.find(item => item.id === 'invoices'),{id:'invoices',status:'unavailable',error})
    assert.equal(page.withdrawnCosts,undefined)
    assert.equal(page.costObservations,undefined)
    assert.ok(page.observations.every(point => !point.resourceId.startsWith('invoice/')))
    assert.ok(page.observations.some(point => point.metricId === 'posthog.current_period_spend'))
  }
})

test('PostHog bounds pagination and blocks unsupported regions and dates before sending credentials', async () => {
  let calls = 0
  const page = await syncProviderPage('posthog',credentials,snapshot,billingSnapshotApi((route,url) => {
    if (route === 'invoices/') {
      const next = new URL(url)
      next.searchParams.set('cursor','page_' + ++calls)
      return Response.json({next,previous:null,results:[{...invoice,id:'in_' + calls},{id:'in_void_' + calls,status:'void'}]})
    }
    if (route === 'spend/') return Response.json(spend)
    return Response.json({count:0,results:[],next:null,previous:null})
  }))
  assert.equal(calls,4)
  assert.equal(page.withdrawnCosts,undefined)
  assert.equal(page.sources?.find(item => item.id === 'invoices')?.status,'unavailable')
  assert.ok(page.observations.every(point => !point.resourceId.startsWith('invoice/')))
  const network = async () => { assert.fail('No upstream request should be sent') }
  await assert.rejects(syncProviderPage('posthog',{...credentials,region:'https://attacker.invalid'},snapshot,network),{code:'invalid_credentials'})
  await assert.rejects(syncProviderPage('posthog',{...credentials,organizationUuid:'../../billing'},snapshot,network),{code:'invalid_credentials'})
  await assert.rejects(syncProviderPage('posthog',credentials,{...history,date:'2026-11-30'},network),{code:'invalid_timestamp'})
})
