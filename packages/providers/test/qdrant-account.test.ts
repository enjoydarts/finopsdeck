import assert from 'node:assert/strict'
import test from 'node:test'
import {collectQdrantAccountReports,collectQdrantResourcePage,findProvider,listQdrantResources,syncProviderPage} from '../src/index.ts'
const accountUuid = '86abe6a1-4671-4d24-86a8-c4bddda985b3'
const one = 'acd34433-f919-463b-9371-d91159d00db9'
const two = '56cf7f7b-1f17-41d8-a447-8d3e654d53c3'
const at = '2026-11-30T15:00:00.000Z'
const account = {apiKey:'fixture-key',accountUuid}
const manifest = findProvider('qdrant')!

test('account inventory follows only the reviewed ListClusters cursor and excludes cluster connection details', async () => {
  assert.deepEqual(manifest.fields.map(f => f.id),['accountUuid','apiKey'])
  const calls: URL[] = []
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input))
    calls.push(url)
    assert.equal(url.pathname,'/api/cluster/v1/accounts/' + accountUuid + '/clusters')
    const next = url.searchParams.has('page_token')
    return Response.json({items:[{id:next ? two : one,accountId:accountUuid,name:'Test',endpoint:'private.invalid'}],
      ...(!next ? {nextPageToken:'opaque+/='} : {})})
  }
  const first = await listQdrantResources(manifest,account,at,fetcher)
  assert.deepEqual(first,{resources:[{id:'cluster/' + one,name:'Test'}],nextCursor:'opaque+/='})
  assert.deepEqual(await listQdrantResources(manifest,account,at,fetcher,first.nextCursor),
    {resources:[{id:'cluster/' + two,name:'Test'}]})
  assert.equal(calls[1]!.searchParams.get('page_token'),'opaque+/=')
  await assert.rejects(listQdrantResources(manifest,account,at,async () => Response.json({items:[{id:one,accountId:two,name:'Test'}]})),{code:'invalid_response'})
})

test('cluster batches never read account meters and account months are fetched once', async () => {
  const calls: string[] = []
  const fetcher: typeof fetch = async input => {
    const path = new URL(String(input)).pathname
    calls.push(path)
    if (path.includes('/meterings')) return Response.json({items:[{year:2026,month:11,amountMillicents:'100000',currency:'USD'}]})
    return Response.json({})
  }
  const ids = [one,two].map(id => 'cluster/' + id)
  const page = await collectQdrantResourcePage(manifest,account,ids,at,{fetcher})
  assert.equal(page.observations.length,0)
  assert.equal(calls.length,4)
  assert.ok(calls.every(path => path.startsWith('/api/monitoring/v1/')))
  const metering = await collectQdrantAccountReports(manifest,account,at,{fetcher})
  assert.deepEqual(metering.observations.map(row => [row.resourceId,row.value]),[['account/' + accountUuid,'1']])
  assert.equal(calls.filter(path => path.endsWith('/meterings')).length,1)
  await collectQdrantAccountReports(manifest,account,at,{date:'2026-11-15',fetcher:async () => assert.fail()})
  const history = await collectQdrantAccountReports(manifest,account,'2026-12-01T12:00:00Z',{date:'2026-11-30',fetcher})
  assert.equal(history.observations[0]?.periodStart,'2026-11-01T00:00:00.000Z')
})

test('paged snapshots read account meters on the first page even if the cluster list is empty', async () => {
  const routes: string[] = []
  const page = await syncProviderPage('qdrant',account,{kind:'snapshot',observedAt:at},async url => {
    const path = new URL(String(url)).pathname
    routes.push(path)
    return Response.json(path.endsWith('/meterings') ? {items:[{year:2026,month:11,amountMillicents:0,currency:'USD'}]} : {})
  })
  assert.deepEqual(page.resources,[])
  assert.equal(page.observations[0]?.value,'0')
  assert.equal(routes.length,3)
})

test('all-page collector walks each cluster page but does not duplicate account billing', async () => {
  const {collectProvider} = await import('../src/index.ts')
  let inventories = 0
  let metering = 0
  const points = await collectProvider('qdrant',account,at,async input => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/clusters')) {
      inventories++
      const id = url.searchParams.has('page_token') ? two : one
      return Response.json({items:[{id,accountId:accountUuid,name:'Cluster'}],...(id === one ? {nextPageToken:'next'} : {})})
    }
    if (url.pathname.endsWith('/meterings')) {
      metering++
      return Response.json({items:[{year:2026,month:11,currency:'USD',amountMillicents:'100000'}]})
    }
    if (url.pathname.endsWith('/usage-metrics')) return Response.json({disk:[{timestamp:at,value:1}]})
    return Response.json({})
  })
  assert.equal(inventories,2)
  assert.equal(metering,1)
  assert.deepEqual(points.map(point => point.resourceId),['cluster/' + one,'account/' + accountUuid,'cluster/' + two])
})

test('monthly metering selects the UTC month and carries original currency and account evidence', async () => {
  const page = await collectQdrantAccountReports(manifest,account,'2027-01-01T00:00:00Z',{fetcher:async (input,init) => {
    assert.equal(new Headers(init?.headers).get('authorization'),'apikey fixture-key')
    assert.equal(init?.method,'GET')
    const url = new URL(String(input))
    if (url.pathname.endsWith('/usage-breakdown')) {
      assert.equal(url.searchParams.get('start_time'),'2026-12-01T00:00:00.000Z')
      assert.equal(url.searchParams.get('end_time'),'2027-01-01T00:00:00.000Z')
      return Response.json({})
    }
    assert.equal(url.href,'https://api.cloud.qdrant.io/api/metering/v1/accounts/' + accountUuid + '/meterings')
    return Response.json({items:[{year:2026,month:12,amountMillicents:'854900',currency:'USD'},
      {year:2027,month:1,amount_millicents:'499901',currency:'EUR'}]})
  }})
  assert.deepEqual(page.observations.map(point => [point.metricId,point.value,point.currency,point.periodStart,point.periodEnd,
    point.coverage,point.costEvidence?.billingAccountId]),[['qdrant.monthly_metered_cost','4.99901','EUR',
    '2027-01-01T00:00:00.000Z','2027-02-01T00:00:00.000Z','account',accountUuid]])
})

test('missing month and omitted ProtoJSON zero are distinct', async () => {
  const noMonth = {year:2026,month:10,amountMillicents:'900000',currency:'USD'}
  const zero = {year:2026,month:11,currency:'USD'}
  for (const [items,expected] of [[[noMonth],[]],[[noMonth,zero],['0']]] as const) {
    const page = await collectQdrantAccountReports(manifest,account,at,{fetcher:async input => Response.json(
      new URL(String(input)).pathname.endsWith('/meterings') ? {items} : {})})
    assert.deepEqual(page.observations.map(point => point.value),expected)
    assert.equal(page.error,undefined)
  }
})

test('monthly billing rejects partial HTTP and values outside its source contract', async () => {
  const item = {year:2026,month:11,amountMillicents:'50',currency:'USD'}
  const full = Response.json({items:[item]}, {status:206})
  for (const response of [full,...[
    {items:[{...item,amountMillicents:null}]}, {items:[{...item,amountMillicents:'-1'}]},
    {items:[{...item,amountMillicents:'9223372036854775808'}]}, {items:[{...item,currency:undefined}]},
    {items:[item,item]}, {items:[item],nextPageToken:'another-page'}
  ].map(payload => Response.json(payload))]) {
    const page = await collectQdrantAccountReports(manifest,account,at,{fetcher:async input =>
      new URL(String(input)).pathname.endsWith('/meterings') ? response : Response.json({})})
    assert.equal(page.error,'invalid_response')
    assert.deepEqual(page.observations,[])
  }
})

test('history aggregates child-account and serverless usage by currency without assigning one to funding', async () => {
  const startTime = '2024-02-01T00:00:00Z'
  const endTime = '2024-03-01T00:00:00Z'
  const usd = {startTime,endTime,clusterId:one,billableEntityType:'Cluster',amountMillicents:'150900',currency:'USD',discountAmountMillicents:'50000'}
  const eur = {startTime,endTime,spaceId:two,billableEntityType:'Serverless Updated Data (GiB)',amountMillicents:'90000',currency:'EUR'}
  const request = async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/meterings')) return Response.json({items:[{year:2024,month:2,amountMillicents:'100900',currency:'USD'}]})
    assert.equal(url.searchParams.get('start_time'),'2024-02-01T00:00:00.000Z')
    assert.equal(url.searchParams.get('end_time'),'2024-03-01T00:00:00.000Z')
    return Response.json({items:[{year:2024,month:2,accounts:[{accountId:accountUuid,clusters:[usd]},
      {accountId:two,spaces:[eur]}],funding:{creditsDrawn:[{creditContractId:'credit-contract',amountMillicents:'10000'}]}}]})
  }
  const page = await collectQdrantAccountReports(manifest,account,at,{date:'2024-02-29',fetcher:request})
  assert.deepEqual(page.observations.map(point => [point.metricId,point.value,point.currency]),[
    ['qdrant.monthly_metered_cost','1.009','USD'],
    ['qdrant.monthly_gross_usage_cost','1.509','USD'],['qdrant.monthly_usage_discount','0.5','USD'],['qdrant.monthly_net_usage_cost','1.009','USD'],
    ['qdrant.monthly_gross_usage_cost','0.9','EUR'],['qdrant.monthly_usage_discount','0','EUR'],['qdrant.monthly_net_usage_cost','0.9','EUR']
  ])
  assert.ok(page.observations.every(point => point.resourceId === 'account/' + accountUuid && point.observedAt === at))
  await assert.rejects(collectQdrantAccountReports(manifest,account,'2024-02-29T23:59:59Z',
    {date:'2024-02-29',fetcher:async () => assert.fail('The requested month is still open')}),{code:'invalid_timestamp'})
})

test('closed-month breakdowns reject duplicate accounts and leave currency-free funding absent', async () => {
  const row = {accountId:accountUuid,clusters:[{clusterId:one,billableEntityType:'Cluster',startTime:'2026-10-01T00:00:00Z',
    endTime:'2026-11-01T00:00:00Z',amountMillicents:'40000',currency:'USD'}]}
  for (const [accounts,error] of [[[row],undefined],[[row,row],'invalid_response']] as const) {
    const page = await collectQdrantAccountReports(manifest,account,at,{fetcher:async input => Response.json(
      new URL(String(input)).pathname.endsWith('/meterings') ? {} : {items:[{year:2026,month:10,accounts,
        funding:{creditsDrawn:[{creditContractId:'credit-contract',amountMillicents:'10000'}]}}]})})
    assert.equal(page.error,error)
    assert.ok(!page.observations.some(point => point.metricId.endsWith('prepaid_credits_used')))
    assert.equal(page.observations.length,error ? 0 : 3)
  }
})

test('cluster summaries retain reported zero but reject capacities with incompatible units', async () => {
  for (const [unit,expected] of [['bytes',undefined],['GiB','invalid_response']] as const) {
    const page = await collectQdrantResourcePage(manifest,account,['cluster/' + one],at,{fetcher:async input => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/usage-metrics')) return Response.json({})
      assert.equal(url.pathname,'/api/monitoring/v1/accounts/' + accountUuid + '/cluster/' + one + '/summary-metrics')
      return Response.json({nodes:[{nodeId:'node-a',cpu:{total:{unit:'vcpu/core',value:0.25}},disk:{total:{unit,value:0}}},
        {node_id:'node-b',cpu:{total:{unit:'vcpu/core',value:0.5}},disk:{total:{unit}}}]})
    }})
    assert.equal(page.error,expected)
    assert.deepEqual(page.observations.map(point => [point.metricId,point.value]),expected ? [] : [
      ['qdrant.cluster_cpu_capacity','0.75'],['qdrant.cluster_disk_capacity_bytes','0']
    ])
  }
})

test('partial snapshots preserve independent data and Qdrant retry deadlines', async () => {
  const retryAfter = 'Wed, 01 Jan 2031 00:00:00 GMT'
  const page = await syncProviderPage('qdrant',account,{kind:'snapshot',observedAt:at},async (input) => {
    const path = new URL(String(input)).pathname
    if (path.endsWith('/clusters')) return Response.json({items:[{id:one,accountId:accountUuid,name:'Cluster'}]})
    if (path.endsWith('/usage-metrics')) return Response.json({gpu:[{timestamp:at,value:0}]})
    if (path.endsWith('/usage-breakdown') || path.endsWith('/summary-metrics')) {
      return new Response(null,{status:429,headers:{'Retry-After':retryAfter}})
    }
    return new Response(null,{status:403})
  })
  assert.deepEqual(page.observations.map(point => [point.metricId,point.value]),[['qdrant.cluster_gpu_utilization','0']])
  assert.equal(page.error,'rate_limited')
  assert.equal(page.retryAt,Date.parse(retryAfter))
  assert.deepEqual(page.sources?.map(point => [point.status,point.error]),[['available','rate_limited'],['unavailable','rate_limited']])
})
